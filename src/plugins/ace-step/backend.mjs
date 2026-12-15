// Music (ACE-Step): music for the game made on this computer by ACE-Step 1.5 (MIT code and weights;
// its output may be used commercially). The person installs ACE-Step's portable Windows package
// once from the plugin's page: the backend downloads the 7z into the plugin's storage (resumable,
// checked against its pinned size and sha256 before anything is unpacked), unpacks it with Windows'
// own tar.exe into a fresh folder that is then moved into place, and starts ACE-Step's REST server,
// which fetches its model weights on its first start. `make-music` then asks that server
// (127.0.0.1 only, with a key made for each start) for one track and delivers the MP3 with
// provenance.json.
//
// Why the backend runs ACE-Step itself, outside Genex's process sandbox, as the Unity and Roblox
// plugins run their vendors' programs: the host's managed runtimes (`native.run`) pin only dmg,
// tar.gz or zip downloads and a managed job lasts at most five minutes with no network, and a
// sandbox job (`sandbox.run`) belongs to engine plugins, writes only inside the bound game and ends
// within an hour. ACE-Step is a 7z, a long-lived local server that outlives any one game, writes its
// weights and its audio in the plugin's storage, and downloads its own weights. Every program here
// is started by its absolute path with an argument list, never through a shell, and every program
// it starts is ended with its process tree when the backend stops.
//
// ACE-Step's facts are from its own repository (github.com/ace-step/ACE-Step-1.5): the API in
// docs/en/API.md, the server's settings in acestep/api_server.py and start_api_server.bat, the
// VRAM tiers in docs/en/GPU_COMPATIBILITY.md and acestep/gpu_config.py, the requirements in
// docs/en/INSTALL.md.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** ACE-Step's portable Windows package, as files.acemusic.ai serves it (Last-Modified 2026-02-17). */
const PACKAGE = {
  url: "https://files.acemusic.ai/acemusic/win/ACE-Step-1.5.7z",
  bytes: 2_403_883_448,
  /** Measured on 2026-12-11 from a full download of exactly `bytes` bytes. */
  sha256: "25402adb2a852a8792d0b562af7e9c7c5f84f35503542e0586fb6c033193e486",
};
/** What the package unpacks to (measured from its file list). */
const UNPACKED_BYTES = 8_170_000_000;
/**
 * The weights its first start fetches: the ACE-Step/Ace-Step1.5 repository (10.09 GB: the turbo
 * music model, the VAE, the text encoder and the 1.7B language model) and, on 6–12 GB cards, the
 * 0.6B language model's own repository (1.37 GB), as Hugging Face listed them on 2026-12-12.
 */
const WEIGHTS_BYTES = 11_500_000_000;
/** Room left on the drive after everything is in place. */
const DISK_MARGIN_BYTES = 2_000_000_000;
const SEVEN_ZIP_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
/** A 7z's LZMA needs a tar.exe built with liblzma; its `--version` names the libraries it has. */
const TAR_READS_LZMA = /\bliblzma\//;

/** How far below its nominal size a card's driver reports its memory (a 4 GB card shows 3.8–4.0 GB). */
const VRAM_SLACK_MB = 256;
/** ACE-Step's floor: 4 GB runs its music model alone, quantised and offloaded (tier 1). */
const MIN_VRAM_MB = 4 * 1024 - VRAM_SLACK_MB;
/** Above 6 GB ACE-Step loads its language model (tier 3), which plans the song first ("thinking"). */
const THINKING_ABOVE_VRAM_MB = 6 * 1024 + VRAM_SLACK_MB;
/**
 * The free video memory a start needs, by the card's size: the sizes ACE-Step gives for the models it
 * keeps on such a card (acestep/gpu_config.py: the INT8 music model 2.4 GB or, from 20 GB, the full
 * 4.7 GB with the VAE's and text encoder's 1.5 GB; the 1.7B language model with its cache 4.4 GB) with
 * its CUDA context, its working memory and its own margin. Computed from those, not measured.
 */
const FREE_VRAM_NEEDS = [
  { belowMb: 6 * 1024 + VRAM_SLACK_MB, needMb: 3 * 1024 },
  { belowMb: 12 * 1024 + VRAM_SLACK_MB, needMb: 4 * 1024 },
  { belowMb: 20 * 1024, needMb: 8 * 1024 },
  { belowMb: Number.POSITIVE_INFINITY, needMb: 12 * 1024 },
];
/** The package needs CUDA 12.8, whose Windows driver is 570.65 or newer (NVIDIA's release notes). */
const MIN_DRIVER = "570.65";

const SERVER_HOST = "127.0.0.1";
const SERVER_PORT = 8001;
const SERVER = `http://${SERVER_HOST}:${SERVER_PORT}`;
const SERVICE_NAME = "ACE-Step API";
const DEFAULT_MODEL = "acestep-v15-turbo";
/** ACE-Step's own word for a track without vocals (server_utils.is_instrumental). */
const INSTRUMENTAL = "[Instrumental]";
const API_KEY_BYTES = 32;

const GPU_PROBE_TIMEOUT_MS = 10 * 1000;
const TOOL_PROBE_TIMEOUT_MS = 10 * 1000;
/** How long a GPU answer is reused: the panel asks every few seconds. */
const GPU_CACHE_MS = 5 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 3 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const AUDIO_TIMEOUT_MS = 20 * 1000;
/** A download that receives nothing this long is stopped; Install again resumes it. */
const DOWNLOAD_STALL_MS = 60 * 1000;
const EXTRACT_TIMEOUT_MS = 60 * 60 * 1000;
const TASKKILL_TIMEOUT_MS = 15 * 1000;
const IDENTITY_TIMEOUT_MS = 15 * 1000;
/** How long a stopped server gets to end before its files are deleted. */
const STOP_WAIT_MS = 10 * 1000;
/** `make-music`'s own deadline: its `timeoutMs` (nine minutes) less time to answer. */
const CALL_BUDGET_MS = 540 * 1000 - 20 * 1000;
/** How long `make-music` waits for a starting server (loading its models) before it answers `server-starting`. */
const SERVER_READY_WAIT_MS = 3 * 60 * 1000;
/** How long one track may take once ACE-Step has it. */
const GENERATION_TIMEOUT_MS = 5 * 60 * 1000;
/** Kept back from the call's deadline for fetching and delivering the track. */
const AUDIO_RESERVE_MS = 75 * 1000;
const POLL_INTERVAL_MS = 2 * 1000;
/** Calls that may be asked again (a poll, the audio) are asked at most this many times in a row. */
const RETRY_ATTEMPTS = 3;
const RETRY_PAUSE_MS = 1000;
/** A server Genex started is stopped after this long without a track, giving the GPU's memory back. */
const IDLE_STOP_MS = 20 * 60 * 1000;

const MIN_SECONDS = 10;
const MAX_SECONDS = 240;
const DEFAULT_SECONDS = 60;
const MAX_PROMPT = 1000;
const MAX_LYRICS = 4000;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;
const HEALTH_ANSWER_BYTES = 16 * 1024;
const LOG_TAIL_BYTES = 4000;
const FAILED_LOG_BYTES = 1500;
const ERROR_TEXT_CHARS = 400;
/** A file name the game gets: one plain part. */
const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.mp3$/;
/** Names Windows keeps for devices whatever their extension. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;
const TASK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const AUDIO_ROUTE = "/v1/audio?path=";
/** A file on one of this computer's drives (`C:\…`), never a share (`\\server`, `//server`). */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;

const LICENSE =
  "ACE-Step 1.5 code and model weights are MIT licensed; music made with it may be used commercially. Check that a track does not imitate a protected work.";

/** Folders and files in the plugin's storage. */
const STORE = {
  app: "app",
  unpacking: "app.unpacking",
  download: "download",
  archive: "ACE-Step-1.5.7z",
  state: "state.json",
  log: "server.log",
  staging: "staging",
};

/**
 * The backend's environment variables ACE-Step's Python may see (matched without case, as Windows
 * does): Windows' own, the person's proxy and certificates for the weights' download, and CUDA's.
 * Nothing else reaches it: not Genex's, not a Python path, not the person's own ACE-Step settings.
 */
const PASSED_ENV = new Set(
  [
    "ALLUSERSPROFILE",
    "APPDATA",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "ComSpec",
    "COMPUTERNAME",
    "CUDA_PATH",
    "CUDA_VISIBLE_DEVICES",
    "HOMEDRIVE",
    "HOMEPATH",
    "LOCALAPPDATA",
    "NUMBER_OF_PROCESSORS",
    "OS",
    "Path",
    "PATHEXT",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "PROCESSOR_LEVEL",
    "PROCESSOR_REVISION",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "PUBLIC",
    "SystemDrive",
    "SystemRoot",
    "TEMP",
    "TMP",
    "USERDOMAIN",
    "USERNAME",
    "USERPROFILE",
    "windir",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
  ].map((name) => name.toLowerCase()),
);

/** Why a call is refused: a code Studio counts beside words the agent reads. */
export const AceStepRefusal = {
  Unsupported: "unsupported",
  /** Another program, such as a game, holds the graphics card's memory. */
  LowVram: "low-vram",
  NotInstalled: "not-installed",
  Installing: "installing",
  LowDisk: "low-disk",
  NoUnpacker: "no-unpacker",
  BadArgs: "bad-args",
  BadName: "bad-name",
  ServerStarting: "server-starting",
  ServerFailed: "server-failed",
  ServerError: "server-error",
  NotAceStep: "not-ace-step",
  GenerationFailed: "generation-failed",
  GenerationTimeout: "generation-timeout",
  BadAudio: "bad-audio",
  DownloadFailed: "download-failed",
  BadPackage: "bad-package",
  PackageChanged: "package-changed",
  UnknownCall: "unknown-call",
};

/** What this computer's GPU means for ACE-Step. */
export const GpuState = {
  Ready: "ready",
  None: "none",
  TooSmall: "too-small",
  OldDriver: "old-driver",
  OtherSystem: "other-system",
  /** nvidia-smi is there but didn't answer: unknown, asked again on the next call. */
  ProbeFailed: "probe-failed",
};

/** Where an install stands. */
export const InstallPhase = {
  Downloading: "downloading",
  Verifying: "verifying",
  Extracting: "extracting",
  Ready: "ready",
  Failed: "failed",
  Cancelled: "cancelled",
  Interrupted: "interrupted",
};

/** Where the local server stands. */
export const ServerState = {
  Stopped: "stopped",
  Starting: "starting",
  Ready: "ready",
  Failed: "failed",
};

/** What answers on ACE-Step's port. */
const Health = {
  /** Nothing listens: the port is free, or a server is still loading its models. */
  Down: "down",
  AceStep: "ace-step",
  /** Something answers that isn't ACE-Step's health. */
  Other: "other",
  /** Something takes the connection and doesn't answer in time. */
  Silent: "silent",
};

const MESSAGE = {
  noGpu:
    "ACE-Step needs an NVIDIA graphics card with at least 4 GB of memory, and this computer has none, so local music generation isn't supported here. Use a computer with such a card (a GTX 1650 or newer, for example).",
  tooSmall: (name, gb) =>
    `${name} has ${gb} GB of memory and ACE-Step needs at least 4 GB, so local music generation isn't supported on this computer.`,
  oldDriver: (driver) =>
    `ACE-Step needs NVIDIA driver ${MIN_DRIVER} or newer (CUDA 12.8); this computer has ${driver}. Update the NVIDIA driver, then check again.`,
  otherSystem:
    "The ACE-Step package this plugin installs is for Windows, so local music generation isn't supported on this system.",
  probeFailed:
    "NVIDIA's nvidia-smi didn't answer, so Genex can't tell whether this computer's graphics card runs ACE-Step. Check again; if it keeps failing, reinstall the NVIDIA driver.",
  ready: (name, gb) => `${name}, ${gb} GB.`,
  lowVram: (needGb, freeGb) =>
    `ACE-Step needs about ${needGb} GB of free video memory to start, and this computer's graphics card has ${freeGb} GB free: a game or another program is using it. Nothing was started. Ask the person to close that program, then try again.`,
  notInstalled:
    "ACE-Step isn't installed. Ask the person to install it on the Music (ACE-Step) plugin's page (a 2.4 GB download, then about 11.5 GB of model weights).",
  installing: "ACE-Step is still being installed; the plugin's page shows how far it is. Try again once it is ready.",
  lowDisk: (needGb, freeGb) =>
    `ACE-Step needs about ${needGb} GB free on the drive with Genex's storage, and it has ${freeGb} GB. Free some space, then install again.`,
  noUnpacker:
    "Windows' tar.exe on this computer can't unpack 7z archives (it has no LZMA), so ACE-Step can't be installed. Update Windows, then install again.",
  starting:
    "ACE-Step is still starting: its first start downloads about 11.5 GB of model weights, later starts load them in a minute or two. Try again in a few minutes; the plugin's page shows its state.",
  failed: (tail) => `ACE-Step's server stopped while starting. The end of its log:\n${tail}`,
  notAceStep: `Something other than ACE-Step holds ${SERVER_HOST}:${SERVER_PORT}. Stop it, then try again.`,
  badPrompt: `prompt is required: the style, mood, instruments and tempo, at most ${MAX_PROMPT} characters.`,
  badLyrics: `lyrics must be text of at most ${MAX_LYRICS} characters.`,
  badSeconds: `seconds must be a number from ${MIN_SECONDS} to ${MAX_SECONDS}.`,
  badName: "name must be one plain file name ending in .mp3, such as boss_theme.mp3.",
  serverAnswered: (status, text) => `ACE-Step answered ${status}: ${text}`,
  unreachable: "ACE-Step's server didn't answer.",
  notJson: "ACE-Step answered something that isn't its API's JSON.",
  answerTooLarge: "ACE-Step's answer is larger than its API answers.",
  noTaskId: "ACE-Step accepted the track without a task id.",
  generationFailed: (text) => `ACE-Step could not make the track: ${text}`,
  generationTimeout: "ACE-Step did not finish the track in time. Try a shorter track, or again in a moment.",
  noAudio: "ACE-Step finished without an audio file.",
  badAudioPath: "ACE-Step named its audio file in a way Genex doesn't fetch.",
  notMp3: "ACE-Step's audio isn't an MP3, so nothing was delivered.",
  tooLarge: `The track is over ${MAX_AUDIO_BYTES} bytes, so nothing was delivered.`,
  downloadFailed: (status) => `The ACE-Step download answered ${status}. Install again later.`,
  badRange: "The ACE-Step download didn't resume where it stopped. Install again.",
  stalled: "The ACE-Step download stopped receiving data. Install again to resume it.",
  packageChanged:
    "The ACE-Step package on files.acemusic.ai is no longer the one this plugin pins, so nothing was installed. The plugin needs an update.",
  wrongSize: "The downloaded package isn't the size it should be. Install again to download it anew.",
  notSevenZip: "The downloaded package isn't a 7z archive. Install again to download it anew.",
  wrongDigest:
    "The downloaded package doesn't match its pinned digest and was deleted. Install again to download it anew; if it happens again, the plugin needs an update.",
  layout: "The unpacked package has no python_embeded\\python.exe beside acestep\\api_server.py.",
  extractFailed: (code) => `Windows' tar could not unpack the package (exit ${code}).`,
  unknown: (what, name) => `No ${what} named ${name}.`,
};

/** A refusal the agent or the panel reads, with a code Studio counts; `transient` marks one worth asking again. */
function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const gigabytes = (bytes) => Math.ceil(bytes / 1_000_000_000);
const clip = (text) => String(text).slice(0, ERROR_TEXT_CHARS);
const isoAt = (ms) => new Date(ms).toISOString();

/** `a` compared with `b` as dotted version numbers: negative when older. */
export function compareVersions(a, b) {
  const left = String(a).split(".").map(Number);
  const right = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] || 0) - (right[i] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The GPUs nvidia-smi listed as `name, memory.total, driver_version` lines. */
export function parseGpus(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .map((line) => line.split(",").map((part) => part.trim()))
    .filter((parts) => parts.length >= 3 && parts[0])
    .map(([name, memory, driver]) => ({ name, vramMb: Number(memory), driver }))
    .filter((gpu) => Number.isFinite(gpu.vramMb));
}

/** A verdict's GPU fields when there is no GPU to name. */
const NO_GPU = { name: null, vramMb: null, driver: null };

/** What the largest listed GPU means for ACE-Step, with words that say it. */
export function gpuVerdict(gpus) {
  const gpu = [...gpus].sort((a, b) => b.vramMb - a.vramMb)[0];
  if (!gpu) return { state: GpuState.None, ...NO_GPU, detail: MESSAGE.noGpu };
  const gb = Math.round((gpu.vramMb / 1024) * 10) / 10;
  const known = { name: gpu.name, vramMb: gpu.vramMb, driver: gpu.driver };
  if (gpu.vramMb < MIN_VRAM_MB) return { state: GpuState.TooSmall, ...known, detail: MESSAGE.tooSmall(gpu.name, gb) };
  if (compareVersions(gpu.driver, MIN_DRIVER) < 0)
    return { state: GpuState.OldDriver, ...known, detail: MESSAGE.oldDriver(gpu.driver) };
  return { state: GpuState.Ready, ...known, detail: MESSAGE.ready(gpu.name, gb) };
}

/** Whether `name` is a file name the game may get: one plain part ending in .mp3, never a device's. */
function isGameName(name) {
  return typeof name === "string" && GAME_NAME.test(name) && !DEVICE_NAME.test(name.slice(0, -".mp3".length));
}

function lyricsOf(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw failure(AceStepRefusal.BadArgs, MESSAGE.badLyrics);
  const lyrics = value.trim();
  if (lyrics.length > MAX_LYRICS) throw failure(AceStepRefusal.BadArgs, MESSAGE.badLyrics);
  return lyrics;
}

function secondsOf(value) {
  if (value === undefined) return DEFAULT_SECONDS;
  const inRange = typeof value === "number" && Number.isFinite(value) && value >= MIN_SECONDS && value <= MAX_SECONDS;
  if (!inRange) throw failure(AceStepRefusal.BadArgs, MESSAGE.badSeconds);
  return value;
}

/** One `make-music` request, checked whole before anything runs. */
export function musicRequest(args) {
  const given = args && typeof args === "object" ? args : {};
  const prompt = typeof given.prompt === "string" ? given.prompt.trim() : "";
  if (!prompt || prompt.length > MAX_PROMPT) throw failure(AceStepRefusal.BadArgs, MESSAGE.badPrompt);
  const lyrics = lyricsOf(given.lyrics);
  const seconds = secondsOf(given.seconds);
  if (!isGameName(given.name)) throw failure(AceStepRefusal.BadName, MESSAGE.badName);
  return { prompt, lyrics, seconds, name: given.name };
}

/** Where ACE-Step put a track, as a route on its own server; anything else is refused. */
export function audioRoute(file) {
  if (typeof file !== "string" || !file) throw failure(AceStepRefusal.ServerError, MESSAGE.noAudio);
  if (file.startsWith(AUDIO_ROUTE)) return file;
  if (DRIVE_PATH.test(file)) return `${AUDIO_ROUTE}${encodeURIComponent(file)}`;
  throw failure(AceStepRefusal.ServerError, MESSAGE.badAudioPath);
}

/** Whether `bytes` start as an MP3 does: an ID3 tag, or an MPEG audio frame's sync bits. */
export function isMp3(bytes) {
  if (bytes.length < 4) return false;
  if (bytes.subarray(0, 3).toString("latin1") === "ID3") return true;
  return bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0;
}

/** A signal that ends at `ms` or with `signal`, whichever comes first. */
function within(ms, signal) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const exists = (file) =>
  lstat(file).then(
    (info) => info.isFile() || info.isDirectory(),
    () => false,
  );

/** The bytes of `file`, or 0 when there is none. */
const sizeOf = (file) =>
  lstat(file).then(
    (info) => (info.isFile() ? info.size : 0),
    () => 0,
  );

/** The last `bytes` of a text file, or "" when there is none. */
async function tailOf(file, bytes = LOG_TAIL_BYTES) {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return "";
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, bytes);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

/** Where ACE-Step's Python and server script are in an unpacked package: at its root or one folder down. */
export async function findLayout(dir) {
  const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const homes = [dir, ...children.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name))];
  for (const home of homes) {
    const script = path.join(home, "acestep", "api_server.py");
    if (!(await exists(script))) continue;
    for (const folder of ["python_embeded", "python_embedded"]) {
      const python = path.join(home, folder, "python.exe");
      if (await exists(python)) return { home, python, script };
    }
  }
  return null;
}

/** Every regular file's bytes under `dir`, links not followed: once, when an install ends. */
async function folderBytes(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  let total = 0;
  for (const entry of entries) if (entry.isFile()) total += await sizeOf(path.join(entry.parentPath, entry.name));
  return total;
}

/** The sha256 of a file, read as a stream. */
async function sha256Of(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * A response's body, refused once it passes `maxBytes` (by its length header or as it arrives);
 * `tooLarge` makes the refusal. A body cut off on the way is a passing failure.
 */
async function readCapped(response, maxBytes, tooLarge) {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    if (typeof error?.code === "string") throw error;
    throw failure(AceStepRefusal.ServerError, MESSAGE.unreachable, { transient: true });
  }
  return Buffer.concat(chunks, total);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const recordedPid = (record) => (Number.isSafeInteger(record?.pid) && record.pid > 0 ? record.pid : null);

async function readState(root) {
  const text = await readFile(path.join(root, STORE.state), "utf8").catch(() => "{}");
  const state = parseJson(text);
  return state && typeof state === "object" ? state : {};
}

async function writeStateNow(root, change) {
  const state = { ...(await readState(root)), ...change };
  const file = path.join(root, STORE.state);
  await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
  return state;
}

/** Changes state.json, one change after another, so two never read the same old state. */
function writeState(plugin, root, change) {
  const previous = plugin.stateWrite ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => writeStateNow(root, change));
  plugin.stateWrite = next;
  return next;
}

// ---------------------------------------------------------------- the computer, injectable

/** The programs this backend started that still run: ended with their trees when the backend stops. */
const livePids = new Set();
let exitHooked = false;

/** A Windows program in System32, by its absolute path whatever system runs this code. */
const system32 = (systemRoot, program) => path.win32.join(systemRoot, "System32", program);

function taskkill(systemRoot, pid) {
  return [system32(systemRoot, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]];
}

/**
 * Ends every program this backend started, with its tree, at once: when Genex closes the backend's
 * channel (how Windows asks a backend to stop, three seconds before it is ended outright), on
 * SIGTERM, and at the process's exit as a last resort.
 */
function hookExit(systemRoot) {
  if (exitHooked) return;
  exitHooked = true;
  const endAll = () => {
    for (const pid of livePids) {
      const [file, args] = taskkill(systemRoot, pid);
      try {
        execFileSync(file, args, { windowsHide: true, stdio: "ignore", timeout: TASKKILL_TIMEOUT_MS });
      } catch {
        // It ended already.
      }
    }
    livePids.clear();
  };
  process.once("disconnect", endAll);
  process.once("SIGTERM", endAll);
  process.once("exit", endAll);
}

function runProgram(systemRoot, file, args, options) {
  return new Promise((resolve, reject) => {
    hookExit(systemRoot);
    const exec = { timeout: options.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, signal: options.signal };
    const child = execFile(file, args, exec, (error, stdout, stderr) => {
      livePids.delete(child.pid);
      const code = error && typeof error.code === "number" ? error.code : 0;
      if (error && code === 0) return reject(error);
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
    if (child.pid) livePids.add(child.pid);
  });
}

function startProgram(systemRoot, file, args, options) {
  hookExit(systemRoot);
  const child = spawn(file, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", options.logFd, options.logFd],
    windowsHide: true,
  });
  if (child.pid) livePids.add(child.pid);
  const exited = new Promise((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  }).finally(() => livePids.delete(child.pid));
  return { pid: child.pid, exited };
}

/** The real computer: programs by absolute path with argument lists, no shell. */
export function systemDeps() {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return {
    platform: process.platform,
    systemRoot,
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    wait: (ms, signal) => sleep(ms, undefined, signal ? { signal } : undefined),
    now: () => Date.now(),
    freeBytes: async (dir) => {
      const info = await statfs(dir);
      return info.bavail * info.bsize;
    },
    run: (file, args, options) => runProgram(systemRoot, file, args, options),
    start: (file, args, options) => startProgram(systemRoot, file, args, options),
    later: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------- the plugin

/**
 * The package's install while it runs: its phase, bytes so far of all, whether it still runs, how to
 * stop it and the promise of its end.
 * @typedef {{ phase: string, completed: number, total: number, active: boolean, controller: AbortController, done?: Promise<unknown> }} InstallJob
 */

/**
 * One backend's ACE-Step: its GPU answer, its install job and the server it started or took over.
 * Activation makes it and calls nothing; every call reads the plugin's storage root from the host first.
 */
export function createAceStep(deps) {
  return {
    deps,
    root: null,
    gpu: null,
    /** @type {InstallJob | null} */
    job: null,
    server: null,
    starting: null,
    /** Why the last start found no room on the graphics card, for the page; null once one did. */
    startRefusal: null,
    making: 0,
    cancelIdle: null,
    adoptChecked: false,
    stateWrite: null,
    installCall: null,
  };
}

async function rootOf(plugin, ctx) {
  plugin.root = await ctx.host("storage.root");
  await mkdir(plugin.root, { recursive: true });
  return plugin.root;
}

/** This computer's GPU for ACE-Step, asked of nvidia-smi at most every few minutes unless `fresh`. */
export async function probeGpu(plugin, fresh = false) {
  const { deps } = plugin;
  const cached = plugin.gpu && deps.now() - plugin.gpu.at < GPU_CACHE_MS;
  if (cached && !fresh) return plugin.gpu.verdict;
  if (deps.platform !== "win32") return { state: GpuState.OtherSystem, ...NO_GPU, detail: MESSAGE.otherSystem };
  const smi = system32(deps.systemRoot, "nvidia-smi.exe");
  const args = ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"];
  const answer = await deps.run(smi, args, { timeoutMs: GPU_PROBE_TIMEOUT_MS }).catch((error) => ({ error }));
  // Only a missing nvidia-smi means there is no NVIDIA driver; a probe that failed is said, and asked again next time.
  if (answer.error?.code === "ENOENT") return keepGpu(plugin, gpuVerdict([]));
  if (answer.error || answer.code !== 0) return { state: GpuState.ProbeFailed, ...NO_GPU, detail: MESSAGE.probeFailed };
  return keepGpu(plugin, gpuVerdict(parseGpus(answer.stdout)));
}

function keepGpu(plugin, verdict) {
  plugin.gpu = { at: plugin.deps.now(), verdict };
  return verdict;
}

/** The free video memory a start needs on a card of `totalMb`. */
const vramNeeded = (totalMb) => FREE_VRAM_NEEDS.find((tier) => totalMb < tier.belowMb).needMb;

/** The largest GPU's whole and free memory right now, or null when nvidia-smi doesn't say. */
async function vramNow({ deps }) {
  const smi = system32(deps.systemRoot, "nvidia-smi.exe");
  const args = ["--query-gpu=memory.total,memory.free", "--format=csv,noheader,nounits"];
  const answer = await deps.run(smi, args, { timeoutMs: GPU_PROBE_TIMEOUT_MS }).catch(() => null);
  if (answer?.code !== 0) return null;
  const gpus = answer.stdout
    .split(/\r?\n/)
    .map((line) => line.split(",").map((part) => Number.parseInt(part, 10)))
    .filter((numbers) => numbers.length === 2 && numbers.every(Number.isFinite))
    .map(([totalMb, freeMb]) => ({ totalMb, freeMb }));
  return gpus.sort((a, b) => b.totalMb - a.totalMb)[0] ?? null;
}

/**
 * Refuses a start the graphics card has no room for now: the models would load into the memory Windows
 * shares with the computer's own, and slow both the music and the game that holds the card.
 */
async function enoughVram(plugin) {
  plugin.startRefusal = null;
  const vram = await vramNow(plugin);
  if (!vram) return;
  const needMb = vramNeeded(vram.totalMb);
  const { freeMb } = vram;
  if (freeMb >= needMb) return;
  plugin.startRefusal = { code: AceStepRefusal.LowVram, needMb, freeMb };
  const message = MESSAGE.lowVram(needMb / 1024, Math.round((freeMb / 1024) * 10) / 10);
  throw failure(AceStepRefusal.LowVram, message, { needMb, freeMb });
}

async function supportedGpu(plugin) {
  const gpu = await probeGpu(plugin);
  if (gpu.state !== GpuState.Ready) throw failure(AceStepRefusal.Unsupported, gpu.detail);
  return gpu;
}

const installing = (plugin) => plugin.job?.active === true;

/** ACE-Step's layout when it is installed, else null. */
const installedLayout = (root) => findLayout(path.join(root, STORE.app));

const archivePath = (root) => path.join(root, STORE.download, STORE.archive);

/** Whether the answer is ACE-Step's own health: `{data: {service: "ACE-Step API", status: "ok"}}`. */
const isAceStepHealth = (response, body) =>
  response.ok && body?.data?.service === SERVICE_NAME && body?.data?.status === "ok";

/** What answers on ACE-Step's port; anything that answers at all is never taken for a free port. */
async function health(plugin, signal) {
  let response;
  try {
    response = await plugin.deps.fetch(`${SERVER}/health`, {
      redirect: "error",
      signal: within(HEALTH_TIMEOUT_MS, signal),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return error?.name === "TimeoutError" ? Health.Silent : Health.Down;
  }
  const bytes = await readCapped(response, HEALTH_ANSWER_BYTES, () => new Error("too large")).catch(() => null);
  return isAceStepHealth(response, bytes && parseJson(bytes.toString("utf8"))) ? Health.AceStep : Health.Other;
}

// ---------------------------------------------------------------- install

/**
 * The free bytes an install needs at its fullest, with `have` bytes of the package downloaded:
 * while unpacking the archive and the unpacked package lie side by side; the archive goes before
 * the first start fetches the weights.
 */
export function diskNeeded(have) {
  const unpacking = PACKAGE.bytes - have + UNPACKED_BYTES;
  const running = UNPACKED_BYTES + WEIGHTS_BYTES - have;
  return Math.max(unpacking, running) + DISK_MARGIN_BYTES;
}

/** Whether Windows' own tar.exe here can read the package (a 7z needs its liblzma). */
async function canUnpack7z(plugin) {
  const tar = system32(plugin.deps.systemRoot, "tar.exe");
  const answer = await plugin.deps.run(tar, ["--version"], { timeoutMs: TOOL_PROBE_TIMEOUT_MS }).catch(() => null);
  return answer?.code === 0 && TAR_READS_LZMA.test(answer.stdout);
}

/** Why an install can't start here, as a code and the numbers the panel says it with; null when it can. */
async function installRefusal(plugin, root) {
  if (!(await canUnpack7z(plugin))) return { code: AceStepRefusal.NoUnpacker, message: MESSAGE.noUnpacker };
  const needBytes = diskNeeded(await sizeOf(archivePath(root)));
  const freeBytes = await plugin.deps.freeBytes(root);
  if (freeBytes >= needBytes) return null;
  const message = MESSAGE.lowDisk(gigabytes(needBytes), Math.floor(freeBytes / 1e9));
  return { code: AceStepRefusal.LowDisk, message, needBytes, freeBytes };
}

/**
 * The panel's Install: refused without a usable GPU; answered with a `refusal` when Windows' tar
 * can't unpack the package or the drive has no room; otherwise it starts and answers at once.
 * Installs pressed together (the page and the Plugins dialog) share one start, so one download runs.
 */
export function install(plugin, ctx) {
  plugin.installCall ??= beginInstall(plugin, ctx).finally(() => {
    plugin.installCall = null;
  });
  return plugin.installCall;
}

async function beginInstall(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  await supportedGpu(plugin);
  if (installing(plugin) || (await installedLayout(root))) return status(plugin, ctx);
  const refusal = await installRefusal(plugin, root);
  if (refusal) return { started: false, refusal, ...(await status(plugin, ctx)) };
  const controller = new AbortController();
  const have = await sizeOf(archivePath(root));
  const job = { phase: InstallPhase.Downloading, completed: have, total: PACKAGE.bytes, active: true, controller };
  plugin.job = job;
  await writeState(plugin, root, { install: { phase: job.phase, at: isoAt(plugin.deps.now()) } });
  job.done = runInstall(plugin, root, job);
  return { started: true, ...(await status(plugin, ctx)) };
}

async function runInstall(plugin, root, job) {
  try {
    const archive = archivePath(root);
    await download(plugin, root, job);
    await setPhase(plugin, root, job, InstallPhase.Verifying);
    const sha256 = await verifyArchive(archive);
    await setPhase(plugin, root, job, InstallPhase.Extracting);
    await extract(plugin, root, archive, job.controller.signal);
    await rm(path.join(root, STORE.download), { recursive: true, force: true });
    const bytes = await folderBytes(path.join(root, STORE.app));
    const installed = { at: isoAt(plugin.deps.now()), sha256, bytes, packageBytes: PACKAGE.bytes };
    await writeState(plugin, root, { installed, download: null });
    await setPhase(plugin, root, job, InstallPhase.Ready);
    job.active = false;
    // Its first start fetches the model weights the confirmation named.
    await startUnlessFull(plugin, root);
  } catch (error) {
    await endInstall(plugin, root, job, error);
  }
}

async function endInstall(plugin, root, job, error) {
  const cancelled = job.controller.signal.aborted;
  job.error = cancelled ? undefined : String(error?.message ?? error);
  job.errorCode = cancelled || typeof error?.code !== "string" ? undefined : error.code;
  job.active = false;
  // A package that changed is never resumed: its bytes are not the pinned package's.
  if (job.errorCode === AceStepRefusal.PackageChanged) await rm(archivePath(root), { force: true }).catch(() => {});
  const phase = cancelled ? InstallPhase.Cancelled : InstallPhase.Failed;
  await setPhase(plugin, root, job, phase).catch(() => {});
}

async function setPhase(plugin, root, job, phase) {
  job.phase = phase;
  await writeState(plugin, root, { install: { phase, error: job.error, errorCode: job.errorCode } });
}

/** A timer that aborts its signal once nothing has arrived for {@link DOWNLOAD_STALL_MS}; `arm` restarts it. */
function stallWatch(plugin) {
  const controller = new AbortController();
  let cancel = () => {};
  const arm = () => {
    cancel();
    cancel = plugin.deps.later(DOWNLOAD_STALL_MS, () => controller.abort());
  };
  arm();
  return { signal: controller.signal, arm, stop: () => cancel() };
}

/** The bytes the package already has on disk; a file larger than the package starts over. */
async function downloadedBytes(archive) {
  const have = await sizeOf(archive);
  if (have <= PACKAGE.bytes) return have;
  await rm(archive, { force: true });
  return 0;
}

/**
 * Where the answer's bytes start in the package, checked before a byte is written: a resumed range
 * must start where the partial download ends, and every answer must be of the pinned package's size.
 */
export function downloadStart(status, headers, have) {
  if (status === 206) {
    const range = CONTENT_RANGE.exec(headers.get("content-range") ?? "");
    if (!range) throw failure(AceStepRefusal.DownloadFailed, MESSAGE.badRange);
    if (Number(range[3]) !== PACKAGE.bytes) throw failure(AceStepRefusal.PackageChanged, MESSAGE.packageChanged);
    if (Number(range[1]) !== have) throw failure(AceStepRefusal.DownloadFailed, MESSAGE.badRange);
    return have;
  }
  if (status !== 200) throw failure(AceStepRefusal.DownloadFailed, MESSAGE.downloadFailed(status));
  const length = headers.get("content-length");
  if (length !== null && Number(length) !== PACKAGE.bytes)
    throw failure(AceStepRefusal.PackageChanged, MESSAGE.packageChanged);
  return 0;
}

/** A resumed download asks for the rest only if the file is the one it started (`If-Range`). */
function rangeHeaders(have, validator) {
  if (have === 0) return {};
  const range = { range: `bytes=${have}-` };
  return typeof validator === "string" && validator ? { ...range, "if-range": validator } : range;
}

const validatorOf = (headers) => headers.get("etag") ?? headers.get("last-modified") ?? null;

/** The package into `archive`, resuming a partial download; a stalled one stops. */
async function download(plugin, root, job) {
  const archive = archivePath(root);
  await mkdir(path.dirname(archive), { recursive: true });
  const have = await downloadedBytes(archive);
  if (have === PACKAGE.bytes) return;
  const validator = have > 0 ? (await readState(root)).download?.validator : undefined;
  const stall = stallWatch(plugin);
  try {
    const signal = AbortSignal.any([job.controller.signal, stall.signal]);
    const headers = rangeHeaders(have, validator);
    const response = await plugin.deps.fetch(PACKAGE.url, { headers, redirect: "error", signal });
    const from = downloadStart(response.status, response.headers, have);
    if (!response.body) throw failure(AceStepRefusal.DownloadFailed, MESSAGE.downloadFailed(response.status));
    await writeState(plugin, root, { download: { validator: validatorOf(response.headers) } });
    await writeBody(response.body, archive, from, job, stall);
  } catch (error) {
    if (stall.signal.aborted && !job.controller.signal.aborted)
      throw failure(AceStepRefusal.DownloadFailed, MESSAGE.stalled);
    throw error;
  } finally {
    stall.stop();
  }
}

/** Appends (or, from 0, writes) the body to `archive`, never past the package's size. */
async function writeBody(body, archive, from, job, stall) {
  const out = createWriteStream(archive, { flags: from > 0 ? "a" : "w" });
  job.completed = from;
  try {
    for await (const chunk of body) {
      stall.arm();
      if (job.completed + chunk.length > PACKAGE.bytes)
        throw failure(AceStepRefusal.PackageChanged, MESSAGE.packageChanged);
      job.completed += chunk.length;
      if (!out.write(chunk)) await once(out, "drain");
    }
  } finally {
    out.end();
    await finished(out).catch(() => {});
  }
}

async function refusePackage(archive, message) {
  await rm(archive, { force: true });
  return failure(AceStepRefusal.BadPackage, message);
}

/** The archive's size, 7z signature and pinned digest, all before it is unpacked; answers its sha256. */
async function verifyArchive(archive) {
  if ((await sizeOf(archive)) !== PACKAGE.bytes) throw await refusePackage(archive, MESSAGE.wrongSize);
  const handle = await open(archive, "r");
  const head = Buffer.alloc(SEVEN_ZIP_MAGIC.length);
  await handle.read(head, 0, head.length, 0).finally(() => handle.close());
  if (!head.equals(SEVEN_ZIP_MAGIC)) throw await refusePackage(archive, MESSAGE.notSevenZip);
  const sha256 = await sha256Of(archive);
  if (sha256 !== PACKAGE.sha256) throw await refusePackage(archive, MESSAGE.wrongDigest);
  return sha256;
}

/** Unpacks with Windows' own tar.exe (bsdtar reads 7z) into a fresh folder, then moves it into place. */
async function extract(plugin, root, archive, signal) {
  const unpacking = path.join(root, STORE.unpacking);
  await rm(unpacking, { recursive: true, force: true });
  await mkdir(unpacking, { recursive: true });
  const tar = system32(plugin.deps.systemRoot, "tar.exe");
  const answer = await plugin.deps.run(tar, ["-x", "-f", archive, "-C", unpacking], {
    timeoutMs: EXTRACT_TIMEOUT_MS,
    signal,
  });
  if (answer.code !== 0) throw failure(AceStepRefusal.BadPackage, MESSAGE.extractFailed(answer.code));
  if (!(await findLayout(unpacking))) throw failure(AceStepRefusal.BadPackage, MESSAGE.layout);
  const app = path.join(root, STORE.app);
  await rm(app, { recursive: true, force: true });
  await rename(unpacking, app);
}

/** The panel's Cancel: the download or unpacking stops; downloaded bytes stay for the next Install. */
export async function cancelInstall(plugin, ctx) {
  plugin.job?.controller.abort();
  await plugin.job?.done;
  return status(plugin, ctx);
}

/** The panel's Remove: stops ACE-Step, waits for it to end, then deletes it, its weights and any partial download. */
export async function remove(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  plugin.job?.controller.abort();
  await plugin.job?.done;
  plugin.job = null;
  await stopServer(plugin, root);
  await plugin.stateWrite?.catch(() => {});
  for (const name of [STORE.app, STORE.unpacking, STORE.download, STORE.staging, STORE.state, STORE.log])
    await rm(path.join(root, name), { recursive: true, force: true, maxRetries: 3 });
  plugin.server = null;
  return status(plugin, ctx);
}

// ---------------------------------------------------------------- the server

/**
 * The server's environment: the backend's Windows basics only ({@link PASSED_ENV}), and ACE-Step's
 * own settings: its address, its key, models loaded before it answers (so its first start fetches
 * the weights, not the first track), the weights from Hugging Face (ModelScope only if that fails)
 * and every cache inside the unpacked package, which Remove deletes.
 */
function serverEnv(base, home, key) {
  const kept = Object.entries(base ?? {}).filter(
    ([name, value]) => PASSED_ENV.has(name.toLowerCase()) && typeof value === "string",
  );
  return {
    ...Object.fromEntries(kept),
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    PYTHONNOUSERSITE: "1",
    HF_HOME: path.join(home, ".cache", "huggingface"),
    HF_HUB_DISABLE_TELEMETRY: "1",
    MODELSCOPE_CACHE: path.join(home, ".cache", "modelscope"),
    ACESTEP_API_HOST: SERVER_HOST,
    ACESTEP_API_PORT: String(SERVER_PORT),
    ACESTEP_API_KEY: key,
    ACESTEP_NO_INIT: "false",
    ACESTEP_DOWNLOAD_SOURCE: "huggingface",
    // As start_api_server.bat: the language model loads when the GPU has room for it.
    ACESTEP_INIT_LLM: "auto",
  };
}

/** The `Authorization` header for the server this backend started or took over; none for another's. */
const authHeaders = (plugin) => (plugin.server?.key ? { authorization: `Bearer ${plugin.server.key}` } : {});

/**
 * Starts ACE-Step's server unless something answers on its port or Genex's server is already
 * starting. Calls that come together share one start, so only one server ever takes the port.
 */
function startServer(plugin, root) {
  plugin.starting ??= spawnServer(plugin, root).finally(() => {
    plugin.starting = null;
  });
  return plugin.starting;
}

/** Starts the server for the page or an install; a full graphics card is told in the status, not thrown. */
async function startUnlessFull(plugin, root) {
  await startServer(plugin, root).catch((error) => {
    if (error?.code !== AceStepRefusal.LowVram) throw error;
  });
}

async function spawnServer(plugin, root) {
  if ((await health(plugin)) !== Health.Down) return;
  // A server this backend started is still loading; one it took over that stopped answering is gone.
  if (plugin.server?.alive && !plugin.server.adopted) return;
  const layout = await installedLayout(root);
  if (!layout) throw failure(AceStepRefusal.NotInstalled, MESSAGE.notInstalled);
  await enoughVram(plugin);
  const key = randomBytes(API_KEY_BYTES).toString("base64url");
  const log = await open(path.join(root, STORE.log), "w");
  const env = serverEnv(plugin.deps.env, layout.home, key);
  const args = [layout.script, "--host", SERVER_HOST, "--port", String(SERVER_PORT)];
  let child;
  try {
    child = plugin.deps.start(layout.python, args, { cwd: layout.home, env, logFd: log.fd });
  } finally {
    await log.close();
  }
  const server = {
    pid: child.pid,
    alive: true,
    exitCode: null,
    key,
    exited: child.exited,
    startedAt: plugin.deps.now(),
  };
  plugin.server = server;
  child.exited.then((code) => {
    server.alive = false;
    server.exitCode = code;
  });
  await writeState(plugin, root, { server: { pid: child.pid, key, startedAt: isoAt(server.startedAt) } });
}

/** The program file a process runs, asked of Windows by its pid; null when it doesn't say. */
async function programOf(plugin, pid) {
  const shell = path.win32.join(plugin.deps.systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const query = `(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId=${pid}').ExecutablePath`;
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query];
  const answer = await plugin.deps.run(shell, args, { timeoutMs: IDENTITY_TIMEOUT_MS }).catch(() => null);
  const program = answer?.code === 0 ? answer.stdout.trim() : "";
  return program || null;
}

const samePath = (a, b) => path.win32.normalize(a).toLowerCase() === path.win32.normalize(b).toLowerCase();

/**
 * Whether `pid` is still ACE-Step's Python from this plugin's storage, as a server an earlier
 * backend started and left behind would be: never a process that only reuses its pid.
 */
async function isOurServer(plugin, root, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const layout = await installedLayout(root);
  if (!layout) return false;
  const program = await programOf(plugin, pid);
  return program !== null && samePath(program, layout.python);
}

/**
 * Takes over a server an earlier backend started and left running (it ended without stopping it):
 * once it answers and is still that backend's Python, its key, idle stop and Stop are this one's.
 */
async function adoptLeftServer(plugin, root) {
  if (plugin.adoptChecked || plugin.server) return;
  const recorded = (await readState(root)).server;
  const pid = recordedPid(recorded);
  if (pid === null) {
    plugin.adoptChecked = true;
    return;
  }
  if ((await health(plugin)) !== Health.AceStep) return;
  plugin.adoptChecked = true;
  if (!(await isOurServer(plugin, root, pid))) return;
  const key = typeof recorded.key === "string" ? recorded.key : null;
  plugin.server = { pid, alive: true, adopted: true, answered: true, exitCode: null, key, startedAt: null };
  stopWhenIdle(plugin, root);
}

/** The pid Stop ends: this backend's own server, or one it took over or that state.json names, checked first. */
async function stopTarget(plugin, root) {
  const server = plugin.server;
  if (server?.alive && !server.adopted) return server.pid;
  const pid = server?.alive ? server.pid : recordedPid((await readState(root)).server);
  if (pid === null) return null;
  return (await isOurServer(plugin, root, pid)) ? pid : null;
}

/** Ends the server Genex started with its process tree, and waits a while for it to be gone. */
async function stopServer(plugin, root) {
  plugin.cancelIdle?.();
  plugin.cancelIdle = null;
  const pid = await stopTarget(plugin, root);
  if (pid === null) return false;
  const server = plugin.server;
  if (server) server.stopped = true;
  const [file, args] = taskkill(plugin.deps.systemRoot, pid);
  await plugin.deps.run(file, args, { timeoutMs: TASKKILL_TIMEOUT_MS }).catch(() => null);
  if (server?.exited) await Promise.race([server.exited, plugin.deps.wait(STOP_WAIT_MS)]);
  if (server) server.alive = false;
  await writeState(plugin, root, { server: null });
  return true;
}

function markAnswered(plugin) {
  if (plugin.server?.alive) plugin.server.answered = true;
}

/** Waits for a starting server until `readyBy`; true once ACE-Step answers, false when the wait is over. */
async function serverReady(plugin, root, signal, readyBy) {
  for (;;) {
    const answer = await health(plugin, signal);
    const ours = plugin.server?.alive === true;
    if (answer === Health.AceStep) {
      markAnswered(plugin);
      return true;
    }
    const stranger = answer === Health.Other || (answer === Health.Silent && !ours);
    if (stranger) throw failure(AceStepRefusal.NotAceStep, MESSAGE.notAceStep);
    if (plugin.server && !ours)
      throw failure(
        AceStepRefusal.ServerFailed,
        MESSAGE.failed(await tailOf(path.join(root, STORE.log), FAILED_LOG_BYTES)),
      );
    if (plugin.deps.now() >= readyBy) return false;
    await plugin.deps.wait(POLL_INTERVAL_MS, signal);
  }
}

/**
 * Stops the server Genex started once it has made nothing for a while. Armed only while no track is
 * being made, after a track or once a started server answers, never while it is still starting
 * (its first start downloads the weights).
 */
function stopWhenIdle(plugin, root) {
  plugin.cancelIdle?.();
  plugin.cancelIdle = null;
  if (plugin.making > 0) return;
  plugin.cancelIdle = plugin.deps.later(IDLE_STOP_MS, () => {
    if (plugin.making === 0) stopServer(plugin, root).catch(() => {});
  });
}

// ---------------------------------------------------------------- music

const isPassingStatus = (status) => status === 429 || status >= 500;

/** One request to the local server; a server that doesn't answer is a passing failure. */
async function request(plugin, route, init, signal, timeoutMs) {
  try {
    return await plugin.deps.fetch(`${SERVER}${route}`, {
      ...init,
      redirect: "error",
      signal: within(timeoutMs, signal),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw failure(AceStepRefusal.ServerError, MESSAGE.unreachable, { transient: true });
  }
}

/** One request to ACE-Step's API; its `{data, code, error}` wrapper unwrapped, its size bounded. */
async function api(plugin, route, body, signal) {
  const headers = { ...authHeaders(plugin), "content-type": "application/json" };
  const init = { method: "POST", headers, body: JSON.stringify(body) };
  const response = await request(plugin, route, init, signal, REQUEST_TIMEOUT_MS);
  const bytes = await readCapped(response, MAX_ANSWER_BYTES, () =>
    failure(AceStepRefusal.ServerError, MESSAGE.answerTooLarge),
  );
  const text = bytes.toString("utf8");
  if (!response.ok) {
    const transient = isPassingStatus(response.status);
    throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(response.status, clip(text)), { transient });
  }
  const answer = parseJson(text);
  if (!answer || typeof answer !== "object") throw failure(AceStepRefusal.ServerError, MESSAGE.notJson);
  if (answer.code !== undefined && answer.code !== 200)
    throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(answer.code, clip(answer.error)));
  return answer.data;
}

function parseResults(result) {
  if (Array.isArray(result)) return result;
  const parsed = parseJson(String(result ?? "[]"));
  return Array.isArray(parsed) ? parsed : [];
}

/** The task's first result once ACE-Step finished it, null while it runs; a task it failed is refused. */
function settledResult(entry) {
  if (!entry) return null;
  const results = parseResults(entry.result);
  if (entry.status === 1) return results.find((result) => result?.file) ?? results[0] ?? {};
  if (entry.status !== 2) return null;
  const why = results[0]?.error ?? entry.progress_text ?? "no reason given";
  throw failure(AceStepRefusal.GenerationFailed, MESSAGE.generationFailed(clip(why)));
}

/** Asks for `taskId`'s state, asking again after a passing failure, at most {@link RETRY_ATTEMPTS} times in a row. */
async function queryTask(plugin, taskId, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      const data = await api(plugin, "/query_result", { task_id_list: [taskId] }, signal);
      return Array.isArray(data) ? data.find((item) => item?.task_id === taskId) : undefined;
    } catch (error) {
      if (!error?.transient || attempt >= RETRY_ATTEMPTS) throw error;
      await plugin.deps.wait(RETRY_PAUSE_MS, signal);
    }
  }
}

/** The task's result once ACE-Step has finished it, polled until `doneBy`. */
async function finishedTask(plugin, taskId, signal, doneBy) {
  for (;;) {
    const result = settledResult(await queryTask(plugin, taskId, signal));
    if (result) return result;
    if (plugin.deps.now() >= doneBy) throw failure(AceStepRefusal.GenerationTimeout, MESSAGE.generationTimeout);
    await plugin.deps.wait(POLL_INTERVAL_MS, signal);
  }
}

async function fetchAudioOnce(plugin, route, signal) {
  const response = await request(plugin, route, { headers: authHeaders(plugin) }, signal, AUDIO_TIMEOUT_MS);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const transient = isPassingStatus(response.status);
    throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(response.status, "no audio"), { transient });
  }
  const bytes = await readCapped(response, MAX_AUDIO_BYTES, () => failure(AceStepRefusal.BadAudio, MESSAGE.tooLarge));
  if (!isMp3(bytes)) throw failure(AceStepRefusal.BadAudio, MESSAGE.notMp3);
  return bytes;
}

/** The track's MP3 from ACE-Step's own audio route, size-capped and checked, asked again after a passing failure. */
async function fetchAudio(plugin, route, signal) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchAudioOnce(plugin, route, signal);
    } catch (error) {
      if (!error?.transient || attempt >= RETRY_ATTEMPTS) throw error;
      await plugin.deps.wait(RETRY_PAUSE_MS, signal);
    }
  }
}

/** Stages the track beside provenance.json, delivers both into the game, and cleans up. */
async function deliver(plugin, ctx, root, name, audio, record) {
  const jobId = randomUUID();
  const staging = path.join(root, STORE.staging, jobId);
  await mkdir(staging, { recursive: true });
  try {
    await writeFile(path.join(staging, name), audio);
    const sha256 = createHash("sha256").update(audio).digest("hex");
    const madeAt = isoAt(plugin.deps.now());
    const provenance = { ...record, file: name, bytes: audio.length, sha256, madeAt, license: LICENSE };
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, sha256 };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Refuses a call that can't make music here: no usable GPU, an install under way, or nothing installed. */
async function readyToMake(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  const gpu = await supportedGpu(plugin);
  if (installing(plugin)) throw failure(AceStepRefusal.Installing, MESSAGE.installing);
  if (!(await installedLayout(root))) throw failure(AceStepRefusal.NotInstalled, MESSAGE.notInstalled);
  await adoptLeftServer(plugin, root);
  return { root, gpu };
}

/** The agent's `make-music`: one MP3 made locally, delivered with provenance, within the tool's deadline. */
export async function makeMusic(plugin, args, ctx) {
  const request = musicRequest(args);
  const until = plugin.deps.now() + CALL_BUDGET_MS;
  const { root, gpu } = await readyToMake(plugin, ctx);
  // No idle stop while this track is on its way; the next one is armed once it is done.
  plugin.cancelIdle?.();
  plugin.cancelIdle = null;
  plugin.making++;
  try {
    return await makeTrack(plugin, ctx, { root, gpu, request, until });
  } finally {
    plugin.making--;
    if (plugin.server?.alive && plugin.server.answered) stopWhenIdle(plugin, root);
  }
}

/** The `/release_task` body: one track of the asked length as an MP3, planned first when the GPU has room. */
function releaseBody(request, thinking) {
  return {
    prompt: request.prompt,
    lyrics: request.lyrics || INSTRUMENTAL,
    audio_duration: request.seconds,
    audio_format: "mp3",
    batch_size: 1,
    thinking,
    use_random_seed: true,
  };
}

/** What provenance.json says of a track besides its file and digest. */
async function trackRecord(root, request, result, gpu, thinking) {
  const metas = result.metas && typeof result.metas === "object" ? result.metas : {};
  const installed = (await readState(root)).installed;
  return {
    source: "ACE-Step 1.5, run locally on this computer",
    package: { url: PACKAGE.url, sha256: installed?.sha256 ?? PACKAGE.sha256 },
    model: result.dit_model || DEFAULT_MODEL,
    languageModel: thinking ? result.lm_model || null : null,
    prompt: request.prompt,
    lyrics: request.lyrics || null,
    instrumental: !request.lyrics,
    seconds: request.seconds,
    bpm: Number.isFinite(metas.bpm) ? metas.bpm : null,
    keyScale: typeof metas.keyscale === "string" && metas.keyscale ? metas.keyscale : null,
    seed: result.seed_value ?? null,
    gpu: gpu.name,
  };
}

async function makeTrack(plugin, ctx, { root, gpu, request, until }) {
  await startServer(plugin, root);
  const readyBy = Math.min(plugin.deps.now() + SERVER_READY_WAIT_MS, until);
  if (!(await serverReady(plugin, root, ctx.signal, readyBy)))
    throw failure(AceStepRefusal.ServerStarting, MESSAGE.starting);
  const thinking = gpu.vramMb > THINKING_ABOVE_VRAM_MB;
  // Never asked again: a second ask would make a second track.
  const task = await api(plugin, "/release_task", releaseBody(request, thinking), ctx.signal);
  const taskId = String(task?.task_id ?? "");
  if (!TASK_ID.test(taskId)) throw failure(AceStepRefusal.ServerError, MESSAGE.noTaskId);
  const doneBy = Math.min(plugin.deps.now() + GENERATION_TIMEOUT_MS, until - AUDIO_RESERVE_MS);
  const result = await finishedTask(plugin, taskId, ctx.signal, doneBy);
  const audio = await fetchAudio(plugin, audioRoute(result.file), ctx.signal);
  const record = await trackRecord(root, request, result, gpu, thinking);
  const delivered = await deliver(plugin, ctx, root, request.name, audio, record);
  return { ...delivered, seconds: request.seconds, model: record.model, instrumental: record.instrumental };
}

// ---------------------------------------------------------------- status

async function installationOf(plugin, root, state) {
  const job = plugin.job;
  if (job) {
    const { phase, completed, total, active, error, errorCode } = job;
    return { phase, completed, total, active, error, errorCode };
  }
  const phase = state.install?.phase;
  if (!phase) return null;
  const completed = await sizeOf(archivePath(root));
  const underWay = [InstallPhase.Downloading, InstallPhase.Verifying, InstallPhase.Extracting].includes(phase);
  if (underWay) return { phase: InstallPhase.Interrupted, completed, total: PACKAGE.bytes, active: false };
  const { error, errorCode } = state.install;
  return { phase, completed, total: PACKAGE.bytes, active: false, error, errorCode };
}

function serverStateOf(answer, server) {
  if (answer === Health.AceStep) return ServerState.Ready;
  if (server?.alive) return ServerState.Starting;
  if (server && !server.stopped && !server.adopted && server.exitCode !== 0) return ServerState.Failed;
  return ServerState.Stopped;
}

async function serverOf(plugin, root) {
  const answer = await health(plugin);
  const server = plugin.server;
  // A server Genex started answers: from here it stops by itself when it has been idle a while.
  if (answer === Health.AceStep && server?.alive) server.answered = true;
  if (answer === Health.AceStep && server?.alive && !plugin.cancelIdle) stopWhenIdle(plugin, root);
  // One taken over that no longer answers is gone.
  if (answer === Health.Down && server?.adopted) server.alive = false;
  const state = serverStateOf(answer, server);
  const log = state === ServerState.Ready ? "" : await tailOf(path.join(root, STORE.log));
  const foreign = answer === Health.Other || (answer === Health.Silent && !server?.alive);
  const refusal = state === ServerState.Stopped ? plugin.startRefusal : null;
  return { state, ours: Boolean(server?.alive), foreign, address: `${SERVER_HOST}:${SERVER_PORT}`, log, refusal };
}

/** Everything the panel shows: the GPU, the install and the server, as codes and numbers. */
export async function status(plugin, ctx, fresh = false) {
  const root = await rootOf(plugin, ctx);
  const [gpu, state, layout] = await Promise.all([probeGpu(plugin, fresh), readState(root), installedLayout(root)]);
  if (layout) await adoptLeftServer(plugin, root);
  const installed = layout
    ? { path: layout.home, bytes: state.installed?.bytes ?? null, sha256: state.installed?.sha256 ?? null }
    : null;
  const have = await sizeOf(archivePath(root));
  const free = await plugin.deps.freeBytes(root).catch(() => null);
  return {
    gpu,
    requirement: { minVramMb: MIN_VRAM_MB + VRAM_SLACK_MB, minDriver: MIN_DRIVER },
    installed,
    installation: await installationOf(plugin, root, state),
    server: await serverOf(plugin, root),
    disk: { free, needed: diskNeeded(have) },
    download: { bytes: PACKAGE.bytes, weightsBytes: WEIGHTS_BYTES, unpackedBytes: UNPACKED_BYTES },
  };
}

/** What the agent's `status` tool says: no paths and no logs, which stay on the plugin's page. */
async function agentStatus(plugin, ctx) {
  const full = await status(plugin, ctx);
  const supported = full.gpu.state === GpuState.Ready;
  let next = MESSAGE.notInstalled;
  if (!supported) next = full.gpu.detail;
  else if (full.installation?.active) next = MESSAGE.installing;
  else if (full.installed) next = "Ready: call ace-step__make-music. A stopped server starts on the first call.";
  return {
    supported,
    gpu: full.gpu.name ? `${full.gpu.name}, ${full.gpu.vramMb} MB` : null,
    installed: Boolean(full.installed),
    installing: Boolean(full.installation?.active),
    server: full.server.state,
    next,
  };
}

/** The panel's Start: the server's state, with why it didn't start when the graphics card is full. */
export async function startAction(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  await supportedGpu(plugin);
  await startUnlessFull(plugin, root);
  return status(plugin, ctx);
}

async function stopAction(plugin, ctx) {
  await stopServer(plugin, await rootOf(plugin, ctx));
  return status(plugin, ctx);
}

// ---------------------------------------------------------------- the backend

let shared = null;

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => {
  shared ??= createAceStep(systemDeps());
  const plugin = shared;
  const tools = {
    "make-music": (args, ctx) => makeMusic(plugin, args, ctx),
    status: (_args, ctx) => agentStatus(plugin, ctx),
  };
  const actions = {
    status: (args, ctx) => status(plugin, ctx, args?.fresh === true),
    install: (_args, ctx) => install(plugin, ctx),
    "cancel-install": (_args, ctx) => cancelInstall(plugin, ctx),
    remove: (_args, ctx) => remove(plugin, ctx),
    "start-server": (_args, ctx) => startAction(plugin, ctx),
    "stop-server": (_args, ctx) => stopAction(plugin, ctx),
  };
  return {
    async tool(name, args, ctx) {
      if (!Object.hasOwn(tools, name)) throw failure(AceStepRefusal.UnknownCall, MESSAGE.unknown("tool", name));
      return tools[name](args, ctx);
    },
    async action(name, args, ctx) {
      if (!Object.hasOwn(actions, name)) throw failure(AceStepRefusal.UnknownCall, MESSAGE.unknown("action", name));
      return actions[name](args, ctx);
    },
  };
};
