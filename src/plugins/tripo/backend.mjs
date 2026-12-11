// Tripo 3D: models for the game, two ways. With the person's API key (saved through the plugin's
// panel, the `connect` action) the backend calls Tripo's API v3 itself: it creates a task, polls it
// until it ends, downloads the finished GLB from Tripo's storage and delivers it. Without one the
// agent makes the model in the person's own signed-in Chrome on Tripo Studio
// (skills/tripo/SKILL.md), presses the site's Export and Download buttons, and `import-download`
// brings the file from the Downloads folder into the game. Either way the file arrives with
// provenance.json.
//
// Every API fact below is from Tripo's documentation at developers.tripo3d.ai/en/docs (the global
// site; platform.tripo3d.ai redirects there): introduction, generation-text-to-model/standard,
// animations-rig, task-query, task-lifecycle, error-handling, rate-limits and account.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Tripo's global API base; the China site's openapi.tripo3d.com is another service. */
const API = "https://openapi.tripo3d.ai/v3";
/**
 * Where a finished task's files are taken from; nothing else is downloaded, and never with the key.
 * Tripo's storage host, and the CDN its API docs show in every task answer.
 */
const DOWNLOAD_HOSTS = new Set(["tripo-data.rg1.data.tripo3d.com", "cdn.tripo3d.ai"]);
/** Tripo's recommended H-series model for text to model (H3.5 is still a preview). */
const TEXT_MODEL = "v3.1-20260211";
/** Rig models: v3.0 for humanoids (it also takes `others`), v2.5 for the named creatures. */
const RIG_MODEL_HUMANOID = "v3.0-20260909";
const RIG_MODEL_CREATURE = "v2.5-20260210";
const RIG_TYPES = new Set(["biped", "quadruped", "hexapod", "octopod", "avian", "serpentine", "aquatic", "others"]);
const HUMANOID_RIGS = new Set(["biped", "others"]);
/** Bone naming conventions Tripo offers for a biped rig. */
const RIG_SPECS = new Set(["tripo", "mixamo", "actorcore", "unity", "unreal", "vrm"]);
/** Tripo's own limits on a prompt and a negative prompt. */
const MAX_PROMPT = 1024;
const MAX_NEGATIVE_PROMPT = 255;
/** Polycount bounds taken for v3.1: Tripo allows up to 1,500,000 in standard geometry. */
const MIN_FACE_LIMIT = 1000;
const MAX_FACE_LIMIT = 1_500_000;
/** The largest model file taken, from the API or the Downloads folder. */
const MAX_BYTES = 300 * 1024 * 1024;
/** The largest JSON answer read from the API: a task is a few hundred bytes. */
const MAX_ANSWER_BYTES = 1024 * 1024;
/**
 * The waits of one generation, all inside one deadline set when the call starts. The tools declare
 * `timeoutMs` 540 s; the budget leaves 40 s for staging, hashing and delivery, so a slow task ends
 * in a refusal naming it, never a killed call. Polling stops while `reserve` is left for the download.
 */
const CALL_BUDGET_MS = 500 * 1000;
const DOWNLOAD_RESERVE_MS = 150 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const FIRST_POLL_MS = 5 * 1000;
const POLL_MS = 5 * 1000;
/** A plain read (the balance, the check of a key being saved), retries included, ends within this. */
const READ_BUDGET_MS = 30 * 1000;
/** Retries of a read: exponential from the base, never longer than the cap or past the deadline. */
const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 1000;
const MAX_RETRY_WAIT_MS = 30 * 1000;
/** A retry is made only when at least this much of the deadline is left for the request itself. */
const MIN_REQUEST_MS = 5 * 1000;
/** A refused signed link is taken once more from a fresh task answer. */
const DOWNLOAD_ATTEMPTS = 2;
const MAX_REDIRECTS = 3;
const DEFAULT_TIMING = {
  first: FIRST_POLL_MS,
  poll: POLL_MS,
  budget: CALL_BUDGET_MS,
  reserve: DOWNLOAD_RESERVE_MS,
  request: REQUEST_TIMEOUT_MS,
  retryBase: RETRY_BASE_MS,
  maxRetryWait: MAX_RETRY_WAIT_MS,
  now: () => Date.now(),
  sleep: (ms, signal) => sleep(ms, undefined, { signal }),
};
/** A downloaded file is taken only while it is this fresh: an old one is not what the agent just made. */
const DOWNLOAD_FRESH_MS = 2 * 60 * 60 * 1000;
const MAX_LISTED_DOWNLOADS = 20;
/** The error codes the agent reads; Studio counts them. */
const Code = Object.freeze({
  BadArgs: "bad-args",
  BadName: "bad-name",
  BadTask: "bad-task",
  BadKey: "bad-key",
  BadFile: "bad-file",
  NoKey: "no-key",
  KeyRefused: "key-refused",
  NoBalance: "no-balance",
  RateLimited: "rate-limited",
  Unavailable: "tripo-unavailable",
  ContentRejected: "content-rejected",
  TaskNotFound: "task-not-found",
  SourceNotFinished: "source-not-finished",
  Expired: "expired",
  ApiError: "api-error",
  CreateUnknown: "create-unknown",
  TaskFailed: "task-failed",
  StillRunning: "still-running",
  NoModel: "no-model",
  NotTripoHost: "not-tripo-host",
  DownloadFailed: "download-failed",
  TooLarge: "too-large",
  NotGlb: "not-glb",
  NotFound: "not-found",
  Stale: "stale",
  UnknownTool: "unknown-tool",
  UnknownAction: "unknown-action",
  Failed: "failed",
});
const OUR_CODES = new Set(Object.values(Code));
/**
 * Refusals after which fetching the task again cannot help (it failed, its files are gone or are not
 * a model), or whose message already says to (still running); after any other, the task is paid for
 * and may still be brought in.
 */
const FINAL_CODES = new Set([
  Code.TaskFailed,
  Code.Expired,
  Code.StillRunning,
  Code.NoModel,
  Code.NotTripoHost,
  Code.NotGlb,
  Code.TooLarge,
]);
/** Tripo's answer codes (error-handling page) that mean something the agent can act on. */
const TRIPO_CODES = new Map([
  [2, Code.KeyRefused],
  [1002, Code.KeyRefused],
  [1007, Code.RateLimited],
  [2000, Code.RateLimited],
  [1008, Code.Unavailable],
  [2001, Code.TaskNotFound],
  [2006, Code.Expired],
  [2007, Code.SourceNotFinished],
  [2008, Code.ContentRejected],
  [2010, Code.NoBalance],
]);
const MESSAGE = Object.freeze({
  [Code.KeyRefused]: "Tripo refused the API key; the person can save a new one on the Tripo 3D plugin's page.",
  [Code.NoBalance]: "The Tripo API account has too little balance; the person can top it up.",
  [Code.RateLimited]: "Tripo is limiting requests or running as many tasks as the account may; try again in a minute.",
  [Code.Unavailable]: "Tripo's API is not answering properly right now; try again in a few minutes.",
  [Code.ContentRejected]: "Tripo refused the prompt under its content policy; describe the model differently.",
  [Code.TaskNotFound]: "Tripo knows no such task for this key.",
  [Code.SourceNotFinished]: "That Tripo task did not end with success, so it cannot be used.",
  [Code.Expired]: "Tripo deleted that task's files (it keeps them seven days).",
  [Code.ApiError]: "Tripo refused the request.",
});
/** Statuses after which a task never changes; any other one (queued, running, unknown) is waited on. */
const TaskStatus = Object.freeze({
  Success: "success",
  Failed: "failed",
  Cancelled: "cancelled",
  Banned: "banned",
  Expired: "expired",
});
const TERMINAL = new Set(Object.values(TaskStatus));
/** HTTP answers a read is tried again after; a create only after a 429, Tripo's definite refusal. */
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** A file name the game gets from the API: one plain part. */
const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.glb$/;
const GAME_BASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Names Windows keeps for devices, whatever their extension: such a file cannot be made. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
/** A name in the Downloads folder: no folders, a known model extension. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a downloaded file's name refuses every control character on purpose.
const DOWNLOAD_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.(glb|fbx|obj)$/i;
/** A Tripo task id: a UUID, so it is safe in a route and is never a URL or file token. */
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Tripo documents no key format; this only keeps pasted junk out. */
const API_KEY = /^[A-Za-z0-9_.-]{16,300}$/;
/** A binary glTF begins with "glTF", version 2, then its whole length (little-endian). */
const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_HEADER_BYTES = 12;
/** Content types that are surely not a model: an error page or an API answer. */
const NOT_A_MODEL = /^(text\/|application\/(json|xml|problem\+json))/i;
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
/** The arguments each tool takes; anything else is refused. */
const FIELDS = Object.freeze({
  balance: [],
  textToModel: ["prompt", "name", "texture", "faceLimit", "negativePrompt", "autoSize"],
  rig: ["task", "name", "rigType", "spec"],
  fetchTask: ["task", "name", "prompt"],
  downloads: [],
  importDownload: ["file", "name", "prompt"],
});

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

/** Whether `error` is one of this plugin's own refusals, not a network or file system error. */
const isOurs = (error) => OUR_CODES.has(error?.code);
/** Whether `error` is a refusal from Genex's host (its delivery), whose code passes on as it is. */
const isHosts = (error) => error?.fromHost === true && typeof error.code === "string";

/** `text` with every copy of `secret` masked: Tripo's answers are never trusted not to echo the key. */
function redact(text, secret) {
  return secret ? String(text).split(secret).join("[key]") : String(text);
}

// ---- Arguments ---------------------------------------------------------------------------------

const absent = (value) => value === undefined || value === null;

/** The arguments as a plain object holding only `allowed` fields. */
function fields(args, allowed) {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw failure(Code.BadArgs, "The arguments must be an object.");
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw failure(Code.BadArgs, `Unknown argument ${unknown[0]}; this tool takes ${allowed.join(", ")}.`);
  return args;
}

/** A text argument, trimmed and bounded; null when optional and absent or empty. */
function text(value, field, max, { optional = false } = {}) {
  const empty = absent(value) || (typeof value === "string" && !value.trim());
  if (optional && empty) return null;
  if (typeof value !== "string") throw failure(Code.BadArgs, `${field} must be text.`);
  const s = value.trim();
  if (!s) throw failure(Code.BadArgs, `${field} is required.`);
  if (s.length > max) throw failure(Code.BadArgs, `${field} is longer than ${max} characters.`);
  return s;
}

function flag(value, field, fallback) {
  if (absent(value)) return fallback;
  if (typeof value !== "boolean") throw failure(Code.BadArgs, `${field} must be true or false.`);
  return value;
}

function wholeNumber(value, field, min, max) {
  if (absent(value)) return null;
  if (!Number.isInteger(value) || value < min || value > max)
    throw failure(Code.BadArgs, `${field} must be a whole number from ${min} to ${max}.`);
  return value;
}

function choice(value, field, allowed, fallback) {
  if (absent(value)) return fallback;
  if (typeof value !== "string" || !allowed.has(value))
    throw failure(Code.BadArgs, `${field} must be one of ${[...allowed].join(", ")}.`);
  return value;
}

function gameName(value) {
  const name = typeof value === "string" ? value : "";
  if (!GAME_NAME.test(name) || WINDOWS_DEVICE.test(name.slice(0, -4)))
    throw failure(Code.BadName, "name must be one plain file name ending in .glb, such as treasure_chest.glb.");
  return name;
}

function gameBase(value) {
  const base = typeof value === "string" ? value : "";
  if (!GAME_BASE.test(base) || WINDOWS_DEVICE.test(base))
    throw failure(Code.BadName, "name must be a plain file name without an extension, such as treasure_chest.");
  return base;
}

function taskId(value) {
  const id = typeof value === "string" ? value : "";
  if (!TASK_ID.test(id)) throw failure(Code.BadTask, "task must be a Tripo task id from an earlier Tripo answer.");
  return id;
}

// ---- The API -----------------------------------------------------------------------------------

/** The saved key, or a refusal that says how to give one (or to use the browser instead). */
async function apiKey(ctx) {
  const key = await ctx.host("credentials.session");
  if (!key)
    throw failure(
      Code.NoKey,
      "No Tripo API key is unlocked. Ask the person to save one on the Tripo 3D plugin's page, or make the model in their browser on Tripo Studio instead (see the tripo skill).",
    );
  return key;
}

/** One call's API session: its key, its clock and the deadline everything in it keeps. */
function session(ctx, timing, key, budget = timing.budget) {
  return { ctx, timing, key, until: timing.now() + budget };
}

const left = (s, until = s.until) => until - s.timing.now();

/** A request's signal: the call's own, bounded by `ms` and by the time left. */
function bounded(s, ms, until = s.until) {
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(ms, left(s, until))));
  return s.ctx.signal ? AbortSignal.any([s.ctx.signal, timeout]) : timeout;
}

/** At most `max` bytes of a body; past that the stream is cancelled and the read refused. */
async function readCapped(body, max, onOver) {
  const chunks = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.byteLength;
    if (size > max) throw onOver();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The answer's JSON, or null when it is none; an oversized one is refused. */
async function answerOf(response) {
  const bytes = await readCapped(response.body, MAX_ANSWER_BYTES, () =>
    failure(Code.ApiError, "Tripo's answer was larger than any it gives."),
  );
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

/** One attempt: the response and its JSON, or the network error that stopped it. */
async function attempt(s, method, route, body, until) {
  try {
    const response = await fetch(`${API}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${s.key}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: bounded(s, s.timing.request, until),
    });
    return { response, answer: await answerOf(response) };
  } catch (error) {
    if (s.ctx.signal?.aborted || isOurs(error)) throw error;
    return { error };
  }
}

/**
 * The wait Tripo asks for: Retry-After in seconds or as a date, else, on a 429 only, the
 * X-RateLimit-Reset second (rate-limits page: every answer carries it); null when it says neither.
 */
function serverWaitMs(s, response) {
  const after = response?.headers.get("retry-after")?.trim();
  if (after && /^\d+$/.test(after)) return Number(after) * 1000;
  const date = after ? Date.parse(after) : Number.NaN;
  if (Number.isFinite(date)) return Math.max(0, date - s.timing.now());
  if (response?.status !== 429) return null;
  const reset = Number(response.headers.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - s.timing.now()) : null;
}

/** How long to wait before trying again, or null when the wait is too long for the deadline. */
function retryWait(s, response, tries, until) {
  const backoff = Math.min(s.timing.retryBase * 2 ** (tries - 1), s.timing.maxRetryWait);
  const wait = Math.max(backoff, serverWaitMs(s, response) ?? 0);
  const fits = wait <= s.timing.maxRetryWait && wait + MIN_REQUEST_MS <= left(s, until);
  return fits ? wait : null;
}

/** Whether this outcome may be tried again: reads on any trouble, a create only on a 429. */
function retryable(outcome, idempotent) {
  if (outcome.error) return idempotent;
  if (idempotent) return RETRY_STATUSES.has(outcome.response.status);
  return outcome.response.status === 429;
}

/** The code for an HTTP status Tripo gave no code of its own for. */
function statusCode(status) {
  if (status === 429) return Code.RateLimited;
  if (status >= 500) return Code.Unavailable;
  return Code.ApiError;
}

/** The refusal for an answer that is not a success, naming Tripo's code and never the key. */
function refusal(s, { response, answer }) {
  const status = response.status;
  const mapped = status === 401 ? Code.KeyRefused : TRIPO_CODES.get(answer?.code);
  const code = mapped ?? statusCode(status);
  const said = String(answer?.message ?? "").slice(0, 300);
  const request = answer?.request_id ? `, request ${String(answer.request_id).slice(0, 80)}` : "";
  const detail = redact(`Tripo answered ${status} (${answer?.code ?? "no code"}: ${said}${request}).`, s.key);
  return failure(code, `${MESSAGE[code]} ${detail}`, { tripoCode: answer?.code ?? null, status });
}

/** The outcome as data or a refusal; a create whose fate is unknown says so instead of retrying. */
function settle(s, method, outcome) {
  if (outcome.error && method !== "GET")
    throw failure(
      Code.CreateUnknown,
      "Tripo did not answer whether it started the task, so it may have started and frozen credits. Check tripo__balance (frozen credits) and wait a few minutes before asking for this model again.",
    );
  if (outcome.error)
    throw failure(Code.Unavailable, `${MESSAGE[Code.Unavailable]} (${outcome.error?.name ?? "network error"})`);
  if (outcome.response.ok && outcome.answer?.code === 0) return outcome.answer.data;
  if (method !== "GET" && outcome.response.status >= 500)
    throw failure(
      Code.CreateUnknown,
      `${refusal(s, outcome).message} The task may have started: check tripo__balance (frozen credits) before asking again.`,
    );
  throw refusal(s, outcome);
}

/** One API request with the key, answering `data`; reads ride out 429, 5xx and dropped connections. */
async function call(s, method, route, body, until = s.until) {
  const idempotent = method === "GET";
  for (let tries = 1; ; tries++) {
    const outcome = await attempt(s, method, route, body, until);
    const again = retryable(outcome, idempotent) && tries < MAX_ATTEMPTS;
    const wait = again ? retryWait(s, outcome.response, tries, until) : null;
    if (wait === null) return settle(s, method, outcome);
    await s.timing.sleep(wait, s.ctx.signal);
  }
}

/** A new task's id, checked before it goes into a route. */
async function createTask(s, route, body) {
  const data = await call(s, "POST", route, body);
  const id = String(data?.task_id ?? "");
  if (!TASK_ID.test(id)) throw failure(Code.ApiError, "Tripo answered no task id.");
  return id;
}

/** The refusal for a task that ended other than with success. */
function taskEnded(task, status) {
  const reason =
    task?.error_code === undefined ? "" : ` (${task.error_code}: ${String(task.error_message ?? "").slice(0, 300)})`;
  return failure(Code.TaskFailed, `The Tripo task ended ${status}${reason}. A failed task is not charged.`);
}

/** The task once it ends with success; a refusal for any other end, or once only the download's time is left. */
async function finishedTask(s, id) {
  const pollUntil = s.until - s.timing.reserve;
  await s.timing.sleep(Math.min(s.timing.first, Math.max(0, left(s, pollUntil))), s.ctx.signal);
  for (;;) {
    const task = await call(s, "GET", `/tasks/${id}`, undefined, pollUntil);
    const status = String(task?.status ?? "");
    if (status === TaskStatus.Success) return task;
    if (TERMINAL.has(status)) throw taskEnded(task, status);
    if (s.timing.poll + s.timing.request > left(s, pollUntil))
      throw failure(
        Code.StillRunning,
        `The Tripo task is still ${status || "pending"}. Call tripo__fetch-task with this task id in a few minutes to bring it in; that spends nothing new.`,
      );
    await s.timing.sleep(s.timing.poll, s.ctx.signal);
  }
}

/** `raw` as a download URL: https, one of Tripo's storage hosts, no credentials or port. */
function storageUrl(raw, base) {
  let url;
  try {
    url = new URL(String(raw), base);
  } catch {
    throw failure(Code.NoModel, "The finished Tripo task has no model file.");
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  if (!plain || !DOWNLOAD_HOSTS.has(url.hostname))
    throw failure(
      Code.NotTripoHost,
      `The model is on ${url.protocol}//${url.hostname}, which is not Tripo's storage host this plugin takes files from.`,
    );
  return url;
}

/** The finished model's URL, checked. */
function modelUrl(task) {
  if (task?.files_expired === true) throw failure(Code.Expired, MESSAGE[Code.Expired]);
  const raw = task?.output?.model_url;
  if (typeof raw !== "string" || !raw) throw failure(Code.NoModel, "The finished Tripo task has no model file.");
  return storageUrl(raw);
}

/** The model's response, following at most MAX_REDIRECTS redirects that stay on Tripo's storage. */
async function openDownload(s, first) {
  let url = first;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(url, { redirect: "manual", signal: bounded(s, left(s)) }).catch((error) => {
      if (s.ctx.signal?.aborted) throw error;
      throw failure(Code.DownloadFailed, `Tripo's storage could not be reached (${error?.name ?? "error"}).`, {
        refresh: true,
      });
    });
    if (!REDIRECT_STATUSES.has(response.status)) return { response, url };
    await response.body?.cancel();
    url = storageUrl(response.headers.get("location") ?? "", url);
  }
  throw failure(Code.DownloadFailed, "Tripo's storage redirected too many times.");
}

/** The response's headers say a model of acceptable size is coming. */
function checkHeaders(response) {
  if (!response.ok || !response.body)
    throw failure(Code.DownloadFailed, `Tripo's storage answered ${response.status}.`, { refresh: true });
  if (NOT_A_MODEL.test(response.headers.get("content-type") ?? ""))
    throw failure(Code.NotGlb, "Tripo's storage answered a page, not a model.");
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES)
    throw failure(Code.TooLarge, `The file is ${declared} bytes, over the ${MAX_BYTES}-byte limit.`);
}

/** Stream `body` into a new `file`, refusing past MAX_BYTES; returns its size. */
async function streamTo(body, file) {
  const handle = await open(file, "wx");
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw failure(Code.TooLarge, `The file passed the ${MAX_BYTES}-byte limit.`);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return size;
}

/**
 * Download the model at `url` to `file` without the key; answers the host it came from. A short
 * file is caught by the GLB header's own length, not Content-Length, which a compressed answer breaks.
 */
async function download(s, url, file) {
  const { response, url: final } = await openDownload(s, url);
  checkHeaders(response);
  await streamTo(response.body, file).catch((error) => {
    if (s.ctx.signal?.aborted || isOurs(error)) throw error;
    throw failure(Code.DownloadFailed, `The download broke off (${error?.name ?? "error"}).`, { refresh: true });
  });
  return { downloadHost: final.hostname };
}

/** The model of task `id` into `file`; a refused or broken link is taken once more from a fresh answer. */
async function fetchModel(s, id, task, file) {
  let current = task;
  for (let tries = 1; ; tries++) {
    try {
      return await download(s, modelUrl(current), file);
    } catch (error) {
      const again = error?.refresh && tries < DOWNLOAD_ATTEMPTS && left(s) >= MIN_REQUEST_MS;
      if (!again) throw error;
      await rm(file, { force: true });
      current = await call(s, "GET", `/tasks/${id}`);
    }
  }
}

// ---- Delivery ----------------------------------------------------------------------------------

/** A file to be named `name` that ends in .glb must really be one: its header says glTF 2 and its own length. */
async function checkGlb(file, name, size) {
  if (path.extname(name).toLowerCase() !== ".glb") return;
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(GLB_HEADER_BYTES);
    const { bytesRead } = await handle.read(head, 0, GLB_HEADER_BYTES, 0);
    const valid =
      bytesRead === GLB_HEADER_BYTES &&
      head.readUInt32LE(0) === GLB_MAGIC &&
      head.readUInt32LE(4) === GLB_VERSION &&
      head.readUInt32LE(8) === size;
    if (!valid) throw failure(Code.NotGlb, "The file is not a GLB (its header is not glTF 2 of its own length).");
  } finally {
    await handle.close();
  }
}

async function sha256Of(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * Stage `write` into a fresh folder beside provenance.json, deliver it into the game, and clean up.
 * The file is written under a `.part` name and takes its own only once it is complete and checked.
 */
async function deliver(ctx, name, record, write) {
  const jobId = randomUUID();
  const staging = path.join(await ctx.host("storage.root"), "staging", jobId);
  await mkdir(staging, { recursive: true });
  try {
    const part = path.join(staging, `${name}.part`);
    const extra = (await write(part)) ?? {};
    const { size: bytes } = await lstat(part);
    await checkGlb(part, name, bytes);
    const file = path.join(staging, name);
    await rename(part, file);
    const sha256 = await sha256Of(file);
    const provenance = { ...record, ...extra, file: name, bytes, sha256, madeAt: new Date().toISOString() };
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId }).catch((error) => {
      throw Object.assign(error, { fromHost: true });
    });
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
async function collect(s, id, name, record) {
  try {
    const task = await finishedTask(s, id);
    modelUrl(task);
    const full = {
      ...record,
      task: id,
      taskType: task.type ?? null,
      creditsConsumed: task.credits_consumed ?? null,
      costUsd: task.cost_amount ?? null,
      filesExpireAt: task.files_expire_at ?? null,
      terms: API_TERMS,
    };
    const delivered = await deliver(s.ctx, name, full, (file) => fetchModel(s, id, task, file));
    return { task: id, ...delivered, creditsConsumed: full.creditsConsumed, filesExpireAt: full.filesExpireAt };
  } catch (error) {
    // An aborted fetch or a file system error carries a code of its own; only this plugin's and
    // the host's pass on.
    const code = isOurs(error) || isHosts(error) ? error.code : Code.Failed;
    const said = redact(error?.message ?? error, s.key);
    const later = FINAL_CODES.has(code)
      ? ""
      : " Bring the model in later with tripo__fetch-task and this task id; don't make it again.";
    throw failure(code, `${said} Tripo task id: ${id}.${later}`, { task: id });
  }
}

/** The account's balance, read-only: credits and their USD amounts. */
export async function balance(args, ctx, timing = DEFAULT_TIMING) {
  fields(args ?? {}, FIELDS.balance);
  const data = await call(session(ctx, timing, await apiKey(ctx), READ_BUDGET_MS), "GET", "/account/balance");
  return {
    balance: data?.balance,
    frozen: data?.frozen,
    currency: data?.currency,
    balanceAmount: data?.balance_amount,
    frozenAmount: data?.frozen_amount,
  };
}

/** The text-to-model request body: Tripo's defaults unless the agent asked otherwise. */
function textToModelBody(args) {
  const prompt = text(args.prompt, "prompt", MAX_PROMPT);
  // `pbr` defaults to true and forces a texture, so an untextured mesh turns both off.
  const texture = flag(args.texture, "texture", true);
  const faceLimit = wholeNumber(args.faceLimit, "faceLimit", MIN_FACE_LIMIT, MAX_FACE_LIMIT);
  const negative = text(args.negativePrompt, "negativePrompt", MAX_NEGATIVE_PROMPT, { optional: true });
  const autoSize = flag(args.autoSize, "autoSize", false);
  const body = { prompt, model: TEXT_MODEL, texture, pbr: texture };
  if (faceLimit !== null) body.face_limit = faceLimit;
  if (negative !== null) body.negative_prompt = negative;
  if (autoSize) body.auto_size = true;
  return body;
}

/** One model from a text prompt through the API, delivered into the game. */
export async function textToModel(args, ctx, timing = DEFAULT_TIMING) {
  fields(args, FIELDS.textToModel);
  const body = textToModelBody(args);
  const name = gameName(args.name);
  const s = session(ctx, timing, await apiKey(ctx));
  const id = await createTask(s, "/generation/text-to-model", body);
  const record = {
    source: "Tripo API v3, text to model",
    prompt: body.prompt,
    negativePrompt: body.negative_prompt ?? null,
    model: TEXT_MODEL,
    texture: body.texture,
    faceLimit: body.face_limit ?? null,
    autoSize: body.auto_size === true,
  };
  return collect(s, id, name, record);
}

/** The rig request body: the right model for the rig type, an engine's bone names only on a biped. */
function rigBody(args) {
  const from = taskId(args.task);
  const rigType = choice(args.rigType, "rigType", RIG_TYPES, "biped");
  const spec = choice(args.spec, "spec", RIG_SPECS, null);
  if (spec !== null && rigType !== "biped") throw failure(Code.BadArgs, "spec only applies to a biped rig.");
  const model = HUMANOID_RIGS.has(rigType) ? RIG_MODEL_HUMANOID : RIG_MODEL_CREATURE;
  const body = { input: from, model, rig_type: rigType, out_format: "glb" };
  if (spec !== null) body.spec = spec;
  return body;
}

/** A skeleton on an earlier task's model through the API, delivered into the game. */
export async function rig(args, ctx, timing = DEFAULT_TIMING) {
  fields(args, FIELDS.rig);
  const body = rigBody(args);
  const name = gameName(args.name);
  const s = session(ctx, timing, await apiKey(ctx));
  const id = await createTask(s, "/animations/rig", body);
  const record = {
    source: "Tripo API v3, auto rig",
    from: body.input,
    model: body.model,
    rigType: body.rig_type,
    spec: body.spec ?? null,
  };
  return collect(s, id, name, record);
}

/** An earlier task's finished model, delivered into the game; spends nothing new. */
export async function fetchTask(args, ctx, timing = DEFAULT_TIMING) {
  fields(args, FIELDS.fetchTask);
  const id = taskId(args.task);
  const name = gameName(args.name);
  const prompt = text(args.prompt, "prompt", MAX_PROMPT, { optional: true });
  const s = session(ctx, timing, await apiKey(ctx));
  return collect(s, id, name, { source: "Tripo API v3, an earlier task", prompt });
}

// ---- The browser way: Downloads ----------------------------------------------------------------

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
    .slice(0, MAX_LISTED_DOWNLOADS)
    .map(({ file, bytes, at }) => ({ file, bytes, savedAt: new Date(at).toISOString() }));
}

/** One fresh model file from Downloads, checked: a plain name, a real file there (no link), small enough. */
async function downloadedFile(name, home) {
  if (typeof name !== "string" || !DOWNLOAD_NAME.test(name))
    throw failure(Code.BadFile, "file must be the plain name of a .glb, .fbx or .obj in Downloads.");
  const folder = await downloadsFolder(home);
  const file = path.join(folder, name);
  const stats = await lstat(file).catch(() => null);
  if (!stats?.isFile())
    throw failure(Code.NotFound, `${name} is not a file in Downloads. Call tripo__downloads to see what is there.`);
  if (path.dirname(await realpath(file)) !== folder)
    throw failure(Code.BadFile, "That file is not in the Downloads folder itself.");
  if (Date.now() - stats.mtimeMs > DOWNLOAD_FRESH_MS)
    throw failure(Code.Stale, "That file was not saved in the last two hours.");
  if (stats.size > MAX_BYTES) throw failure(Code.TooLarge, `The file is over ${MAX_BYTES} bytes.`);
  return { file, stats };
}

/**
 * Copy the checked file through one open handle, refusing it if what was opened is not the file
 * that was checked (a link swapped in between): the copy never follows a path twice.
 */
async function copyChecked({ file, stats }, to) {
  const handle = await open(file, "r");
  try {
    const opened = await handle.stat();
    const same = opened.isFile() && opened.ino === stats.ino && opened.dev === stats.dev;
    if (!same) throw failure(Code.BadFile, "That file changed while it was being read.");
    await streamTo(handle.createReadStream({ autoClose: false }), to);
  } finally {
    await handle.close();
  }
}

/** One fresh model file from Downloads, delivered into the game. */
export async function importDownload(args, ctx, home) {
  fields(args, FIELDS.importDownload);
  const base = gameBase(args.name);
  const prompt = text(args.prompt, "prompt", MAX_PROMPT, { optional: true });
  const from = await downloadedFile(args.file, home);
  const ext = path.extname(from.file).toLowerCase();
  const record = {
    source: "Tripo Studio web app (studio.tripo3d.ai), saved with its Export and Download buttons",
    prompt,
    downloaded: path.basename(from.file),
    terms: STUDIO_TERMS,
  };
  return deliver(ctx, `${base}${ext}`, record, (file) => copyChecked(from, file));
}

// ---- The panel's actions -----------------------------------------------------------------------

/** Whether a session key is unlocked now, as the panel shows it. */
async function keyState(ctx) {
  return { connected: Boolean(await ctx.host("credentials.session")) };
}

/** Whether Tripo takes `key`: its balance answers 200 for a key it knows and 401 for one it does not. */
async function keyAccepted(key, ctx, timing) {
  try {
    await call(session(ctx, timing, key, READ_BUDGET_MS), "GET", "/account/balance");
    return true;
  } catch (error) {
    if (error?.status === 401) return false;
    throw error;
  }
}

/** The panel's Save: the key is checked with Tripo before it is kept. */
export async function connect(args, ctx, timing = DEFAULT_TIMING) {
  const key = typeof args?.key === "string" ? args.key.trim() : "";
  if (!API_KEY.test(key)) throw failure(Code.BadKey, "That does not look like a Tripo API key.");
  if (!(await keyAccepted(key, ctx, timing))) throw failure(Code.KeyRefused, "Tripo refused this key.");
  await ctx.host("credentials.write", { token: key });
  return keyState(ctx);
}

/** The native dialog in front of Save: the key masked, never printed whole. */
export function review(name, args) {
  if (name !== "connect") return {};
  const key = typeof args?.key === "string" ? args.key.trim() : "";
  const shown = key.length > 8 ? `${key.slice(0, 3)}…${key.slice(-4)}` : "…";
  return {
    message:
      "Save this Tripo API key in Genex's protected storage on this computer? Agents can then spend your Tripo API credits, each call after you allow it.",
    detail: `Key: ${shown}`,
  };
}

const TOOLS = {
  balance: (args, ctx) => balance(args, ctx),
  "text-to-model": (args, ctx) => textToModel(args, ctx),
  rig: (args, ctx) => rig(args, ctx),
  "fetch-task": (args, ctx) => fetchTask(args, ctx),
  downloads: (args) => {
    fields(args ?? {}, FIELDS.downloads);
    return recentDownloads();
  },
  "import-download": (args, ctx) => importDownload(args, ctx),
};

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (!Object.hasOwn(TOOLS, name)) throw failure(Code.UnknownTool, `No tool named ${name}.`);
    return TOOLS[name](args, ctx);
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
    throw failure(Code.UnknownAction, `No action named ${name}.`);
  },
  review: async (name, args) => review(name, args),
});
