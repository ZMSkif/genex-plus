// Tripo 3D: models for the game, two ways. With the person's API key (saved through the plugin's
// panel, the `connect` action) the backend calls Tripo's API v3 itself: it creates a task, polls it
// until it ends, downloads the finished GLB from Tripo's storage and delivers it. Without one the
// agent makes the model in the person's own signed-in Chrome on Tripo Studio
// (skills/tripo/SKILL.md), presses the site's Export and Download buttons, and `import-download`
// brings the file from the Downloads folder into the game. Either way the file arrives with
// provenance.json.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const API = "https://openapi.tripo3d.ai/v3";
/** Where a finished task's files are taken from; nothing else is downloaded, and never with the key. */
// Where Tripo's signed model links point: its storage host, and the CDN its API docs show.
const DOWNLOAD_HOSTS = new Set(["tripo-data.rg1.data.tripo3d.com", "cdn.tripo3d.ai"]);
/** Tripo's recommended H-series model for text to model. */
const TEXT_MODEL = "v3.1-20260211";
/** Tripo's rig models: the humanoid one also takes `others`; the creature one takes the rest. */
const RIG_MODEL_HUMANOID = "v3.0-20260909";
const RIG_MODEL_CREATURE = "v2.5-20260210";
const RIG_TYPES = new Set(["biped", "quadruped", "hexapod", "octopod", "avian", "serpentine", "aquatic", "others"]);
const HUMANOID_RIGS = new Set(["biped", "others"]);
/** Tripo's own limit on a prompt. */
const MAX_PROMPT = 1024;
/** The largest model file taken, from the API or the Downloads folder. */
const MAX_BYTES = 300 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const KEY_CHECK_TIMEOUT_MS = 30 * 1000;
/**
 * The waits of one generation. At worst a create (30 s), the poll deadline (270 s) with one more
 * wait and poll past it (35 s), and the download (120 s) make 455 s, under the tools' declared
 * `timeoutMs` (540 s): a slow task ends in a refusal naming it, never a killed call.
 */
const FIRST_POLL_MS = 5 * 1000;
const POLL_MS = 5 * 1000;
const POLL_DEADLINE_MS = 270 * 1000;
const DOWNLOAD_TIMEOUT_MS = 120 * 1000;
const DEFAULT_WAITS = {
  first: FIRST_POLL_MS,
  poll: POLL_MS,
  deadline: POLL_DEADLINE_MS,
  download: DOWNLOAD_TIMEOUT_MS,
};
/** A downloaded file is taken only while it is this fresh: an old one is not what the agent just made. */
const DOWNLOAD_FRESH_MS = 2 * 60 * 60 * 1000;
/** Tripo's answer code for an account without enough balance. */
const INSUFFICIENT_BALANCE = 2010;
/** Statuses after which a task never changes; any other one (queued, running, unknown) is waited on. */
const TaskStatus = {
  Success: "success",
  Failed: "failed",
  Cancelled: "cancelled",
  Banned: "banned",
  Expired: "expired",
};
const TERMINAL = new Set(Object.values(TaskStatus));
/** A file name the game gets from the API: one plain part. */
const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.glb$/;
const GAME_BASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** A name in the Downloads folder: no folders, a known model extension. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a downloaded file's name refuses every control character on purpose.
const DOWNLOAD_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.(glb|fbx|obj)$/i;
/** A Tripo task id: a UUID, so it is safe in a route and is never a URL or file token. */
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tripo documents no key format; this only keeps pasted junk out. */
const API_KEY = /^[A-Za-z0-9_.-]{16,300}$/;
/** A GLB begins with these four bytes. */
const GLB_MAGIC = "glTF";
/**
 * The Browser panel's check. Tripo Studio does not send a signed-out visitor away (it shows a Sign
 * in button on the page), and its sign-in is client-side, so no path is known to mean signed out:
 * `signedOut` is null and the account line says it could not tell, rather than guess. If Studio is
 * seen redirecting signed-out visitors to a path of its own host, put that path here.
 */
const SITE = { url: "https://studio.tripo3d.ai/workspace/generate", signedOut: null };
const API_TERMS =
  "Made through the Tripo API with paid API credits; use is governed by Tripo's Terms of Service for API output.";
const STUDIO_TERMS =
  "Made on Tripo Studio. Tripo's pricing page labels free-plan output non-commercial, and Tripo's Terms of Service (5.2.1) make free-plan outputs public; on a paid plan the person owns the output. Check the plan the account was on when this was made.";

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The saved key, or a refusal that says how to give one (or to use the browser instead). */
async function apiKey(ctx) {
  const key = await ctx.host("credentials.session");
  if (!key)
    throw failure(
      "no-key",
      "No Tripo API key is unlocked. Ask the person to save one on the Tripo 3D plugin's page, or make the model in their browser on Tripo Studio instead (see the tripo skill).",
    );
  return key;
}

/** A text argument, trimmed and bounded. */
function text(value, field, max) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw failure("bad-args", `${field} is required.`);
  if (s.length > max) throw failure("bad-args", `${field} is longer than ${max} characters.`);
  return s;
}

function gameName(value) {
  const name = String(value ?? "");
  if (!GAME_NAME.test(name))
    throw failure("bad-name", "name must be one plain file name ending in .glb, such as treasure_chest.glb.");
  return name;
}

function taskId(value) {
  const id = String(value ?? "");
  if (!TASK_ID.test(id)) throw failure("bad-task", "task must be a Tripo task id from an earlier Tripo answer.");
  return id;
}

/** The request's signal: the call's own, bounded by `ms`. */
function bounded(ctx, ms) {
  const timeout = AbortSignal.timeout(ms);
  return ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
}

/** One API request with the key; answers `data`, and an error answer becomes a refusal naming Tripo's code. */
async function call(ctx, method, route, body) {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${await apiKey(ctx)}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: bounded(ctx, REQUEST_TIMEOUT_MS),
  });
  const answer = await response.json().catch(() => null);
  const detail = `${answer?.code ?? "no code"}: ${String(answer?.message ?? "").slice(0, 300)}`;
  if (response.status === 401) throw failure("key-refused", `Tripo refused the API key (${detail}).`);
  if (answer?.code === INSUFFICIENT_BALANCE)
    throw failure("no-balance", "The Tripo API account has too little balance; the person can top it up.");
  if (!response.ok || answer?.code !== 0) throw failure("api-error", `Tripo answered ${response.status} (${detail}).`);
  return answer.data;
}

/** A new task's id, checked before it goes into a route. */
async function createTask(ctx, route, body) {
  const data = await call(ctx, "POST", route, body);
  const id = String(data?.task_id ?? "");
  if (!TASK_ID.test(id)) throw failure("api-error", "Tripo answered no task id.");
  return id;
}

/** The task once it ends with success; a refusal for any other end or past the deadline. */
async function finishedTask(ctx, id, waits) {
  const started = Date.now();
  await sleep(waits.first, undefined, { signal: ctx.signal });
  for (;;) {
    const task = await call(ctx, "GET", `/tasks/${id}`);
    const status = String(task?.status ?? "");
    if (status === TaskStatus.Success) return task;
    if (TERMINAL.has(status)) {
      const reason = task?.error_code === undefined ? "" : ` (${task.error_code}: ${task.error_message ?? ""})`;
      throw failure("task-failed", `The Tripo task ended ${status}${reason}. A failed task is not charged.`);
    }
    if (Date.now() - started >= waits.deadline)
      throw failure(
        "still-running",
        `The Tripo task is still ${status || "pending"}. Call tripo__fetch-task with this task id in a few minutes to bring it in; that spends nothing new.`,
      );
    await sleep(waits.poll, undefined, { signal: ctx.signal });
  }
}

/** The finished model's URL, checked: https, an allowed storage host, no credentials or port. */
function modelUrl(task) {
  if (task?.files_expired === true)
    throw failure("expired", "Tripo deleted this task's files (they are kept seven days).");
  let url;
  try {
    url = new URL(String(task?.output?.model_url ?? ""));
  } catch {
    throw failure("no-model", "The finished Tripo task has no model file.");
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  if (!plain || !DOWNLOAD_HOSTS.has(url.hostname))
    throw failure(
      "not-tripo-host",
      `The model is on ${url.hostname}, which is not Tripo's storage host this plugin takes files from.`,
    );
  return url;
}

/** Stream the model to `file` without the key, stopping past MAX_BYTES; returns its size. */
async function download(url, file, ctx, waits) {
  const response = await fetch(url, { redirect: "error", signal: bounded(ctx, waits.download) });
  if (!response.ok || !response.body) throw failure("download-failed", `Tripo's storage answered ${response.status}.`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES)
    throw failure("too-large", `The file is ${declared} bytes, over the ${MAX_BYTES}-byte limit.`);
  const handle = await open(file, "wx");
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw failure("too-large", `The file passed the ${MAX_BYTES}-byte limit.`);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return size;
}

/** A .glb must really be one: a page of HTML saved as .glb breaks the game's import later. */
async function checkGlb(file) {
  if (path.extname(file).toLowerCase() !== ".glb") return;
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    if (head.toString("latin1") !== GLB_MAGIC) throw failure("not-glb", "The file is not a GLB.");
  } finally {
    await handle.close();
  }
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Stage `write` into a fresh folder beside provenance.json, deliver it into the game, and clean up. */
async function deliver(ctx, name, record, write) {
  const jobId = randomUUID();
  const staging = path.join(await ctx.host("storage.root"), "staging", jobId);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    const file = path.join(staging, name);
    await write(file);
    await checkGlb(file);
    const { size: bytes } = await lstat(file);
    const sha256 = await sha256Of(file);
    const provenance = { ...record, file: name, bytes, sha256, madeAt: new Date().toISOString() };
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, sha256 };
  } finally {
    // Delivered or refused, nothing of this file stays in the plugin's storage.
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Wait for task `id`, download its model and deliver it. Credits are already frozen by now, so
 * every refusal names the task: the agent brings the model in later instead of paying again.
 */
async function collect(ctx, id, name, record, waits) {
  try {
    const task = await finishedTask(ctx, id, waits);
    const url = modelUrl(task);
    const full = {
      ...record,
      task: id,
      taskType: task.type ?? null,
      creditsConsumed: task.credits_consumed ?? null,
      downloadHost: url.hostname,
      terms: API_TERMS,
    };
    const delivered = await deliver(ctx, name, full, (file) => download(url, file, ctx, waits));
    return { task: id, ...delivered, creditsConsumed: full.creditsConsumed };
  } catch (error) {
    // An aborted fetch throws a DOMException whose `code` is a number; only our own string codes pass on.
    const code = typeof error?.code === "string" ? error.code : "failed";
    const named = failure(code, `${error?.message ?? error} Tripo task id: ${id}.`);
    throw Object.assign(named, { task: id, cause: error });
  }
}

/** The account's balance, read-only. */
export async function balance(ctx) {
  const data = await call(ctx, "GET", "/account/balance");
  return {
    balance: data?.balance,
    frozen: data?.frozen,
    currency: data?.currency,
    balanceAmount: data?.balance_amount,
    frozenAmount: data?.frozen_amount,
  };
}

/** One model from a text prompt through the API, delivered into the game. */
export async function textToModel(args, ctx, waits = DEFAULT_WAITS) {
  const prompt = text(args.prompt, "prompt", MAX_PROMPT);
  const name = gameName(args.name);
  // `pbr` defaults to true and forces a texture, so an untextured mesh turns both off.
  const texture = args.texture !== false;
  const body = { prompt, model: TEXT_MODEL, texture, pbr: texture };
  const id = await createTask(ctx, "/generation/text-to-model", body);
  const record = { source: "Tripo API v3, text to model", prompt, model: TEXT_MODEL, texture };
  return collect(ctx, id, name, record, waits);
}

/** A skeleton on an earlier task's model through the API, delivered into the game. */
export async function rig(args, ctx, waits = DEFAULT_WAITS) {
  const from = taskId(args.task);
  const name = gameName(args.name);
  const rigType = args.rigType === undefined ? "biped" : String(args.rigType);
  if (!RIG_TYPES.has(rigType)) throw failure("bad-args", `rigType must be one of ${[...RIG_TYPES].join(", ")}.`);
  const model = HUMANOID_RIGS.has(rigType) ? RIG_MODEL_HUMANOID : RIG_MODEL_CREATURE;
  const body = { input: from, model, rig_type: rigType, out_format: "glb" };
  const id = await createTask(ctx, "/animations/rig", body);
  const record = { source: "Tripo API v3, auto rig", from, model, rigType };
  return collect(ctx, id, name, record, waits);
}

/** An earlier task's finished model, delivered into the game; spends nothing new. */
export async function fetchTask(args, ctx, waits = DEFAULT_WAITS) {
  const id = taskId(args.task);
  const name = gameName(args.name);
  await apiKey(ctx);
  const prompt = typeof args.prompt === "string" ? args.prompt.slice(0, MAX_PROMPT) : null;
  return collect(ctx, id, name, { source: "Tripo API v3, an earlier task", prompt }, waits);
}

/** The person's own Downloads folder, where Chrome saves what the site's Download button gives. */
async function downloadsFolder(home = userInfo().homedir) {
  return realpath(path.join(home, "Downloads"));
}

/** Newest first: the fresh model files in Downloads, so the agent can name the one it just saved. */
export async function recentDownloads(home) {
  const folder = await downloadsFolder(home);
  const now = Date.now();
  const found = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !DOWNLOAD_NAME.test(entry.name)) continue;
    const stats = await lstat(path.join(folder, entry.name));
    if (now - stats.mtimeMs <= DOWNLOAD_FRESH_MS)
      found.push({ file: entry.name, bytes: stats.size, at: stats.mtimeMs });
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, 20)
    .map(({ file, bytes, at }) => ({ file, bytes, savedAt: new Date(at).toISOString() }));
}

/** One fresh model file from Downloads, checked: a plain name, a real file there (no link), small enough. */
async function downloadedFile(name, home) {
  if (!DOWNLOAD_NAME.test(name))
    throw failure("bad-file", "file must be the plain name of a .glb, .fbx or .obj in Downloads.");
  const folder = await downloadsFolder(home);
  const file = path.join(folder, name);
  const stats = await lstat(file).catch(() => null);
  if (!stats?.isFile())
    throw failure("not-found", `${name} is not a file in Downloads. Call tripo__downloads to see what is there.`);
  if (path.dirname(await realpath(file)) !== folder)
    throw failure("bad-file", "That file is not in the Downloads folder itself.");
  if (Date.now() - stats.mtimeMs > DOWNLOAD_FRESH_MS)
    throw failure("stale", "That file was not saved in the last two hours.");
  if (stats.size > MAX_BYTES) throw failure("too-large", `The file is over ${MAX_BYTES} bytes.`);
  return file;
}

/** One fresh model file from Downloads, delivered into the game. */
export async function importDownload(args, ctx, home) {
  const from = await downloadedFile(String(args.file ?? ""), home);
  const ext = path.extname(from).toLowerCase();
  const base = String(args.name ?? "");
  if (!GAME_BASE.test(base))
    throw failure("bad-name", "name must be a plain file name without an extension, such as treasure_chest.");
  const prompt = typeof args.prompt === "string" ? args.prompt.slice(0, MAX_PROMPT) : null;
  const record = {
    source: "Tripo Studio web app (studio.tripo3d.ai), saved with its Export and Download buttons",
    prompt,
    downloaded: path.basename(from),
    terms: STUDIO_TERMS,
  };
  return deliver(ctx, `${base}${ext}`, record, (file) => copyFile(from, file));
}

/** Whether a session key is unlocked now, as the panel shows it. */
async function keyState(ctx) {
  return { connected: Boolean(await ctx.host("credentials.session")) };
}

/** Whether Tripo takes `key`: its balance answers 200 for a key it knows and 401 for one it does not. */
async function keyAccepted(key) {
  const response = await fetch(`${API}/account/balance`, {
    headers: { authorization: `Bearer ${key}` },
    redirect: "error",
    signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
  });
  if (response.ok) return true;
  if (response.status === 401) return false;
  throw failure("api-error", `Tripo answered ${response.status} while checking the key.`);
}

/** The panel's Save: the key is checked with Tripo before it is kept. */
export async function connect(args, ctx) {
  const key = String(args.key ?? "").trim();
  if (!API_KEY.test(key)) throw failure("bad-key", "That does not look like a Tripo API key.");
  if (!(await keyAccepted(key))) throw failure("key-refused", "Tripo refused this key.");
  await ctx.host("credentials.write", { token: key });
  return keyState(ctx);
}

/** The native dialog in front of Save: the key masked, never printed whole. */
export function review(name, args) {
  if (name !== "connect") return {};
  const key = String(args.key ?? "").trim();
  const shown = key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : "…";
  return {
    message:
      "Save this Tripo API key in Genex's protected storage on this computer? Agents can then spend your Tripo API credits, each call after you allow it.",
    detail: `Key: ${shown}`,
  };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "balance") return balance(ctx);
    if (name === "text-to-model") return textToModel(args, ctx);
    if (name === "rig") return rig(args, ctx);
    if (name === "fetch-task") return fetchTask(args, ctx);
    if (name === "downloads") return recentDownloads();
    if (name === "import-download") return importDownload(args, ctx);
    throw failure("unknown-tool", `No tool named ${name}.`);
  },
  async action(name, args, ctx) {
    if (name === "connect") return connect(args, ctx);
    if (name === "unlock") {
      await ctx.host("credentials.read");
      return keyState(ctx);
    }
    if (name === "disconnect") {
      await ctx.host("credentials.clear");
      return { connected: false };
    }
    if (name === "key-state") return keyState(ctx);
    if (name === "browser-state" || name === "check-browser") {
      // Built beside this backend from one source (scripts/build-plugins.mjs).
      const { browserAction } = await import("./browser-check.mjs");
      return browserAction(name, SITE, ctx);
    }
    throw failure("unknown-action", `No action named ${name}.`);
  },
  review: async (name, args) => review(name, args),
});
