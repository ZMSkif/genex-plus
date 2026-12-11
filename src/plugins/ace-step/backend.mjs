// ACE-Step Music: music for the game made on this computer by ACE-Step 1.5 (MIT code and weights;
// its output may be used commercially). The person installs ACE-Step's portable Windows package
// once from the plugin's page: the backend downloads the 7z into the plugin's storage, unpacks it
// with Windows' own tar.exe and starts ACE-Step's REST server, which fetches its model weights on
// its first start. `make-music` then asks that server (127.0.0.1 only) for one track and delivers
// the MP3 with provenance.json.
//
// Why the backend runs ACE-Step itself, outside Genex's process sandbox, as the Unity and Roblox
// plugins run their vendors' programs: the host's managed runtimes pin only dmg, tar.gz or zip
// downloads with a known digest, and a managed job lasts at most five minutes with no network,
// while ACE-Step is a 7z, a long-lived local server and downloads its own weights. Every program
// here is started by its absolute path with an argument list, never through a shell, and every
// program it starts is ended with its process tree when the backend stops.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

/** ACE-Step's portable Windows package, as files.acemusic.ai served it on 2026-12-10. */
const PACKAGE = {
  url: "https://files.acemusic.ai/acemusic/win/ACE-Step-1.5.7z",
  bytes: 2_403_883_448,
  /** Measured on 2026-12-11 from a full download of exactly `bytes` bytes. */
  sha256: "25402adb2a852a8792d0b562af7e9c7c5f84f35503542e0586fb6c033193e486",
};
/** What the package unpacks to (measured from its file list) and the weights its first start fetches. */
const UNPACKED_BYTES = 8_170_000_000;
const WEIGHTS_BYTES = 10_000_000_000;
/** Room left on the drive after everything is in place. */
const DISK_MARGIN_BYTES = 2_000_000_000;
const SEVEN_ZIP_MAGIC = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);

/** ACE-Step's own floor for its language model beside the music model, and CUDA 12.8's Windows driver. */
const MIN_VRAM_MB = 6 * 1024;
const MIN_DRIVER = "570.65";
/** From here the language model plans the song first ("thinking"), which ACE-Step advises for quality. */
const THINKING_MIN_VRAM_MB = 8 * 1024;

const SERVER_HOST = "127.0.0.1";
const SERVER_PORT = 8001;
const SERVER = `http://${SERVER_HOST}:${SERVER_PORT}`;
const SERVICE_NAME = "ACE-Step API";
const DEFAULT_MODEL = "acestep-v15-turbo";
const INSTRUMENTAL = "[Instrumental]";

const GPU_PROBE_TIMEOUT_MS = 10 * 1000;
/** How long a GPU answer is reused: the panel asks every few seconds. */
const GPU_CACHE_MS = 5 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 3 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
/** A download that receives nothing this long is stopped; Install again resumes it. */
const DOWNLOAD_STALL_MS = 60 * 1000;
const EXTRACT_TIMEOUT_MS = 60 * 60 * 1000;
const TASKKILL_TIMEOUT_MS = 15 * 1000;
/** How long `make-music` waits for a starting server (loading its models) before it answers `server-starting`. */
const SERVER_READY_WAIT_MS = 3 * 60 * 1000;
/** How long one track may take once ACE-Step has it. With the server's start this stays within the tool's 9 minutes. */
const GENERATION_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 2 * 1000;
/** A server Genex started is stopped after this long without a track, giving the GPU's memory back. */
const IDLE_STOP_MS = 20 * 60 * 1000;

const MIN_SECONDS = 10;
const MAX_SECONDS = 240;
const DEFAULT_SECONDS = 60;
const MAX_PROMPT = 1000;
const MAX_LYRICS = 4000;
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const LOG_TAIL_BYTES = 4000;
const ERROR_TEXT_CHARS = 400;
/** A file name the game gets: one plain part. */
const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.mp3$/;
const TASK_ID = /^[A-Za-z0-9_-]{1,100}$/;
const AUDIO_ROUTE = "/v1/audio?path=";
/** A file on one of this computer's drives (`C:\…`), never a share (`\\server`, `//server`). */
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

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

/** Why a call is refused: a code Studio counts beside words the agent reads. */
export const AceStepRefusal = {
  Unsupported: "unsupported",
  NotInstalled: "not-installed",
  Installing: "installing",
  LowDisk: "low-disk",
  BadArgs: "bad-args",
  BadName: "bad-name",
  ServerStarting: "server-starting",
  ServerFailed: "server-failed",
  ServerError: "server-error",
  NotAceStep: "not-ace-step",
  GenerationFailed: "generation-failed",
  GenerationTimeout: "generation-timeout",
  DownloadFailed: "download-failed",
  BadPackage: "bad-package",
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

const MESSAGE = {
  noGpu:
    "ACE-Step needs an NVIDIA graphics card with at least 6 GB of memory, and this computer has none, so local music generation isn't supported here. Use a computer with such a card (an RTX 3060 or newer, for example).",
  tooSmall: (name, gb) =>
    `${name} has ${gb} GB of memory and ACE-Step needs at least 6 GB, so local music generation isn't supported on this computer.`,
  oldDriver: (driver) =>
    `ACE-Step needs NVIDIA driver ${MIN_DRIVER} or newer (CUDA 12.8); this computer has ${driver}. Update the NVIDIA driver, then check again.`,
  otherSystem:
    "The ACE-Step package this plugin installs is for Windows, so local music generation isn't supported on this system.",
  probeFailed:
    "NVIDIA's nvidia-smi didn't answer, so Genex can't tell whether this computer's graphics card runs ACE-Step. Check again; if it keeps failing, reinstall the NVIDIA driver.",
  ready: (name, gb) => `${name}, ${gb} GB.`,
  notInstalled:
    "ACE-Step isn't installed. Ask the person to install it on the ACE-Step Music plugin's page (a 2.4 GB download, then about 10 GB of model weights).",
  installing: "ACE-Step is still being installed; the plugin's page shows how far it is. Try again once it is ready.",
  lowDisk: (needGb, freeGb) =>
    `ACE-Step needs about ${needGb} GB free on the drive with Genex's storage, and it has ${freeGb} GB. Free some space, then install again.`,
  starting:
    "ACE-Step is still starting: its first start downloads about 10 GB of model weights, later starts load them in a minute or two. Try again in a few minutes; the plugin's page shows its state.",
  failed: (tail) => `ACE-Step's server stopped while starting. The end of its log:\n${tail}`,
  notAceStep: `Something other than ACE-Step answers on ${SERVER_HOST}:${SERVER_PORT}. Stop it, then try again.`,
  badPrompt: `prompt is required: the style, mood, instruments and tempo, at most ${MAX_PROMPT} characters.`,
  badLyrics: `lyrics must be text of at most ${MAX_LYRICS} characters.`,
  badSeconds: `seconds must be a number from ${MIN_SECONDS} to ${MAX_SECONDS}.`,
  badName: "name must be one plain file name ending in .mp3, such as boss_theme.mp3.",
  serverAnswered: (status, text) => `ACE-Step answered ${status}: ${text}`,
  generationFailed: (text) => `ACE-Step could not make the track: ${text}`,
  generationTimeout: "ACE-Step did not finish the track in time. Try a shorter track, or again in a moment.",
  noAudio: "ACE-Step finished without an audio file.",
  badAudioPath: "ACE-Step named its audio file in a way Genex doesn't fetch.",
  tooLarge: `The track is over ${MAX_AUDIO_BYTES} bytes.`,
  downloadFailed: (status) => `The ACE-Step download answered ${status}. Install again later.`,
  stalled: "The ACE-Step download stopped receiving data. Install again to resume it.",
  wrongSize: "The downloaded package isn't the size it should be. Install again to download it anew.",
  notSevenZip: "The downloaded package isn't a 7z archive. Install again to download it anew.",
  wrongDigest: "The downloaded package doesn't match its pinned digest. Install again to download it anew.",
  layout: "The unpacked package has no python_embeded\\python.exe beside acestep\\api_server.py.",
  extractFailed: (code) => `Windows' tar could not unpack the package (exit ${code}).`,
  unknown: (what, name) => `No ${what} named ${name}.`,
};

/** A refusal the agent or the panel reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

const gigabytes = (bytes) => Math.ceil(bytes / 1_000_000_000);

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

/** One `make-music` request, checked whole before anything runs. */
export function musicRequest(args) {
  const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
  if (!prompt || prompt.length > MAX_PROMPT) throw failure(AceStepRefusal.BadArgs, MESSAGE.badPrompt);
  const lyricsGiven = args.lyrics !== undefined && args.lyrics !== null;
  if (lyricsGiven && typeof args.lyrics !== "string") throw failure(AceStepRefusal.BadArgs, MESSAGE.badLyrics);
  const lyrics = lyricsGiven ? args.lyrics.trim() : "";
  if (lyrics.length > MAX_LYRICS) throw failure(AceStepRefusal.BadArgs, MESSAGE.badLyrics);
  const seconds = args.seconds === undefined ? DEFAULT_SECONDS : Number(args.seconds);
  if (!(seconds >= MIN_SECONDS && seconds <= MAX_SECONDS)) throw failure(AceStepRefusal.BadArgs, MESSAGE.badSeconds);
  const name = String(args.name ?? "");
  if (!GAME_NAME.test(name)) throw failure(AceStepRefusal.BadName, MESSAGE.badName);
  return { prompt, lyrics, seconds, name };
}

/** Where ACE-Step put a track, as a route on its own server; anything else is refused. */
export function audioRoute(file) {
  if (typeof file !== "string" || !file) throw failure(AceStepRefusal.ServerError, MESSAGE.noAudio);
  if (file.startsWith(AUDIO_ROUTE)) return file;
  if (DRIVE_PATH.test(file)) return `${AUDIO_ROUTE}${encodeURIComponent(file)}`;
  throw failure(AceStepRefusal.ServerError, MESSAGE.badAudioPath);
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

async function readState(root) {
  const text = await readFile(path.join(root, STORE.state), "utf8").catch(() => "{}");
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function writeState(root, change) {
  const state = { ...(await readState(root)), ...change };
  const file = path.join(root, STORE.state);
  await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
  return state;
}

// ---------------------------------------------------------------- the computer, injectable

/** The programs this backend started that still run: ended with their trees when the backend exits. */
const livePids = new Set();
let exitHooked = false;

/** A Windows program in System32, by its absolute path whatever system runs this code. */
const system32 = (systemRoot, program) => path.win32.join(systemRoot, "System32", program);

function taskkill(systemRoot, pid) {
  return [system32(systemRoot, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]];
}

function hookExit(systemRoot) {
  if (exitHooked) return;
  exitHooked = true;
  process.once("exit", () => {
    for (const pid of livePids) {
      const [file, args] = taskkill(systemRoot, pid);
      try {
        execFileSync(file, args, { windowsHide: true, stdio: "ignore", timeout: TASKKILL_TIMEOUT_MS });
      } catch {
        // It ended already.
      }
    }
  });
}

/** The real computer: programs by absolute path with argument lists, no shell. */
export function systemDeps() {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return {
    platform: process.platform,
    systemRoot,
    fetch: (url, init) => fetch(url, init),
    wait: (ms, signal) => sleep(ms, undefined, signal ? { signal } : undefined),
    now: () => Date.now(),
    freeBytes: async (dir) => {
      const info = await statfs(dir);
      return info.bavail * info.bsize;
    },
    run: (file, args, options) =>
      new Promise((resolve, reject) => {
        hookExit(systemRoot);
        const exec = { timeout: options.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, signal: options.signal };
        const child = execFile(file, args, exec, (error, stdout, stderr) => {
          livePids.delete(child.pid);
          const code = error && typeof error.code === "number" ? error.code : 0;
          if (error && code === 0) return reject(error);
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        });
        if (child.pid) livePids.add(child.pid);
      }),
    start: (file, args, options) => {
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
    },
    later: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------- the plugin

/**
 * One backend's ACE-Step: its GPU answer, its install job and the server it started. Activation
 * makes it and calls nothing; every call reads the plugin's storage root from the host first.
 */
export function createAceStep(deps) {
  return { deps, root: null, gpu: null, job: null, server: null, starting: null, making: 0, cancelIdle: null };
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

async function supportedGpu(plugin) {
  const gpu = await probeGpu(plugin);
  if (gpu.state !== GpuState.Ready) throw failure(AceStepRefusal.Unsupported, gpu.detail);
  return gpu;
}

const installing = (plugin) => plugin.job?.active === true;

/** ACE-Step's layout when it is installed, else null. */
const installedLayout = (root) => findLayout(path.join(root, STORE.app));

/** Whether ACE-Step answers on its port, and whether what answers is ACE-Step. */
async function health(plugin, signal) {
  try {
    const response = await plugin.deps.fetch(`${SERVER}/health`, {
      redirect: "error",
      signal: within(HEALTH_TIMEOUT_MS, signal),
    });
    if (!response.ok) return { up: true, aceStep: false };
    const body = await response.json();
    return { up: true, aceStep: body?.data?.service === SERVICE_NAME && body?.data?.status === "ok" };
  } catch {
    return { up: false, aceStep: false };
  }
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

/** The panel's Install: refused without a usable GPU or room on the drive; otherwise it starts and answers. */
export async function install(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  await supportedGpu(plugin);
  if (installing(plugin) || (await installedLayout(root))) return status(plugin, ctx);
  const archive = path.join(root, STORE.download, STORE.archive);
  const have = await sizeOf(archive);
  const need = diskNeeded(have);
  const free = await plugin.deps.freeBytes(root);
  if (free < need) throw failure(AceStepRefusal.LowDisk, MESSAGE.lowDisk(gigabytes(need), Math.floor(free / 1e9)));
  const controller = new AbortController();
  const job = { phase: InstallPhase.Downloading, completed: have, total: PACKAGE.bytes, active: true, controller };
  plugin.job = job;
  await writeState(root, { install: { phase: job.phase, at: new Date(plugin.deps.now()).toISOString() } });
  job.done = runInstall(plugin, root, job);
  return { started: true, ...(await status(plugin, ctx)) };
}

async function runInstall(plugin, root, job) {
  try {
    const archive = path.join(root, STORE.download, STORE.archive);
    await download(plugin, archive, job);
    await setPhase(root, job, InstallPhase.Verifying);
    const sha256 = await verifyArchive(archive);
    await setPhase(root, job, InstallPhase.Extracting);
    await extract(plugin, root, archive, job.controller.signal);
    await rm(path.join(root, STORE.download), { recursive: true, force: true });
    const bytes = await folderBytes(path.join(root, STORE.app));
    const at = new Date(plugin.deps.now()).toISOString();
    await writeState(root, { installed: { at, sha256, bytes, packageBytes: PACKAGE.bytes } });
    await setPhase(root, job, InstallPhase.Ready);
    job.active = false;
    // Its first start fetches the model weights the confirmation named.
    await startServer(plugin, root);
  } catch (error) {
    const cancelled = job.controller.signal.aborted;
    job.error = cancelled ? undefined : String(error?.message ?? error);
    job.active = false;
    await setPhase(root, job, cancelled ? InstallPhase.Cancelled : InstallPhase.Failed).catch(() => {});
  }
}

async function setPhase(root, job, phase) {
  job.phase = phase;
  await writeState(root, { install: { phase, error: job.error } });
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

/** The package into `archive`, resuming a partial download; a stalled one stops. */
async function download(plugin, archive, job) {
  await mkdir(path.dirname(archive), { recursive: true });
  const have = await downloadedBytes(archive);
  if (have === PACKAGE.bytes) return;
  const stall = stallWatch(plugin);
  try {
    const headers = have > 0 ? { range: `bytes=${have}-` } : {};
    const signal = AbortSignal.any([job.controller.signal, stall.signal]);
    const response = await plugin.deps.fetch(PACKAGE.url, { headers, redirect: "error", signal });
    if (!response.ok || !response.body)
      throw failure(AceStepRefusal.DownloadFailed, MESSAGE.downloadFailed(response.status));
    // A server that ignores the range sends the whole package again.
    const resumed = have > 0 && response.status === 206;
    job.completed = resumed ? have : 0;
    const out = createWriteStream(archive, { flags: resumed ? "a" : "w" });
    for await (const chunk of response.body) {
      stall.arm();
      job.completed += chunk.length;
      if (!out.write(chunk)) await once(out, "drain");
    }
    out.end();
    await finished(out);
  } catch (error) {
    if (stall.signal.aborted && !job.controller.signal.aborted)
      throw failure(AceStepRefusal.DownloadFailed, MESSAGE.stalled);
    throw error;
  } finally {
    stall.stop();
  }
}

/** The archive's size, 7z signature and pinned digest; answers its sha256. */
async function verifyArchive(archive) {
  if ((await sizeOf(archive)) !== PACKAGE.bytes) {
    await rm(archive, { force: true });
    throw failure(AceStepRefusal.BadPackage, MESSAGE.wrongSize);
  }
  const handle = await open(archive, "r");
  const head = Buffer.alloc(SEVEN_ZIP_MAGIC.length);
  await handle.read(head, 0, head.length, 0).finally(() => handle.close());
  if (!head.equals(SEVEN_ZIP_MAGIC)) {
    await rm(archive, { force: true });
    throw failure(AceStepRefusal.BadPackage, MESSAGE.notSevenZip);
  }
  const sha256 = await sha256Of(archive);
  if (PACKAGE.sha256 && sha256 !== PACKAGE.sha256) {
    await rm(archive, { force: true });
    throw failure(AceStepRefusal.BadPackage, MESSAGE.wrongDigest);
  }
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

/** The panel's Remove: stops ACE-Step and deletes it, its weights and any partial download. */
export async function remove(plugin, ctx) {
  const root = await rootOf(plugin, ctx);
  plugin.job?.controller.abort();
  await plugin.job?.done;
  plugin.job = null;
  await stopServer(plugin, root);
  for (const name of [STORE.app, STORE.unpacking, STORE.download, STORE.state, STORE.log])
    await rm(path.join(root, name), { recursive: true, force: true, maxRetries: 3 });
  return status(plugin, ctx);
}

// ---------------------------------------------------------------- the server

/** Variables of the backend's own that ACE-Step's Python has no use for. */
const BACKEND_ONLY_ENV = /^(ELECTRON_|STUDIO_|GENEX_)/i;

/** The server's environment: the backend's Windows basics, and ACE-Step's own settings as its launcher sets them. */
function serverEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !BACKEND_ONLY_ENV.test(name)));
  return {
    ...env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUNBUFFERED: "1",
    ACESTEP_API_HOST: SERVER_HOST,
    ACESTEP_API_PORT: String(SERVER_PORT),
    // As start_api_server.bat: the language model loads when the GPU has room for it.
    ACESTEP_INIT_LLM: "auto",
  };
}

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

async function spawnServer(plugin, root) {
  if ((await health(plugin)).up) return;
  if (plugin.server?.alive) return;
  const layout = await installedLayout(root);
  if (!layout) throw failure(AceStepRefusal.NotInstalled, MESSAGE.notInstalled);
  const log = await open(path.join(root, STORE.log), "w");
  const env = serverEnv();
  const args = [layout.script, "--host", SERVER_HOST, "--port", String(SERVER_PORT)];
  let child;
  try {
    child = plugin.deps.start(layout.python, args, { cwd: layout.home, env, logFd: log.fd });
  } finally {
    await log.close();
  }
  const server = { pid: child.pid, alive: true, exitCode: null, startedAt: plugin.deps.now() };
  plugin.server = server;
  child.exited.then((code) => {
    server.alive = false;
    server.exitCode = code;
  });
  await writeState(root, { server: { pid: child.pid, startedAt: new Date(server.startedAt).toISOString() } });
}

/** Whether `pid` is still a Python, as a server an earlier backend started and left behind (it crashed) would be. */
async function isPython(plugin, pid) {
  const tasklist = system32(plugin.deps.systemRoot, "tasklist.exe");
  const args = ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"];
  const answer = await plugin.deps.run(tasklist, args, { timeoutMs: TASKKILL_TIMEOUT_MS }).catch(() => null);
  return /^"python\.exe","/i.test(answer?.stdout?.trim() ?? "");
}

/**
 * Ends the server Genex started, with its process tree: this backend's, or the one state.json
 * names when an earlier backend ended without stopping it and that process is still a Python.
 */
async function stopServer(plugin, root) {
  plugin.cancelIdle?.();
  plugin.cancelIdle = null;
  const server = plugin.server;
  const recorded = Number((await readState(root)).server?.pid);
  let pid = null;
  if (server?.alive && server.pid) pid = server.pid;
  else if (Number.isInteger(recorded) && recorded > 0 && (await isPython(plugin, recorded))) pid = recorded;
  if (pid === null) return false;
  if (server) server.stopped = true;
  const [file, args] = taskkill(plugin.deps.systemRoot, pid);
  await plugin.deps.run(file, args, { timeoutMs: TASKKILL_TIMEOUT_MS }).catch(() => null);
  if (server) server.alive = false;
  await writeState(root, { server: null });
  return true;
}

/** Waits for a starting server; true once ACE-Step answers, false when the wait is over. */
async function serverReady(plugin, root, signal, waitMs) {
  const started = plugin.deps.now();
  for (;;) {
    const answer = await health(plugin, signal);
    if (answer.aceStep && plugin.server) plugin.server.answered = true;
    if (answer.aceStep) return true;
    if (answer.up) throw failure(AceStepRefusal.NotAceStep, MESSAGE.notAceStep);
    if (plugin.server && !plugin.server.alive)
      throw failure(AceStepRefusal.ServerFailed, MESSAGE.failed(await tailOf(path.join(root, STORE.log), 1500)));
    if (plugin.deps.now() - started >= waitMs) return false;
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

/** One request to ACE-Step's API; its `{data, code, error}` wrapper unwrapped. */
async function api(plugin, route, body, signal) {
  const response = await plugin.deps.fetch(`${SERVER}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: within(REQUEST_TIMEOUT_MS, signal),
  });
  const text = await response.text();
  if (!response.ok)
    throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(response.status, text.slice(0, ERROR_TEXT_CHARS)));
  const answer = JSON.parse(text);
  if (answer.code !== undefined && answer.code !== 200)
    throw failure(
      AceStepRefusal.ServerError,
      MESSAGE.serverAnswered(answer.code, String(answer.error).slice(0, ERROR_TEXT_CHARS)),
    );
  return answer.data;
}

/** The task's first result once ACE-Step has finished it. */
async function finishedTask(plugin, taskId, signal) {
  const started = plugin.deps.now();
  for (;;) {
    const data = await api(plugin, "/query_result", { task_id_list: [taskId] }, signal);
    const entry = Array.isArray(data) ? data.find((item) => item?.task_id === taskId) : undefined;
    const results = parseResults(entry?.result);
    if (entry?.status === 1) return results.find((result) => result?.file) ?? results[0] ?? {};
    if (entry?.status === 2) {
      const why = results[0]?.error ?? entry.progress_text ?? "no reason given";
      throw failure(AceStepRefusal.GenerationFailed, MESSAGE.generationFailed(String(why).slice(0, ERROR_TEXT_CHARS)));
    }
    if (plugin.deps.now() - started >= GENERATION_TIMEOUT_MS)
      throw failure(AceStepRefusal.GenerationTimeout, MESSAGE.generationTimeout);
    await plugin.deps.wait(POLL_INTERVAL_MS, signal);
  }
}

function parseResults(result) {
  if (Array.isArray(result)) return result;
  try {
    const parsed = JSON.parse(String(result ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function fetchAudio(plugin, route, signal) {
  const response = await plugin.deps.fetch(`${SERVER}${route}`, {
    redirect: "error",
    signal: within(REQUEST_TIMEOUT_MS, signal),
  });
  if (!response.ok) throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(response.status, "no audio"));
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw failure(AceStepRefusal.ServerError, MESSAGE.noAudio);
  if (bytes.length > MAX_AUDIO_BYTES) throw failure(AceStepRefusal.ServerError, MESSAGE.tooLarge);
  return bytes;
}

/** Stages the track beside provenance.json, delivers both into the game, and cleans up. */
async function deliver(ctx, root, name, audio, record) {
  const jobId = randomUUID();
  const staging = path.join(root, STORE.staging, jobId);
  await mkdir(staging, { recursive: true });
  try {
    await writeFile(path.join(staging, name), audio);
    const sha256 = createHash("sha256").update(audio).digest("hex");
    const provenance = { ...record, file: name, sha256, madeAt: new Date().toISOString(), license: LICENSE };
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
  return { root, gpu };
}

/** The agent's `make-music`: one MP3 made locally, delivered with provenance. */
export async function makeMusic(plugin, args, ctx) {
  const request = musicRequest(args);
  const { root, gpu } = await readyToMake(plugin, ctx);
  // No idle stop while this track is on its way; the next one is armed once it is done.
  plugin.cancelIdle?.();
  plugin.cancelIdle = null;
  plugin.making++;
  try {
    return await makeTrack(plugin, ctx, root, gpu, request);
  } finally {
    plugin.making--;
    if (plugin.server?.alive && plugin.server.answered) stopWhenIdle(plugin, root);
  }
}

async function makeTrack(plugin, ctx, root, gpu, request) {
  await startServer(plugin, root);
  if (!(await serverReady(plugin, root, ctx.signal, SERVER_READY_WAIT_MS)))
    throw failure(AceStepRefusal.ServerStarting, MESSAGE.starting);
  const thinking = gpu.vramMb >= THINKING_MIN_VRAM_MB;
  const lyrics = request.lyrics || INSTRUMENTAL;
  const body = {
    prompt: request.prompt,
    lyrics,
    audio_duration: request.seconds,
    audio_format: "mp3",
    batch_size: 1,
    thinking,
    use_random_seed: true,
  };
  const task = await api(plugin, "/release_task", body, ctx.signal);
  const taskId = String(task?.task_id ?? "");
  if (!TASK_ID.test(taskId)) throw failure(AceStepRefusal.ServerError, MESSAGE.serverAnswered(200, "no task id"));
  const result = await finishedTask(plugin, taskId, ctx.signal);
  const audio = await fetchAudio(plugin, audioRoute(result.file), ctx.signal);
  const record = {
    source: "ACE-Step 1.5, run locally on this computer",
    model: result.dit_model || DEFAULT_MODEL,
    languageModel: thinking ? result.lm_model || null : null,
    prompt: request.prompt,
    lyrics: request.lyrics || null,
    instrumental: !request.lyrics,
    seconds: request.seconds,
    seed: result.seed_value ?? null,
    gpu: gpu.name,
  };
  const delivered = await deliver(ctx, root, request.name, audio, record);
  return { ...delivered, seconds: request.seconds, model: record.model, instrumental: record.instrumental };
}

// ---------------------------------------------------------------- status

function installationOf(plugin, state) {
  const job = plugin.job;
  if (job) {
    const { phase, completed, total, active, error } = job;
    return { phase, completed, total, active, error };
  }
  const phase = state.install?.phase;
  const underWay = [InstallPhase.Downloading, InstallPhase.Verifying, InstallPhase.Extracting].includes(phase);
  if (underWay) return { phase: InstallPhase.Interrupted, completed: 0, total: PACKAGE.bytes, active: false };
  return phase ? { phase, completed: 0, total: PACKAGE.bytes, active: false, error: state.install.error } : null;
}

async function serverOf(plugin, root, recorded) {
  const answer = await health(plugin);
  const server = plugin.server;
  // A server Genex started answers: from here it stops by itself when it has been idle a while.
  if (answer.aceStep && server?.alive) server.answered = true;
  if (answer.aceStep && server?.alive && !plugin.cancelIdle) stopWhenIdle(plugin, root);
  let state = ServerState.Stopped;
  if (answer.aceStep) state = ServerState.Ready;
  else if (server?.alive) state = ServerState.Starting;
  else if (server && !server.stopped && server.exitCode !== 0) state = ServerState.Failed;
  // One an earlier backend left running (it ended without stopping it) is Genex's to stop as well.
  const ours = Boolean(server?.alive) || (answer.aceStep && Boolean(recorded?.pid));
  const log = state === ServerState.Ready ? "" : await tailOf(path.join(root, STORE.log));
  return { state, ours, foreign: answer.up && !answer.aceStep, address: `${SERVER_HOST}:${SERVER_PORT}`, log };
}

/** Everything the panel shows: the GPU, the install and the server. */
export async function status(plugin, ctx, fresh = false) {
  const root = await rootOf(plugin, ctx);
  const [gpu, state, layout] = await Promise.all([probeGpu(plugin, fresh), readState(root), installedLayout(root)]);
  const installed = layout
    ? { path: layout.home, bytes: state.installed?.bytes ?? null, sha256: state.installed?.sha256 ?? null }
    : null;
  const free = await plugin.deps.freeBytes(root).catch(() => null);
  return {
    gpu,
    installed,
    installation: installationOf(plugin, state),
    server: await serverOf(plugin, root, state.server),
    disk: { free, needed: diskNeeded(0) },
    download: { bytes: PACKAGE.bytes, weightsBytes: WEIGHTS_BYTES },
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

// ---------------------------------------------------------------- the backend

let shared = null;

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => {
  shared ??= createAceStep(systemDeps());
  const plugin = shared;
  return {
    async tool(name, args, ctx) {
      if (name === "make-music") return makeMusic(plugin, args, ctx);
      if (name === "status") return agentStatus(plugin, ctx);
      throw failure(AceStepRefusal.UnknownCall, MESSAGE.unknown("tool", name));
    },
    async action(name, args, ctx) {
      if (name === "status") return status(plugin, ctx, args?.fresh === true);
      if (name === "install") return install(plugin, ctx);
      if (name === "cancel-install") return cancelInstall(plugin, ctx);
      if (name === "remove") return remove(plugin, ctx);
      if (name === "start-server") {
        const root = await rootOf(plugin, ctx);
        await supportedGpu(plugin);
        await startServer(plugin, root);
        return status(plugin, ctx);
      }
      if (name === "stop-server") {
        await stopServer(plugin, await rootOf(plugin, ctx));
        return status(plugin, ctx);
      }
      throw failure(AceStepRefusal.UnknownCall, MESSAGE.unknown("action", name));
    },
  };
};
