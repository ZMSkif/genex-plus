// ElevenLabs: voice lines and sound effects for the game, two ways. With the person's API key
// (saved through the plugin's panel, the `connect` action) the backend calls ElevenLabs' API itself.
// Without one the agent makes the sound in the person's own signed-in Chrome on elevenlabs.io
// (skills/elevenlabs/SKILL.md), presses the site's Download button, and `import-download` brings
// the file from the Downloads folder into the game. Either way the file arrives with provenance.json.
//
// The API facts below were read from ElevenLabs' own site on 2026-12-12 (paths under its /docs/;
// written without the host, which the install-time scan would list as an undeclared one):
//   text to speech   api-reference/text-to-speech/convert
//   sound effects    api-reference/text-to-sound-effects/convert
//   voices           api-reference/voices/search
//   models, limits   overview/models
//   errors           eleven-api/resources/errors
//   looping          the blog post "SFX v3 for developers" (/blog/sfx-v3-for-developers)
//   licence          help-center/legal/can-i-publish-the-content-i-generate-on-the-platform
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** The one host the backend talks to; redirects are refused, so nothing else is ever reached. */
const API = "https://api.elevenlabs.io";
/** The audio every API call asks for: MP3, which Godot imports as it is, on every plan. */
const OUTPUT_FORMAT = "mp3_44100_128";
/** ElevenLabs' own default text-to-speech model, kept as the default so a call costs what it did. */
const DEFAULT_VOICE_MODEL = "eleven_multilingual_v2";
/**
 * The current text-to-speech models the convert endpoint takes (the models page); Turbo is retired
 * in favour of Flash, and eleven_v4_turbo is served only over the Text to Dialogue websocket.
 */
const VOICE_MODELS = new Set(["eleven_v4", "eleven_v3", "eleven_multilingual_v2", "eleven_flash_v2_5"]);
const RETIRED_VOICE_MODELS = new Map([
  ["eleven_turbo_v2_5", "eleven_flash_v2_5"],
  ["eleven_turbo_v2", "eleven_flash_v2"],
]);
/**
 * The current sound model, and the older one that alone makes loops: ElevenLabs says looping
 * works only with v2, which it removes on 2027-03-01. Then a loop request answers ElevenLabs' own
 * refusal, and LOOP_SOUND_MODEL moves to v3 once v3 loops.
 */
const SOUND_MODEL = "eleven_text_to_sound_v3";
const LOOP_SOUND_MODEL = "eleven_text_to_sound_v2";
/** The longest line one call takes: eleven_v3's limit, the smallest of the models offered. */
const MAX_TEXT = 5000;
/** The longest sound description or provenance prompt (ElevenLabs states none; this keeps it sane). */
const MAX_PROMPT = 2000;
const MAX_SEARCH = 100;
/** A sound effect's length, as the API takes it (the reference's 0.5–30, stricter than the guide's 0.1). */
const MIN_SECONDS = 0.5;
const MAX_SECONDS = 30;
/** The largest audio file taken, from the API or the Downloads folder, and the largest other answers. */
const MAX_AUDIO_BYTES = 50 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_ERROR_CHARS = 400;
/** The most voices one listing returns: the voices endpoint's own page_size ceiling. */
const VOICES_PAGE = 100;
/**
 * One deadline for a whole call, retries and waits included: a generation stays under the host's
 * 190 s ceiling for a tool with no `timeoutMs`, leaving time for the delivery.
 */
const GENERATION_BUDGET_MS = 160 * 1000;
const READ_BUDGET_MS = 30 * 1000;
/** Tries of one request: a 429 (refused for load, nothing made) or, for a read, a 5xx or a lost connection. */
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 8000;
/**
 * A retry is only worth it with this much of the deadline left after its wait: a read needs a
 * moment, a generation a real one, or a clean refusal would become a timeout of unknown outcome.
 */
const READ_RESERVE_MS = 5 * 1000;
const GENERATION_RESERVE_MS = 60 * 1000;
/** The longest wait a Retry-After is followed for; past it the call answers rate-limited at once. */
const MAX_RETRY_WAIT_MS = 20 * 1000;
/** A downloaded file is taken only while it is this fresh: an old one is not what the agent just made. */
const DOWNLOAD_FRESH_MS = 2 * 60 * 60 * 1000;
const MAX_LISTED_DOWNLOADS = 20;
/** A file name the game gets: one plain part. */
const GAME_BASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Names Windows keeps for devices, with any extension: never a file the game gets. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
/** A name in the Downloads folder: no folders, no streams, a known audio extension. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a downloaded file's name refuses every control character on purpose.
const DOWNLOAD_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.(mp3|wav|ogg)$/i;
/** A voice id: letters and digits only, so it is safe in a route. */
const VOICE_ID = /^[A-Za-z0-9]{8,40}$/;
const API_KEY = /^[A-Za-z0-9_-]{16,200}$/;
/** A content type that says the answer is words, not audio (an error dressed as a success). */
const TEXT_TYPE = /json|^text\/|html|xml/i;
const KINDS = new Set(["voice", "sound-effect", "music"]);
const PROVENANCE = "provenance.json";
/** The Browser panel's check: the app's home, which sends a signed-out visitor to /app/sign-in. */
const SITE = { url: "https://elevenlabs.io/app/home", signedOut: /^\/app\/(sign-in|sign-up)(\/|$)/ };
const TERMS =
  'ElevenLabs terms: output made on the free plan (or signed out) cannot be used commercially and, when shared non-commercially, must credit ElevenLabs: "elevenlabs.io" or "11.ai" in the title, or "Eleven Music" for music. Paid plans include a commercial licence, except for Beta Services. Check the plan the account was on when this was made.';

/** The codes a refusal carries, which Studio counts and the agent reads. */
const Failure = {
  NoKey: "no-key",
  BadArgs: "bad-args",
  BadName: "bad-name",
  BadVoice: "bad-voice",
  BadModel: "bad-model",
  BadKind: "bad-kind",
  BadKey: "bad-key",
  BadFile: "bad-file",
  KeyRefused: "key-refused",
  NoCredits: "no-credits",
  NoPermission: "no-permission",
  VoiceNotFound: "voice-not-found",
  RateLimited: "rate-limited",
  ApiUnavailable: "api-unavailable",
  ApiError: "api-error",
  Timeout: "timeout",
  Stopped: "stopped",
  Network: "network",
  NotAudio: "not-audio",
  Empty: "empty",
  TooLarge: "too-large",
  NotFound: "not-found",
  Stale: "stale",
  UnknownTool: "unknown-tool",
  UnknownAction: "unknown-action",
};
/**
 * ElevenLabs' own error codes the backend reads (`detail.code`, or the older `detail.status`), and
 * the name it gives a 422's list of field errors.
 */
const RemoteCode = {
  VoiceNotFound: "voice_not_found",
  MissingPermissions: "missing_permissions",
  Validation: "validation",
};
/** ElevenLabs' HTTP statuses that name one cause, and the codes they become. */
const STATUS_FAILURES = new Map([
  [401, Failure.KeyRefused],
  [402, Failure.NoCredits],
  [403, Failure.NoPermission],
  [429, Failure.RateLimited],
]);
/** The waits of a call; tests pass their own. */
const DEFAULT_IO = {
  budgetMs: GENERATION_BUDGET_MS,
  sleep: (ms, signal) => delay(ms, undefined, { signal }),
  random: Math.random,
};

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** `message` without the key in it, bounded. */
function redacted(message, key) {
  const text = String(message ?? "");
  const clean = key ? text.split(key).join("[api key]") : text;
  return clean.slice(0, MAX_ERROR_CHARS);
}

// ── Arguments ───────────────────────────────────────────────────────────────────────────────────

/** A required text argument, trimmed and bounded. */
function text(value, field, max) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw failure(Failure.BadArgs, `${field} is required, as text.`);
  if (s.length > max) throw failure(Failure.BadArgs, `${field} is longer than ${max} characters.`);
  return s;
}

/** An optional text argument: absent, or text within `max`. */
function optionalText(value, field, max) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw failure(Failure.BadArgs, `${field} must be text.`);
  if (value.length > max) throw failure(Failure.BadArgs, `${field} is longer than ${max} characters.`);
  return value.trim() || null;
}

/** An optional number argument within [min, max]. */
function optionalNumber(value, field, min, max) {
  if (value === undefined) return undefined;
  const inRange = typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
  if (!inRange) throw failure(Failure.BadArgs, `${field} must be a number from ${min} to ${max}.`);
  return value;
}

/** A plain base name the game may get: no folder, no Windows device. */
function plainBase(value) {
  return typeof value === "string" && GAME_BASE.test(value) && !WINDOWS_DEVICE.test(value);
}

/** The game's file name for an API call: one plain part ending in .mp3. */
function gameName(value) {
  const base = typeof value === "string" && value.toLowerCase().endsWith(".mp3") ? value.slice(0, -4) : "";
  if (!plainBase(base))
    throw failure(Failure.BadName, "name must be one plain file name ending in .mp3, such as jump.mp3.");
  return `${base}.mp3`;
}

function voiceId(value) {
  if (typeof value !== "string" || !VOICE_ID.test(value))
    throw failure(Failure.BadVoice, "voice must be a voice id from elevenlabs__voices.");
  return value;
}

function voiceModel(value) {
  if (value === undefined) return DEFAULT_VOICE_MODEL;
  if (VOICE_MODELS.has(value)) return value;
  const instead = RETIRED_VOICE_MODELS.get(value);
  const hint = instead ? ` ElevenLabs retired it; use ${instead}.` : "";
  throw failure(Failure.BadModel, `model must be one of ${[...VOICE_MODELS].join(", ")}.${hint}`);
}

// ── Requests ────────────────────────────────────────────────────────────────────────────────────

/** The saved key, or a refusal that says how to give one (or to use the browser instead). */
async function apiKey(ctx) {
  const key = await ctx.host("credentials.session");
  if (typeof key === "string" && key) return key;
  throw failure(
    Failure.NoKey,
    "No ElevenLabs API key is unlocked. Ask the person to save one on the ElevenLabs plugin's page, or make the sound in their browser instead (see the elevenlabs skill).",
  );
}

/** One call's deadline: the person's Stop and the budget, as one signal. */
function deadline(ctx, io) {
  const timeout = AbortSignal.timeout(io.budgetMs);
  const stop = ctx?.signal;
  return {
    signal: stop ? AbortSignal.any([stop, timeout]) : timeout,
    stop,
    endsAt: Date.now() + io.budgetMs,
    seconds: Math.round(io.budgetMs / 1000),
  };
}

/** A transport error as a typed refusal: stopped, timed out, or not reached. */
function transportFailure(error, call) {
  if (error?.code && Object.values(Failure).includes(error.code)) return error;
  if (call.window.stop?.aborted) return failure(Failure.Stopped, "The call was stopped.");
  if (call.window.signal.aborted)
    return failure(Failure.Timeout, `ElevenLabs did not answer within ${call.window.seconds} seconds.`);
  return failure(Failure.Network, `Could not reach ElevenLabs: ${redacted(error?.message, call.key)}`);
}

/** Drop an answer's body unread, without waiting on it: a cancel may settle only once a tee'd twin does. */
function discard(response) {
  response?.body?.cancel().catch(() => undefined);
}

/** The body of an answer, read with a running cap; past it the stream is cancelled. */
async function readCapped(response, max, what) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    discard(response);
    throw failure(Failure.TooLarge, `${what} is over ${max} bytes.`);
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    total += part.value.byteLength;
    if (total > max) {
      reader.cancel().catch(() => undefined);
      throw failure(Failure.TooLarge, `${what} is over ${max} bytes.`);
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

/** What ElevenLabs said in an error answer: `detail.code` (or the older `status`) and its message. */
function errorDetail(raw) {
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return { code: "", message: raw };
  }
  const detail = body?.detail;
  if (Array.isArray(detail)) {
    const said = detail.map((item) => `${(item?.loc ?? []).join(".")}: ${item?.msg ?? ""}`);
    return { code: RemoteCode.Validation, message: said.join("; ") };
  }
  if (typeof detail === "string") return { code: "", message: detail };
  const code = String(detail?.code ?? detail?.status ?? "");
  return { code, message: String(detail?.message ?? raw) };
}

/** An error answer as a typed refusal naming ElevenLabs' own words, never the key. */
async function refusal(response, key) {
  const raw = (await readCapped(response, MAX_ERROR_BYTES, "The error").catch(() => Buffer.alloc(0))).toString("utf8");
  const { code, message } = errorDetail(raw);
  const said = `ElevenLabs answered ${response.status}${code ? ` (${code})` : ""}: ${redacted(message, key)}`;
  if (code === RemoteCode.VoiceNotFound) return Object.assign(failure(Failure.VoiceNotFound, said), { remote: code });
  const typed = STATUS_FAILURES.get(response.status);
  if (typed) return Object.assign(failure(typed, said), { remote: code });
  const kind = response.status >= 500 ? Failure.ApiUnavailable : Failure.ApiError;
  return Object.assign(failure(kind, said), { remote: code });
}

/** Whether a failed answer may be asked again: a 429 always (nothing was made), a 5xx only for a read. */
function retryable(status, idempotent) {
  return status === 429 || (idempotent && status >= 500);
}

/** How long to wait before the next try: Retry-After when given, else exponential backoff with jitter. */
function retryWait(response, attempt, io) {
  const header = response?.headers.get("retry-after");
  if (header && /^\d+$/.test(header.trim())) return Number(header.trim()) * 1000;
  const at = header ? Date.parse(header) : Number.NaN;
  if (Number.isFinite(at)) return Math.max(0, at - Date.now());
  const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (attempt - 1));
  return Math.round(backoff * (0.5 + io.random() / 2));
}

/** Whether `wait` is short enough, and leaves time for one more try before the deadline. */
function timeFor(wait, call) {
  const reserve = call.idempotent ? READ_RESERVE_MS : GENERATION_RESERVE_MS;
  return wait <= MAX_RETRY_WAIT_MS && Date.now() + wait + reserve < call.window.endsAt;
}

/** One request as sent: the key header, JSON when there is a body, no redirects, the call's deadline. */
function sendOnce(call) {
  const headers = { "xi-api-key": call.key };
  if (call.body) headers["content-type"] = "application/json";
  return fetch(`${API}${call.route}`, {
    method: call.method,
    headers,
    body: call.body ? JSON.stringify(call.body) : undefined,
    redirect: "error",
    signal: call.window.signal,
  });
}

/** One try: the answer, or null for a lost connection a read may try again; any other error is thrown typed. */
async function attemptOnce(call, last) {
  try {
    return await sendOnce(call);
  } catch (error) {
    const typed = transportFailure(error, call);
    const again = call.idempotent && typed.code === Failure.Network && !last;
    if (!again) throw typed;
    return null;
  }
}

/** The refusal a request ends with: ElevenLabs' own answer, or the connection that was never made. */
async function lastFailure(response, call) {
  if (response) return refusal(response, call.key);
  return failure(Failure.Network, "ElevenLabs was not reached.");
}

/**
 * A request with bounded retries. A credit-spending POST is tried again only on a 429, which
 * ElevenLabs answers before making anything; a read also on a 5xx or a lost connection. A request
 * whose outcome is unknown (a timeout, a 5xx after a POST) is never sent again.
 */
async function request(call, io) {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt >= MAX_ATTEMPTS;
    const response = await attemptOnce(call, last);
    if (response?.ok) return response;
    const wait = retryWait(response, attempt, io);
    const again = !last && (!response || retryable(response.status, call.idempotent)) && timeFor(wait, call);
    if (!again) throw await lastFailure(response, call);
    discard(response);
    await io.sleep(wait, call.window.signal).catch((error) => {
      throw transportFailure(error, call);
    });
  }
}

/** A JSON answer of a read, bounded. */
async function jsonOf(response, call) {
  const bytes = await readCapped(response, MAX_JSON_BYTES, "ElevenLabs' answer").catch((error) => {
    throw transportFailure(error, call);
  });
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw failure(Failure.ApiError, "ElevenLabs answered something that is not JSON.");
  }
}

/** Which audio `bytes` are, by their first bytes: MP3 (ID3 tag or frame sync), WAV, Ogg, or none. */
function audioFormat(bytes) {
  if (bytes.length >= 3 && bytes.toString("latin1", 0, 3) === "ID3") return "mp3";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "mp3";
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WAVE")
    return "wav";
  if (bytes.length >= 4 && bytes.toString("latin1", 0, 4) === "OggS") return "ogg";
  return null;
}

/** The MP3 of an answer, bounded and checked: an answer of words or of anything but MP3 is refused. */
async function audioOf(response, call) {
  const type = response.headers.get("content-type") ?? "";
  if (TEXT_TYPE.test(type)) {
    discard(response);
    throw failure(Failure.NotAudio, `ElevenLabs answered ${type.split(";")[0]}, not audio.`);
  }
  const bytes = await readCapped(response, MAX_AUDIO_BYTES, "The audio").catch((error) => {
    throw transportFailure(error, call);
  });
  if (bytes.length === 0) throw failure(Failure.Empty, "ElevenLabs answered no audio.");
  if (audioFormat(bytes) !== "mp3") throw failure(Failure.NotAudio, "ElevenLabs' answer is not an MP3.");
  return bytes;
}

/** A call's plan: the key, the route and the deadline. */
async function plan(ctx, io, method, route, body) {
  return { key: await apiKey(ctx), method, route, body, idempotent: method === "GET", window: deadline(ctx, io) };
}

// ── Delivery ────────────────────────────────────────────────────────────────────────────────────

const sha256Of = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Stage `bytes` beside provenance.json in a fresh folder, deliver it into the game, and clean up. */
async function deliver(ctx, name, record, bytes) {
  const jobId = randomUUID();
  const staging = path.join(await ctx.host("storage.root"), "staging", jobId);
  await mkdir(staging, { recursive: true });
  try {
    await writeFile(path.join(staging, name), bytes, { flag: "wx" });
    const sha256 = sha256Of(bytes);
    const provenance = {
      ...record,
      file: name,
      bytes: bytes.length,
      sha256,
      madeAt: new Date().toISOString(),
      terms: TERMS,
    };
    await writeFile(path.join(staging, PROVENANCE), `${JSON.stringify(provenance, null, 2)}\n`, { flag: "wx" });
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { jobId, files, sha256 };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// ── Tools ───────────────────────────────────────────────────────────────────────────────────────

/** The account's voices (one page of up to 100), optionally searched by name, labels or category. */
export async function voices(args, ctx, io = { ...DEFAULT_IO, budgetMs: READ_BUDGET_MS }) {
  const search = optionalText(args?.search, "search", MAX_SEARCH);
  const query = new URLSearchParams({ page_size: String(VOICES_PAGE), include_total_count: "false" });
  if (search) query.set("search", search);
  const call = await plan(ctx, io, "GET", `/v2/voices?${query}`);
  const answer = await jsonOf(await request(call, io), call);
  const list = Array.isArray(answer?.voices) ? answer.voices : [];
  return {
    voices: list.slice(0, VOICES_PAGE).map((v) => ({
      voice: v?.voice_id,
      name: v?.name,
      category: v?.category,
      labels: v?.labels,
    })),
    more: answer?.has_more === true,
  };
}

/** One voice line through the API, delivered into the game. */
export async function speak(args, ctx, io = DEFAULT_IO) {
  const line = text(args?.text, "text", MAX_TEXT);
  const name = gameName(args?.name);
  const voice = voiceId(args?.voice);
  const model = voiceModel(args?.model);
  const call = await plan(ctx, io, "POST", `/v1/text-to-speech/${voice}?output_format=${OUTPUT_FORMAT}`, {
    text: line,
    model_id: model,
  });
  const audio = await audioOf(await request(call, io), call);
  const record = { source: "ElevenLabs API, text to speech", voice, model, format: OUTPUT_FORMAT, text: line };
  return deliver(ctx, name, record, audio);
}

/** The sound-generation body for checked arguments: the looping model only for a loop. */
function soundBody(args) {
  const prompt = text(args?.text, "text", MAX_PROMPT);
  const seconds = optionalNumber(args?.seconds, "seconds", MIN_SECONDS, MAX_SECONDS);
  const influence = optionalNumber(args?.influence, "influence", 0, 1);
  if (args?.loop !== undefined && typeof args.loop !== "boolean")
    throw failure(Failure.BadArgs, "loop must be true or false.");
  const loop = args?.loop === true;
  const body = { text: prompt, model_id: loop ? LOOP_SOUND_MODEL : SOUND_MODEL };
  if (seconds !== undefined) body.duration_seconds = seconds;
  if (influence !== undefined) body.prompt_influence = influence;
  if (loop) body.loop = true;
  return body;
}

/** One sound effect through the API, delivered into the game. */
export async function soundEffect(args, ctx, io = DEFAULT_IO) {
  const body = soundBody(args);
  const name = gameName(args?.name);
  const call = await plan(ctx, io, "POST", `/v1/sound-generation?output_format=${OUTPUT_FORMAT}`, body);
  const audio = await audioOf(await request(call, io), call);
  const record = {
    source: "ElevenLabs API, sound effects",
    model: body.model_id,
    format: OUTPUT_FORMAT,
    text: body.text,
    loop: body.loop === true,
  };
  return deliver(ctx, name, record, audio);
}

// ── The browser way: Downloads ──────────────────────────────────────────────────────────────────

/** The person's own Downloads folder, where Chrome saves what the site's Download button gives. */
async function downloadsFolder(home = userInfo().homedir) {
  return realpath(path.join(home, "Downloads"));
}

/** Newest first: the fresh audio files in Downloads, so the agent can name the one it just saved. */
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

/** A Downloads name the agent gave: plain, no device, a known audio extension. */
function downloadName(value) {
  const plain = typeof value === "string" && DOWNLOAD_NAME.test(value) && !WINDOWS_DEVICE.test(value);
  if (!plain) throw failure(Failure.BadFile, "file must be the plain name of an .mp3, .wav or .ogg in Downloads.");
  return value;
}

/** A file's checks before it is read: a real file there (no link), fresh, small enough. */
async function checkedDownload(name, home) {
  const folder = await downloadsFolder(home);
  const file = path.join(folder, name);
  const stats = await lstat(file).catch(() => null);
  if (!stats?.isFile())
    throw failure(
      Failure.NotFound,
      `${name} is not a file in Downloads. Call elevenlabs__downloads to see what is there.`,
    );
  if (path.dirname(await realpath(file)) !== folder)
    throw failure(Failure.BadFile, "That file is not in the Downloads folder itself.");
  if (Date.now() - stats.mtimeMs > DOWNLOAD_FRESH_MS)
    throw failure(Failure.Stale, "That file was not saved in the last two hours.");
  if (stats.size > MAX_AUDIO_BYTES) throw failure(Failure.TooLarge, `The file is over ${MAX_AUDIO_BYTES} bytes.`);
  return { file, stats };
}

/**
 * One fresh audio file from Downloads, read through one open handle that is the file checked (same
 * identity, still small enough), so a swap after the checks cannot change what is read.
 */
async function downloadedBytes(name, home) {
  const { file, stats } = await checkedDownload(name, home);
  const handle = await open(file, "r");
  try {
    const opened = await handle.stat();
    const same = opened.isFile() && opened.ino === stats.ino && opened.dev === stats.dev;
    if (!same) throw failure(Failure.BadFile, "That file changed while it was being read.");
    if (opened.size > MAX_AUDIO_BYTES) throw failure(Failure.TooLarge, `The file is over ${MAX_AUDIO_BYTES} bytes.`);
    const bytes = await handle.readFile();
    if (bytes.length > MAX_AUDIO_BYTES) throw failure(Failure.TooLarge, `The file is over ${MAX_AUDIO_BYTES} bytes.`);
    return bytes;
  } finally {
    await handle.close();
  }
}

/** One fresh audio file from Downloads, delivered into the game when its bytes are the audio its name says. */
export async function importDownload(args, ctx, home) {
  const file = downloadName(args?.file);
  if (!plainBase(args?.name))
    throw failure(Failure.BadName, "name must be a plain file name without an extension, such as boss_laugh.");
  if (!KINDS.has(args?.kind)) throw failure(Failure.BadKind, "kind must be voice, sound-effect or music.");
  const prompt = optionalText(args?.prompt, "prompt", MAX_PROMPT);
  const ext = path.extname(file).toLowerCase();
  const bytes = await downloadedBytes(file, home);
  if (audioFormat(bytes) !== ext.slice(1))
    throw failure(Failure.NotAudio, `${file} is not ${ext.slice(1).toUpperCase()} audio inside.`);
  const record = {
    source: "elevenlabs.io web app, saved with its Download button",
    kind: args.kind,
    prompt,
    downloaded: file,
  };
  return deliver(ctx, `${args.name}${ext}`, record, bytes);
}

// ── The key ─────────────────────────────────────────────────────────────────────────────────────

/** Whether a session key is unlocked now, as the panel shows it. */
async function keyState(ctx) {
  return { connected: Boolean(await ctx.host("credentials.session")) };
}

/**
 * Whether ElevenLabs takes `key`. A key it does not know answers 401 `invalid_api_key`; a real key
 * limited to other endpoints answers 403 `insufficient_permissions` (formerly 401 with the status
 * `missing_permissions`) and is kept.
 */
async function keyAccepted(key, io) {
  const call = {
    key,
    method: "GET",
    route: `/v2/voices?page_size=1&include_total_count=false`,
    idempotent: true,
    window: deadline(null, io),
  };
  try {
    const response = await request(call, io);
    discard(response);
    return true;
  } catch (error) {
    if (error.code === Failure.NoPermission) return true;
    if (error.code === Failure.KeyRefused) return error.remote === RemoteCode.MissingPermissions;
    throw error;
  }
}

/** The panel's Save: the key is checked with ElevenLabs before it is kept. */
export async function connect(args, ctx, io = { ...DEFAULT_IO, budgetMs: READ_BUDGET_MS }) {
  const key = typeof args?.key === "string" ? args.key.trim() : "";
  if (!API_KEY.test(key)) throw failure(Failure.BadKey, "That does not look like an ElevenLabs API key.");
  if (!(await keyAccepted(key, io))) throw failure(Failure.KeyRefused, "ElevenLabs refused this key.");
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
      "Save this ElevenLabs API key in Genex's protected storage on this computer? Agents can then spend your ElevenLabs credits, each call after you allow it.",
    detail: `Key: ${shown}`,
  };
}

/** The panel's Browser section: built beside this backend from one source (scripts/build-plugins.mjs). */
async function browser(name, ctx) {
  const { browserAction } = await import("./browser-check.mjs");
  return browserAction(name, SITE, ctx);
}

/** The agent's tools, by name. */
const TOOLS = {
  voices: (args, ctx) => voices(args, ctx),
  speak: (args, ctx) => speak(args, ctx),
  "sound-effect": (args, ctx) => soundEffect(args, ctx),
  downloads: () => recentDownloads(),
  "import-download": (args, ctx) => importDownload(args, ctx),
};

/** The panel's actions, by name. */
const ACTIONS = {
  connect: (args, ctx) => connect(args, ctx),
  unlock: async (_args, ctx) => {
    await ctx.host("credentials.read");
    return keyState(ctx);
  },
  disconnect: async (_args, ctx) => {
    await ctx.host("credentials.clear");
    return { connected: false };
  },
  "key-state": (_args, ctx) => keyState(ctx),
  "browser-state": (_args, ctx) => browser("browser-state", ctx),
  "check-browser": (_args, ctx) => browser("check-browser", ctx),
};

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (!Object.hasOwn(TOOLS, name)) throw failure(Failure.UnknownTool, `No tool named ${name}.`);
    return TOOLS[name](args ?? {}, ctx);
  },
  async action(name, args, ctx) {
    if (!Object.hasOwn(ACTIONS, name)) throw failure(Failure.UnknownAction, `No action named ${name}.`);
    return ACTIONS[name](args ?? {}, ctx);
  },
  review: async (name, args) => review(name, args),
});
