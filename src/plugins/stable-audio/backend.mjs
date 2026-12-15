// Sound effects (Stable Audio): short sounds for the game made on this computer by Stability AI's
// Stable Audio 3 Small SFX, in Stability's own CPU build (LiteRT), so no graphics card is needed and
// nothing competes with the game for its memory. The person installs it once on the plugin's page:
// the backend downloads sixteen pinned files (lib/pins.mjs) from their publishers, checks each one's
// size and sha256, unpacks Python and its packages with Windows' own tar.exe into a fresh folder and
// moves that into place. `make-sound` then runs one Python process per job, which makes a few raw
// seconds per variant and ends; lib/sound.mjs cuts each to its attack and tail, and the files are
// delivered into the game with provenance.json.
//
// Why the backend runs that Python itself instead of through the host's `native.run`: a managed job
// belongs to an open game and pins one archive, while this page tries sounds with no game open and
// the runtime is several wheels. Every program is started by its absolute path with an argument list,
// never through a shell, with a clean environment; the model's process never opens the network, runs
// below normal priority on a capped number of threads, and is ended with the backend.
//
// The weights are under the Stability AI Community License and, for their text encoder, Google's
// Gemma Terms of Use (licenses/); the runner modules in lib/stability are Stability AI's, MIT.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, statfs, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fetchPinned, sizeOf } from "./lib/download.mjs";
import { FileKind, ModelFile, PINNED_FILES, RUNNER_COMMIT, WEIGHTS_REVISION } from "./lib/pins.mjs";
import { generatedSeconds, SoundProblem, shapeLoop, shapeSound, splitChannels, wavBytes } from "./lib/sound.mjs";

/** What Python and its packages unpack to, and the copy of the weights the runtime keeps for speed (measured). */
const UNPACKED_BYTES = 100_000_000;
const WEIGHT_CACHE_BYTES = 600_000_000;
/** Room left on the drive after everything is in place. */
const DISK_MARGIN_BYTES = 1_000_000_000;
/** The model's peak while it makes a sound (1.8 GB measured), with room for the rest of the computer. */
const FREE_MEMORY_BYTES = 2_500_000_000;

const MAX_THREADS = 4;
const CHANNELS = 2;

const CHECK_TIMEOUT_MS = 2 * 60 * 1000;
const EXTRACT_TIMEOUT_MS = 10 * 60 * 1000;
const TASKKILL_TIMEOUT_MS = 15 * 1000;
/** `make-sound`'s own deadline: its `timeoutMs` (nine minutes) less time to deliver. */
const MAKE_BUDGET_MS = 540 * 1000 - 30 * 1000;
/** The page's try: under the 190 seconds a panel's call may take. */
const TRY_BUDGET_MS = 170 * 1000;
/** A folder Windows still scans or holds is moved or deleted again after this pause. */
const MOVE_RETRY = { times: 10, pauseMs: 500 };
const REMOVE_RETRY = { maxRetries: 5, retryDelay: 200 };

const SECONDS = { min: 0.3, max: 30 };
const MAX_VARIANTS = 6;
const MAX_PROMPT = 600;
/** The page's own limits: its sounds travel to it as text. */
const TRY = { seconds: 10, variants: 3 };
const SEED_LIMIT = 2 ** 32;
const OUTPUT_CHARS = 64 * 1024;
const FAILED_LOG_CHARS = 1500;

/** A sound's name in the game: one plain part, without an ending. */
const SOUND_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,57}$/;
/** Names Windows keeps for devices whatever their extension. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

/** Stability's own tag for sound effects, which its prompting guide advises. */
const PROMPT_TAG = "TrackType: SFX";

/** What the runtime needs from Microsoft's Visual C++ Redistributable beyond what Python brings. */
const MICROSOFT_DLLS = ["msvcp140.dll", "vcruntime140_threads.dll"];
/** Microsoft's own permanent address of that installer. */
export const MICROSOFT_INSTALLER = "https://aka.ms/vs/17/release/vc_redist.x64.exe";

/** The terms the install's confirmation names and the person accepts by installing. */
const LICENSES = [
  { name: "Stability AI Community License", url: "https://stability.ai/community-license-agreement" },
  { name: "Gemma Terms of Use", url: "https://gemma.ai/resources/terms/" },
];
const LICENSE_NOTE =
  "Made with Stable Audio 3 Small SFX under the Stability AI Community License (free under USD 1 million a year; commercial use needs a free registration at https://stability.ai/community-license). The sound belongs to whoever made it. Powered by Stability AI.";

/** Folders and files in the plugin's storage. */
const STORE = {
  app: "app",
  unpacking: "app.unpacking",
  download: "download",
  pycache: "pycache",
  staging: "staging",
  state: "state.json",
};
const WEIGHT_CACHE_ENDING = ".xnnwc";

/** Why a call is refused: a code Studio counts beside words the agent reads. */
export const SoundRefusal = {
  Unsupported: "unsupported",
  MissingRuntime: "missing-runtime",
  NotInstalled: "not-installed",
  Installing: "installing",
  LowDisk: "low-disk",
  LowMemory: "low-memory",
  OutOfMemory: "out-of-memory",
  BadArgs: "bad-args",
  BadName: "bad-name",
  DownloadFailed: "download-failed",
  PackageChanged: "package-changed",
  BadPackage: "bad-package",
  UnpackFailed: "unpack-failed",
  RunnerFailed: "runner-failed",
  TimedOut: "timed-out",
  NoSound: "no-sound",
  UnknownCall: "unknown-call",
};

/** Whether this computer can run it at all. */
export const Support = {
  Ready: "ready",
  OtherSystem: "other-system",
  MissingRuntime: "missing-runtime",
};

/** Where an install stands. */
export const InstallPhase = {
  Downloading: "downloading",
  Unpacking: "unpacking",
  Checking: "checking",
  Ready: "ready",
  Failed: "failed",
  Cancelled: "cancelled",
  Interrupted: "interrupted",
};
const UNDER_WAY = [InstallPhase.Downloading, InstallPhase.Unpacking, InstallPhase.Checking];

/** The sound files a call may ask for. */
const Format = { Wav: "wav", Ogg: "ogg", Both: "both" };

const RunnerMode = { Check: "check", Generate: "generate", Encode: "encode" };

const MESSAGE = {
  otherSystem:
    "Stable Audio's build in this plugin is for 64-bit Windows on an Intel or AMD processor, so local sound effects aren't supported on this computer.",
  missingRuntime: `Microsoft's Visual C++ Redistributable (x64) is missing on this computer, and the model needs it. Ask the person to install it from Microsoft, ${MICROSOFT_INSTALLER}, then try again.`,
  notInstalled:
    "Stable Audio isn't installed. Ask the person to install it on the Sound effects (Stable Audio) plugin's page: a 1.25 GB download, and the licences it names to accept.",
  installing:
    "Stable Audio is still being installed; the plugin's page shows how far it is. Try again once it is ready.",
  lowDisk: (need, free) =>
    `Stable Audio needs about ${need} GB free on the drive with Genex's storage, and it has ${free} GB. Free some space, then install again.`,
  lowMemory: (need, free) =>
    `Making a sound needs about ${need} GB of free memory, and this computer has ${free} GB free. Ask the person to close a program, then try again.`,
  outOfMemory: "The computer ran out of memory while making the sound. Close some programs, then try again.",
  badPrompt: `prompt is required: one line that describes one sound, at most ${MAX_PROMPT} characters.`,
  badSeconds: (max) => `seconds must be a number from ${SECONDS.min} to ${max}.`,
  badVariants: (max) => `variants must be a whole number from 1 to ${max}.`,
  badSeed: `seed must be a whole number from 0 to ${SEED_LIMIT - 1}.`,
  badSwitch: (name) => `${name} must be true or false.`,
  badFormat: "format must be wav, ogg or both.",
  badName: "name must be one plain name without folders or an ending, such as revolver_shot.",
  unpackFailed: (file) => `Windows' tar.exe could not unpack ${file}. Install again.`,
  runnerFailed: (detail) => `The model's program failed. The end of its output:\n${detail}`,
  timedOut: "The sound wasn't finished in time. Ask for fewer variants or a shorter sound.",
  noSound:
    "No variant was usable: each came out silent, damaged or, for a loop, too uneven. Describe the sound more concretely, or use another seed.",
  ready: "Ready: call stable-audio__make-sound.",
  unknown: (what, name) => `No ${what} named ${name}.`,
};

/** A refusal the agent or the panel reads, with a code Studio counts. */
function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

const gigabytes = (bytes) => Math.round(bytes / 1e8) / 10;
const isoAt = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------- a request, checked whole

function promptOf(value) {
  const prompt = typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
  if (!prompt || prompt.length > MAX_PROMPT) throw failure(SoundRefusal.BadArgs, MESSAGE.badPrompt);
  return prompt;
}

function secondsOf(value, max) {
  const inRange = typeof value === "number" && value >= SECONDS.min && value <= max;
  if (!inRange) throw failure(SoundRefusal.BadArgs, MESSAGE.badSeconds(max));
  return value;
}

function variantsOf(value, max) {
  if (value === undefined) return 1;
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw failure(SoundRefusal.BadArgs, MESSAGE.badVariants(max));
  return value;
}

function switchOf(given, name) {
  const value = given[name];
  if (value !== undefined && typeof value !== "boolean") throw failure(SoundRefusal.BadArgs, MESSAGE.badSwitch(name));
  return value === true;
}

/** One seed per variant: the given one and those after it, or a run of fresh ones. */
function seedsOf(value, variants) {
  const given = value !== undefined;
  if (given && !(Number.isInteger(value) && value >= 0 && value < SEED_LIMIT))
    throw failure(SoundRefusal.BadArgs, MESSAGE.badSeed);
  const first = given ? value : randomInt(SEED_LIMIT);
  return Array.from({ length: variants }, (_, i) => (first + i) % SEED_LIMIT);
}

function nameOf(value) {
  if (typeof value !== "string" || !SOUND_NAME.test(value) || DEVICE_NAME.test(value))
    throw failure(SoundRefusal.BadName, MESSAGE.badName);
  return value;
}

function formatOf(value) {
  if (value === undefined) return Format.Wav;
  if (!Object.values(Format).includes(value)) throw failure(SoundRefusal.BadArgs, MESSAGE.badFormat);
  return value;
}

/** What a sound is, whoever asks: the page's try and the agent's tool share it. */
function soundOf(args, limits) {
  const given = args && typeof args === "object" ? args : {};
  const prompt = promptOf(given.prompt);
  const seconds = secondsOf(given.seconds, limits.seconds);
  const variants = variantsOf(given.variants, limits.variants);
  const seeds = seedsOf(given.seed, variants);
  return { prompt, seconds, seeds, loop: switchOf(given, "loop"), mono: switchOf(given, "mono") };
}

/** One `make-sound` request, checked whole before anything runs. */
export function soundRequest(args) {
  const sound = soundOf(args, { seconds: SECONDS.max, variants: MAX_VARIANTS });
  return { ...sound, name: nameOf(args.name), format: formatOf(args.format) };
}

// ---------------------------------------------------------------- the plugin's storage

async function readState(root) {
  const text = await readFile(path.join(root, STORE.state), "utf8").catch(() => "{}");
  try {
    const state = JSON.parse(text);
    return state && typeof state === "object" ? state : {};
  } catch {
    return {};
  }
}

async function writeState(root, change) {
  const file = path.join(root, STORE.state);
  await writeFile(`${file}.tmp`, `${JSON.stringify({ ...(await readState(root)), ...change }, null, 2)}\n`);
  await rename(`${file}.tmp`, file);
}

const isFile = (file) =>
  lstat(file).then(
    (info) => info.isFile(),
    () => false,
  );

/** The programs and models of an unpacked install in `app`. */
function layoutOf(app) {
  const models = path.join(app, "models");
  return {
    app,
    python: path.join(app, "python", "python.exe"),
    models: {
      dit: path.join(models, ModelFile.Dit),
      textEncoder: path.join(models, ModelFile.TextEncoder),
      decoder: path.join(models, ModelFile.Decoder),
      tokenizer: path.join(models, ModelFile.Tokenizer),
    },
  };
}

const modelsOf = ({ deps }) => deps.files.filter((pinned) => pinned.kind === FileKind.Model);

/** What a whole install downloads. */
const bytesOf = ({ deps }) => deps.files.reduce((total, pinned) => total + pinned.bytes, 0);

/** The install's layout when Python and every model of the pinned size are there, else null. */
async function installedLayout(plugin, root) {
  const layout = layoutOf(path.join(root, STORE.app));
  if (!(await isFile(layout.python))) return null;
  for (const pinned of modelsOf(plugin))
    if ((await sizeOf(path.join(layout.app, "models", pinned.file))) !== pinned.bytes) return null;
  return layout;
}

async function folderBytes(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) if (entry.isFile()) total += await sizeOf(path.join(entry.parentPath, entry.name));
  return total;
}

const downloadOf = (root, pinned) => path.join(root, STORE.download, pinned.file);

async function downloadedBytes({ deps }, root) {
  const sizes = await Promise.all(deps.files.map((pinned) => sizeOf(downloadOf(root, pinned))));
  return sizes.reduce((total, size) => total + size, 0);
}

// ---------------------------------------------------------------- the computer, injectable

/** The programs this backend started that still run: ended when the backend stops. */
const livePids = new Set();
let exitHooked = false;

/** A Windows program or library in System32, by its absolute path whatever system runs this code. */
const system32 = (systemRoot, file) => path.win32.join(systemRoot, "System32", file);

/**
 * Ends every program this backend started, with its tree, at once: when Genex closes the backend's
 * channel (how Windows asks a backend to stop), on SIGTERM, and at the process's exit as a last resort.
 */
function hookExit(systemRoot) {
  if (exitHooked) return;
  exitHooked = true;
  const endAll = () => {
    for (const pid of livePids) {
      try {
        const args = ["/PID", String(pid), "/T", "/F"];
        const options = { windowsHide: true, stdio: "ignore", timeout: TASKKILL_TIMEOUT_MS };
        execFileSync(system32(systemRoot, "taskkill.exe"), args, options);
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

/**
 * Runs a program below normal priority to its end and answers its exit code and the end of its
 * output. It is ended at `timeoutMs` (`timedOut`) or with `signal`, and the answer waits until it is
 * gone, so its files can be deleted.
 */
function runProgram(systemRoot, file, args, { timeoutMs, signal, env, cwd }) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    hookExit(systemRoot);
    const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) {
      livePids.add(child.pid);
      lowerPriority(child.pid);
    }
    let output = "";
    let timedOut = false;
    const keep = (chunk) => {
      output = (output + chunk).slice(-OUTPUT_CHARS);
    };
    child.stdout.setEncoding("utf8").on("data", keep);
    child.stderr.setEncoding("utf8").on("data", keep);
    const end = () => child.kill();
    const timer = setTimeout(() => {
      timedOut = true;
      end();
    }, timeoutMs);
    signal?.addEventListener("abort", end, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", end);
      livePids.delete(child.pid);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code, output, timedOut });
    });
  });
}

/** The person's own programs come first; a system that refuses changes only the speed. */
function lowerPriority(pid) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // It ended already, or the system doesn't allow it.
  }
}

/** The real computer: programs by absolute path with argument lists, no shell. */
export function systemDeps() {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  return {
    files: PINNED_FILES,
    platform: process.platform,
    arch: process.arch,
    systemRoot,
    cores: os.availableParallelism(),
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    wait: (ms) => sleep(ms),
    now: () => Date.now(),
    hasFile: isFile,
    freeMemory: () => os.freemem(),
    freeBytes: async (dir) => {
      const info = await statfs(dir);
      return info.bavail * info.bsize;
    },
    run: (file, args, options) => runProgram(systemRoot, file, args, options),
    later: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
  };
}

// ---------------------------------------------------------------- the plugin

/**
 * An install while it runs: its phase, the bytes so far of all, whether it still runs, how to stop it
 * and the promise of its end.
 * @typedef {{ phase: string, completed: number, total: number, active: boolean, controller: AbortController, error?: string, errorCode?: string, done?: Promise<unknown> }} InstallJob
 */

/** One backend's Stable Audio: its install and the one sound it makes at a time. */
export function createStableAudio(deps) {
  return {
    deps,
    /** @type {InstallJob | null} */
    job: null,
    installCall: null,
    /** The end of the last sound asked for; the next one waits for it. */
    line: Promise.resolve(),
    making: 0,
    /** Ends the sounds under way when the model is removed. */
    stop: new AbortController(),
  };
}

async function rootOf(ctx) {
  const root = await ctx.host("storage.root");
  await mkdir(root, { recursive: true });
  return root;
}

const installing = (plugin) => plugin.job?.active === true;

/** Whether this computer can run the model: 64-bit Windows with Microsoft's runtime. */
async function supportOf({ deps }) {
  if (deps.platform !== "win32" || deps.arch !== "x64") return Support.OtherSystem;
  for (const dll of MICROSOFT_DLLS)
    if (!(await deps.hasFile(system32(deps.systemRoot, dll)))) return Support.MissingRuntime;
  return Support.Ready;
}

async function supported(plugin) {
  const support = await supportOf(plugin);
  if (support === Support.OtherSystem) throw failure(SoundRefusal.Unsupported, MESSAGE.otherSystem);
  if (support === Support.MissingRuntime) throw failure(SoundRefusal.MissingRuntime, MESSAGE.missingRuntime);
}

/** The Windows settings a program may see, matched without case as Windows does; nothing of Genex's or the person's. */
const PASSED_ENV = new Set(
  ["NUMBER_OF_PROCESSORS", "OS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER", "PROCESSOR_LEVEL"]
    .concat(["PROCESSOR_REVISION", "SystemDrive", "SystemRoot", "TEMP", "TMP", "windir"])
    .map((name) => name.toLowerCase()),
);

function programEnv({ env, systemRoot }) {
  const kept = Object.entries(env).filter(([name]) => PASSED_ENV.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), Path: path.win32.join(systemRoot, "System32") };
}

/** How many threads the model may use: at most four, and never more than half the computer's. */
export const threadsFor = (cores) => Math.max(1, Math.min(MAX_THREADS, Math.floor(cores / 2)));

// ---------------------------------------------------------------- one Python process

const RUNNER = path.join(import.meta.dirname, "lib", "runner.py");

async function runnerAnswer(folder) {
  const text = await readFile(path.join(folder, "result.json"), "utf8").catch(() => null);
  return text === null ? null : JSON.parse(text);
}

/** What a runner that didn't succeed means: its own code when it answered one, else its output. */
function runnerProblem(answer, ran) {
  if (ran.timedOut) return failure(SoundRefusal.TimedOut, MESSAGE.timedOut);
  if (answer?.code === SoundRefusal.OutOfMemory) return failure(SoundRefusal.OutOfMemory, MESSAGE.outOfMemory);
  const detail = answer?.detail || ran.output.slice(-FAILED_LOG_CHARS).trim() || `exit ${ran.code}`;
  return failure(SoundRefusal.RunnerFailed, MESSAGE.runnerFailed(detail));
}

/** Runs one job in `folder`, an empty folder of its own, to its end; throws what went wrong. */
async function runJob(plugin, { layout, folder, root, job, timeoutMs, signal }) {
  const { deps } = plugin;
  await mkdir(folder, { recursive: true });
  const jobFile = path.join(folder, "job.json");
  await writeFile(jobFile, JSON.stringify({ ...job, models: layout.models, threads: threadsFor(deps.cores) }));
  // Compiled modules go to the plugin's storage: the plugin's own folder is never written.
  const args = ["-X", `pycache_prefix=${path.join(root, STORE.pycache)}`, RUNNER, jobFile];
  const ran = await deps.run(layout.python, args, { timeoutMs, signal, env: programEnv(deps), cwd: folder });
  const answer = await runnerAnswer(folder);
  if (ran.code !== 0 || ran.timedOut || answer?.ok !== true) throw runnerProblem(answer, ran);
}

/** A run that ended early may leave the weights' speed-up copy half written: it is made anew next time. */
async function dropWeightCaches(layout) {
  const folder = path.join(layout.app, "models");
  for (const name of await readdir(folder).catch(() => []))
    if (name.endsWith(WEIGHT_CACHE_ENDING)) await rm(path.join(folder, name), { force: true, ...REMOVE_RETRY });
}

// ---------------------------------------------------------------- install

/** The free bytes an install needs when `have` bytes of it are already downloaded. */
const diskNeeded = (plugin, have) => bytesOf(plugin) - have + UNPACKED_BYTES + WEIGHT_CACHE_BYTES + DISK_MARGIN_BYTES;

/** Why an install can't start here, as a code and what the panel says it with; null when it can. */
async function installRefusal(plugin, root) {
  if ((await supportOf(plugin)) === Support.MissingRuntime)
    return { code: SoundRefusal.MissingRuntime, message: MESSAGE.missingRuntime, url: MICROSOFT_INSTALLER };
  const needBytes = diskNeeded(plugin, await downloadedBytes(plugin, root));
  const freeBytes = await plugin.deps.freeBytes(root);
  if (freeBytes >= needBytes) return null;
  const message = MESSAGE.lowDisk(gigabytes(needBytes), gigabytes(freeBytes));
  return { code: SoundRefusal.LowDisk, message, needBytes, freeBytes };
}

/**
 * The panel's Install, pressed after its confirmation named the licences: refused before anything is
 * downloaded when this computer can't run the model or has no room; otherwise it starts and answers
 * at once. Installs pressed together share one start.
 */
export function install(plugin, ctx) {
  plugin.installCall ??= beginInstall(plugin, ctx).finally(() => {
    plugin.installCall = null;
  });
  return plugin.installCall;
}

async function beginInstall(plugin, ctx) {
  const root = await rootOf(ctx);
  if ((await supportOf(plugin)) === Support.OtherSystem) throw failure(SoundRefusal.Unsupported, MESSAGE.otherSystem);
  if (installing(plugin) || (await installedLayout(plugin, root))) return status(plugin, ctx);
  const refusal = await installRefusal(plugin, root);
  if (refusal) return { started: false, refusal, ...(await status(plugin, ctx)) };
  const completed = await downloadedBytes(plugin, root);
  const controller = new AbortController();
  const job = { phase: InstallPhase.Downloading, completed, total: bytesOf(plugin), active: true, controller };
  plugin.job = job;
  const accepted = { at: isoAt(plugin.deps.now()), licenses: LICENSES };
  await writeState(root, { accepted, install: { phase: job.phase } });
  job.done = runInstall(plugin, root, job);
  return { started: true, ...(await status(plugin, ctx)) };
}

async function runInstall(plugin, root, job) {
  try {
    await downloadAll(plugin, root, job);
    await setPhase(root, job, InstallPhase.Unpacking);
    const unpacking = await unpack(plugin, root, job.controller.signal);
    await setPhase(root, job, InstallPhase.Checking);
    await checkRuntime(plugin, root, unpacking, job.controller.signal);
    await putInPlace(plugin, root, unpacking);
    const bytes = await folderBytes(path.join(root, STORE.app));
    await writeState(root, { installed: { at: isoAt(plugin.deps.now()), bytes, revision: WEIGHTS_REVISION } });
    job.active = false;
    await setPhase(root, job, InstallPhase.Ready);
  } catch (error) {
    await endInstall(root, job, error);
  }
}

async function endInstall(root, job, error) {
  const cancelled = job.controller.signal.aborted;
  job.error = cancelled ? undefined : String(error?.message ?? error);
  job.errorCode = cancelled || typeof error?.code !== "string" ? undefined : error.code;
  await rm(path.join(root, STORE.unpacking), { recursive: true, force: true, ...REMOVE_RETRY }).catch(() => {});
  job.active = false;
  await setPhase(root, job, cancelled ? InstallPhase.Cancelled : InstallPhase.Failed).catch(() => {});
}

async function setPhase(root, job, phase) {
  job.phase = phase;
  await writeState(root, { install: { phase, error: job.error, errorCode: job.errorCode } });
}

/** Every pinned file, one after another, each checked as soon as it is whole. */
async function downloadAll(plugin, root, job) {
  const sizes = new Map();
  for (const pinned of plugin.deps.files) sizes.set(pinned.file, await sizeOf(downloadOf(root, pinned)));
  for (const pinned of plugin.deps.files) {
    const onBytes = (bytes) => {
      sizes.set(pinned.file, bytes);
      job.completed = [...sizes.values()].reduce((total, size) => total + size, 0);
    };
    await fetchPinned(plugin.deps, pinned, downloadOf(root, pinned), { signal: job.controller.signal, onBytes });
  }
}

/** Python and its packages, unpacked into a fresh folder; the models wait in the download folder. */
async function unpack(plugin, root, signal) {
  const unpacking = path.join(root, STORE.unpacking);
  await rm(unpacking, { recursive: true, force: true, ...REMOVE_RETRY });
  const folders = { [FileKind.Python]: path.join(unpacking, "python"), [FileKind.Wheel]: path.join(unpacking, "site") };
  for (const folder of Object.values(folders)) await mkdir(folder, { recursive: true });
  const tar = system32(plugin.deps.systemRoot, "tar.exe");
  for (const pinned of plugin.deps.files) {
    const folder = folders[pinned.kind];
    if (!folder) continue;
    const args = ["-x", "-f", downloadOf(root, pinned), "-C", folder];
    const ran = await plugin.deps.run(tar, args, {
      timeoutMs: EXTRACT_TIMEOUT_MS,
      signal,
      env: programEnv(plugin.deps),
    });
    if (ran.code !== 0) throw failure(SoundRefusal.UnpackFailed, MESSAGE.unpackFailed(pinned.file));
  }
  await writePythonPath(folders[FileKind.Python]);
  return unpacking;
}

/** Tells the embedded Python where its packages are; its ._pth file is all it looks at. */
async function writePythonPath(folder) {
  const names = await readdir(folder);
  const pth = names.find((name) => name.endsWith("._pth"));
  if (!pth) throw failure(SoundRefusal.UnpackFailed, MESSAGE.unpackFailed("Python"));
  const library = pth.replace(/\._pth$/, ".zip");
  await writeFile(path.join(folder, pth), [library, ".", "..\\site", ""].join("\r\n"));
}

/** Imports everything a sound needs once, so a computer it can't run on is told at the install. */
async function checkRuntime(plugin, root, unpacking, signal) {
  const folder = path.join(root, STORE.staging, randomUUID());
  const job = { mode: RunnerMode.Check };
  try {
    await runJob(plugin, { layout: layoutOf(unpacking), folder, root, job, timeoutMs: CHECK_TIMEOUT_MS, signal });
  } finally {
    await rm(folder, { recursive: true, force: true, ...REMOVE_RETRY });
  }
}

/** The checked runtime and the models become the install, in one move at the end. */
async function putInPlace(plugin, root, unpacking) {
  const models = path.join(unpacking, "models");
  await mkdir(models, { recursive: true });
  for (const pinned of modelsOf(plugin)) await rename(downloadOf(root, pinned), path.join(models, pinned.file));
  const app = path.join(root, STORE.app);
  await rm(app, { recursive: true, force: true, ...REMOVE_RETRY });
  await moveFolder(plugin, unpacking, app);
  await rm(path.join(root, STORE.download), { recursive: true, force: true, ...REMOVE_RETRY });
}

/** Moves a folder Windows may still be scanning: a refusal is tried again for a few seconds. */
async function moveFolder(plugin, from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (attempt >= MOVE_RETRY.times) throw error;
      await plugin.deps.wait(MOVE_RETRY.pauseMs);
    }
  }
}

/** The panel's Cancel: the install stops; downloaded bytes stay for the next one. */
export async function cancelInstall(plugin, ctx) {
  plugin.job?.controller.abort();
  await plugin.job?.done;
  return status(plugin, ctx);
}

/** The panel's Remove: ends the install and any sound under way, then deletes everything but delivered sounds. */
export async function remove(plugin, ctx) {
  const root = await rootOf(ctx);
  plugin.job?.controller.abort();
  await plugin.job?.done;
  plugin.job = null;
  plugin.stop.abort();
  plugin.stop = new AbortController();
  await plugin.line;
  for (const name of Object.values(STORE))
    await rm(path.join(root, name), { recursive: true, force: true, ...REMOVE_RETRY });
  return status(plugin, ctx);
}

// ---------------------------------------------------------------- sounds

/** The memory a sound needs is free now, or a refusal that says how much is. */
function enoughMemory({ deps }) {
  const free = deps.freeMemory();
  if (free >= FREE_MEMORY_BYTES) return;
  const numbers = { needBytes: FREE_MEMORY_BYTES, freeBytes: free };
  const message = MESSAGE.lowMemory(gigabytes(FREE_MEMORY_BYTES), gigabytes(free));
  throw failure(SoundRefusal.LowMemory, message, numbers);
}

/** Refuses a call that can't make a sound here; answers the install otherwise. */
async function readyToMake(plugin, root) {
  await supported(plugin);
  if (installing(plugin)) throw failure(SoundRefusal.Installing, MESSAGE.installing);
  const layout = await installedLayout(plugin, root);
  if (!layout) throw failure(SoundRefusal.NotInstalled, MESSAGE.notInstalled);
  enoughMemory(plugin);
  return layout;
}

/** Runs `work` once every sound asked for before it has ended, so one model is in memory at a time. */
async function inLine(plugin, signal, work) {
  const before = plugin.line;
  const stop = plugin.stop.signal;
  const run = before.then(() => {
    const either = signal ? AbortSignal.any([signal, stop]) : stop;
    either.throwIfAborted();
    return work(either);
  });
  plugin.line = run.then(
    () => {},
    () => {},
  );
  plugin.making++;
  try {
    return await run;
  } finally {
    plugin.making--;
  }
}

const taggedPrompt = (prompt) => `${PROMPT_TAG}, ${prompt}`;

/** The model's raw recordings, one file per seed, made by one process that ends with them. */
async function rawSounds(plugin, { root, folder, sound, until, signal }) {
  const layout = await readyToMake(plugin, root);
  const outputs = sound.seeds.map((seed) => path.join(folder, `${seed}.f32`));
  const seconds = generatedSeconds(sound.seconds, sound.loop);
  const job = { mode: RunnerMode.Generate, prompt: taggedPrompt(sound.prompt), seconds, seeds: sound.seeds, outputs };
  const timeoutMs = until - plugin.deps.now();
  if (timeoutMs <= 0) throw failure(SoundRefusal.TimedOut, MESSAGE.timedOut);
  try {
    await runJob(plugin, { layout, folder, root, job, timeoutMs, signal });
  } catch (error) {
    await dropWeightCaches(layout);
    throw error;
  }
  return { layout, outputs };
}

/** One recording cut to its sound, or the code of why it can't be one. */
async function shapedSound(file, seed, sound) {
  const shape = sound.loop ? shapeLoop : shapeSound;
  try {
    return { seed, ...shape(splitChannels(await readFile(file), CHANNELS), sound) };
  } catch (error) {
    if (!Object.values(SoundProblem).includes(error?.code)) throw error;
    return { seed, code: error.code };
  }
}

/** The finished sounds of a request and the seeds that gave none, in seed order. */
async function makeSounds(plugin, job) {
  const { layout, outputs } = await rawSounds(plugin, job);
  const shaped = [];
  for (const [i, file] of outputs.entries()) shaped.push(await shapedSound(file, job.sound.seeds[i], job.sound));
  const made = shaped.filter((one) => one.channels);
  const skipped = shaped.filter((one) => !one.channels);
  if (made.length === 0) throw failure(SoundRefusal.NoSound, MESSAGE.noSound, { skipped });
  return { layout, made, skipped };
}

/** A folder of its own for `work`, deleted whatever happens. */
async function withStaging(root, work) {
  const jobId = randomUUID();
  const folder = path.join(root, STORE.staging, jobId);
  await mkdir(folder, { recursive: true });
  try {
    return await work(folder, jobId);
  } finally {
    await rm(folder, { recursive: true, force: true, ...REMOVE_RETRY });
  }
}

const thousandths = (seconds) => Math.round(seconds * 1000) / 1000;

/** The names a request's sounds get: the name alone for one, name_1 to name_n for several. */
const fileName = (name, index, count) => (count === 1 ? name : `${name}_${index + 1}`);

/** Writes the sounds as WAV and, when asked, as OGG into `output`; answers what each file is. */
async function writeSounds(plugin, { root, folder, output, request, layout, made, until, signal }) {
  const wavs = request.format === Format.Ogg ? path.join(folder, "wav") : output;
  await mkdir(wavs, { recursive: true });
  const names = made.map((_one, i) => fileName(request.name, i, made.length));
  for (const [i, one] of made.entries()) await writeFile(path.join(wavs, `${names[i]}.wav`), wavBytes(one.channels));
  if (request.format === Format.Wav) return names.map((name) => [`${name}.wav`]);
  const files = names.map((name) => ({ wav: path.join(wavs, `${name}.wav`), ogg: path.join(output, `${name}.ogg`) }));
  const job = { mode: RunnerMode.Encode, files };
  const timeoutMs = Math.max(1, until - plugin.deps.now());
  await runJob(plugin, { layout, folder: path.join(folder, "encode"), root, job, timeoutMs, signal });
  const endings = request.format === Format.Both ? [".wav", ".ogg"] : [".ogg"];
  return names.map((name) => endings.map((ending) => `${name}${ending}`));
}

async function fileRecord(output, file) {
  const bytes = await readFile(path.join(output, file));
  return { file, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/** provenance.json: how each delivered file was made, so a sound can be made again from its seed. */
async function writeProvenance(plugin, output, request, sounds) {
  const files = [];
  for (const sound of sounds)
    for (const file of sound.files)
      files.push({ ...(await fileRecord(output, file)), seed: sound.seed, seconds: sound.seconds });
  const provenance = {
    source: "Stable Audio 3 Small SFX, run locally on this computer",
    model: { repository: "stabilityai/stable-audio-3-optimized", revision: WEIGHTS_REVISION, runner: RUNNER_COMMIT },
    prompt: taggedPrompt(request.prompt),
    secondsAsked: request.seconds,
    secondsGenerated: generatedSeconds(request.seconds, request.loop),
    loop: request.loop,
    mono: request.mono,
    files,
    madeAt: isoAt(plugin.deps.now()),
    license: LICENSE_NOTE,
    licenses: LICENSES,
  };
  await writeFile(path.join(output, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
}

const skippedSeeds = (skipped) => skipped.map(({ seed, code }) => ({ seed, code }));

/** The agent's `make-sound`: finished sounds delivered into a folder of their own in the game. */
export async function makeSound(plugin, args, ctx) {
  const request = soundRequest(args);
  const until = plugin.deps.now() + MAKE_BUDGET_MS;
  const root = await rootOf(ctx);
  await readyToMake(plugin, root);
  return inLine(plugin, ctx.signal, (signal) =>
    withStaging(root, async (folder, jobId) => {
      const { layout, made, skipped } = await makeSounds(plugin, { root, folder, sound: request, until, signal });
      const output = path.join(folder, "deliver");
      await mkdir(output);
      const named = await writeSounds(plugin, { root, folder, output, request, layout, made, until, signal });
      const sounds = made.map((one, i) => ({ files: named[i], seed: one.seed, seconds: thousandths(one.seconds) }));
      await writeProvenance(plugin, output, request, sounds);
      const files = await ctx.host("assets.deliver", { output, jobId });
      return { files, sounds, skipped: skippedSeeds(skipped) };
    }),
  );
}

/**
 * The page's try: sounds answered to it as base64 WAV files, nothing kept and no game needed. A panel
 * gets no error's code, so what it can't do is answered as a `refusal` the page says in its language.
 */
export async function trySound(plugin, args, ctx) {
  try {
    return await triedSounds(plugin, args, ctx);
  } catch (error) {
    if (!Object.values(SoundRefusal).includes(error?.code)) throw error;
    const { code, message, needBytes, freeBytes } = error;
    return { refusal: { code, message, needBytes, freeBytes } };
  }
}

async function triedSounds(plugin, args, ctx) {
  const sound = soundOf(args, TRY);
  const until = plugin.deps.now() + TRY_BUDGET_MS;
  const root = await rootOf(ctx);
  await readyToMake(plugin, root);
  return inLine(plugin, ctx.signal, (signal) =>
    withStaging(root, async (folder) => {
      const { made, skipped } = await makeSounds(plugin, { root, folder, sound, until, signal });
      const sounds = made.map((one) => ({
        seed: one.seed,
        seconds: thousandths(one.seconds),
        wav: wavBytes(one.channels).toString("base64"),
      }));
      return { sounds, skipped: skippedSeeds(skipped) };
    }),
  );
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
  const stopped = UNDER_WAY.includes(phase) ? InstallPhase.Interrupted : phase;
  const { error, errorCode } = state.install;
  const completed = await downloadedBytes(plugin, root);
  return { phase: stopped, completed, total: bytesOf(plugin), active: false, error, errorCode };
}

/** Everything the panel shows, as codes and numbers. */
export async function status(plugin, ctx) {
  const root = await rootOf(ctx);
  const [support, state, layout] = await Promise.all([
    supportOf(plugin),
    readState(root),
    installedLayout(plugin, root),
  ]);
  const have = await downloadedBytes(plugin, root);
  return {
    support,
    installer: MICROSOFT_INSTALLER,
    installed: layout ? { path: layout.app, bytes: state.installed?.bytes ?? null } : null,
    installation: await installationOf(plugin, root, state),
    disk: { free: await plugin.deps.freeBytes(root).catch(() => null), needed: diskNeeded(plugin, have) },
    download: { bytes: bytesOf(plugin) },
    making: plugin.making > 0,
  };
}

/** What the agent's `status` tool says: no paths, which stay on the plugin's page. */
export async function agentStatus(plugin, ctx) {
  const full = await status(plugin, ctx);
  const installed = Boolean(full.installed);
  const active = Boolean(full.installation?.active);
  return {
    supported: full.support === Support.Ready,
    installed,
    installing: active,
    making: full.making,
    next: nextWords(full.support, installed, active),
  };
}

function nextWords(support, installed, active) {
  if (support === Support.OtherSystem) return MESSAGE.otherSystem;
  if (support === Support.MissingRuntime) return MESSAGE.missingRuntime;
  if (active) return MESSAGE.installing;
  return installed ? MESSAGE.ready : MESSAGE.notInstalled;
}

// ---------------------------------------------------------------- the backend

let shared = null;

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => {
  shared ??= createStableAudio(systemDeps());
  const plugin = shared;
  const tools = {
    "make-sound": (args, ctx) => makeSound(plugin, args, ctx),
    status: (_args, ctx) => agentStatus(plugin, ctx),
  };
  const actions = {
    status: (_args, ctx) => status(plugin, ctx),
    install: (_args, ctx) => install(plugin, ctx),
    "cancel-install": (_args, ctx) => cancelInstall(plugin, ctx),
    remove: (_args, ctx) => remove(plugin, ctx),
    "try-sound": (args, ctx) => trySound(plugin, args, ctx),
  };
  return {
    async tool(name, args, ctx) {
      if (!Object.hasOwn(tools, name)) throw failure(SoundRefusal.UnknownCall, MESSAGE.unknown("tool", name));
      return tools[name](args, ctx);
    },
    async action(name, args, ctx) {
      if (!Object.hasOwn(actions, name)) throw failure(SoundRefusal.UnknownCall, MESSAGE.unknown("action", name));
      return actions[name](args, ctx);
    },
  };
};
