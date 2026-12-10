// ElevenLabs: voice lines and sound effects for the game, two ways. With the person's API key
// (saved through the plugin's panel, the `connect` action) the backend calls ElevenLabs' API itself.
// Without one the agent makes the sound in the person's own signed-in Chrome on elevenlabs.io
// (skills/elevenlabs/SKILL.md), presses the site's Download button, and `import-download` brings
// the file from the Downloads folder into the game. Either way the file arrives with provenance.json.
import { createHash, randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

const API = "https://api.elevenlabs.io";
/** The audio every API call asks for: MP3, which Godot imports as it is. */
const OUTPUT_FORMAT = "mp3_44100_128";
const DEFAULT_VOICE_MODEL = "eleven_multilingual_v2";
const VOICE_MODELS = new Set([
  "eleven_multilingual_v2",
  "eleven_v3",
  "eleven_v4",
  "eleven_flash_v2_5",
  "eleven_turbo_v2_5",
]);
const SOUND_MODEL = "eleven_text_to_sound_v2";
/** The longest text one call takes (ElevenLabs' own limit is higher; this keeps credits in sight). */
const MAX_TEXT = 5000;
const MAX_PROMPT = 2000;
/** A sound effect's length, as ElevenLabs takes it. */
const MIN_SECONDS = 0.5;
const MAX_SECONDS = 30;
/** The largest audio file taken, from the API or the Downloads folder. */
const MAX_BYTES = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
const KEY_CHECK_TIMEOUT_MS = 30 * 1000;
/** A downloaded file is taken only while it is this fresh: an old one is not what the agent just made. */
const DOWNLOAD_FRESH_MS = 2 * 60 * 60 * 1000;
/** A file name the game gets: one plain part. */
const GAME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.mp3$/;
/** A name in the Downloads folder: no folders, a known audio extension. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a downloaded file's name refuses every control character on purpose.
const DOWNLOAD_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.(mp3|wav|ogg)$/i;
const VOICE_ID = /^[A-Za-z0-9]{8,40}$/;
const API_KEY = /^[A-Za-z0-9_-]{16,200}$/;
/** The Browser panel's check: the app's home, which sends a signed-out visitor to /app/sign-in. */
const SITE = { url: "https://elevenlabs.io/app/home", signedOut: /^\/app\/(sign-in|sign-up)(\/|$)/ };
const KINDS = new Set(["voice", "sound-effect", "music"]);
const TERMS =
  "ElevenLabs Terms of Use: free-plan output is for non-commercial use with attribution to ElevenLabs; a paid plan grants commercial use. Check the plan the account was on when this was made.";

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
      "No ElevenLabs API key is unlocked. Ask the person to save one on the ElevenLabs plugin's page, or make the sound in their browser instead (see the elevenlabs skill).",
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
    throw failure("bad-name", "name must be one plain file name ending in .mp3, such as jump.mp3.");
  return name;
}

/** One API request with the key; an error answer becomes a refusal naming ElevenLabs' own words. */
async function call(ctx, method, route, body) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${API}${route}`, {
    method,
    headers: { "xi-api-key": await apiKey(ctx), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "error",
    signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
  });
  if (response.ok) return response;
  const detail = (await response.text().catch(() => "")).slice(0, 400);
  if (response.status === 401) throw failure("key-refused", `ElevenLabs refused the API key: ${detail}`);
  throw failure("api-error", `ElevenLabs answered ${response.status}: ${detail}`);
}

/** The audio of an answer, bounded. */
async function audioOf(response) {
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) throw failure("empty", "ElevenLabs answered no audio.");
  if (bytes.length > MAX_BYTES) throw failure("too-large", `The audio is over ${MAX_BYTES} bytes.`);
  return bytes;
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
    const sha256 = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    const provenance = { ...record, file: name, sha256, madeAt: new Date().toISOString(), terms: TERMS };
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, sha256 };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function voices(ctx) {
  const answer = await (await call(ctx, "GET", "/v1/voices")).json();
  return (answer.voices ?? []).slice(0, 100).map((v) => ({
    voice: v.voice_id,
    name: v.name,
    category: v.category,
    labels: v.labels,
  }));
}

/** One voice line through the API, delivered into the game. */
export async function speak(args, ctx) {
  const line = text(args.text, "text", MAX_TEXT);
  const name = gameName(args.name);
  const voice = String(args.voice ?? "");
  if (!VOICE_ID.test(voice)) throw failure("bad-voice", "voice must be a voice id from elevenlabs__voices.");
  const model = VOICE_MODELS.has(args.model) ? args.model : DEFAULT_VOICE_MODEL;
  const route = `/v1/text-to-speech/${voice}?output_format=${OUTPUT_FORMAT}`;
  const audio = await audioOf(await call(ctx, "POST", route, { text: line, model_id: model }));
  const record = { source: "ElevenLabs API, text to speech", voice, model, text: line };
  return deliver(ctx, name, record, (file) => writeFile(file, audio));
}

/** One sound effect through the API, delivered into the game. */
export async function soundEffect(args, ctx) {
  const prompt = text(args.text, "text", MAX_PROMPT);
  const name = gameName(args.name);
  const body = { text: prompt, model_id: SOUND_MODEL };
  if (args.seconds !== undefined) {
    const seconds = Number(args.seconds);
    if (!(seconds >= MIN_SECONDS && seconds <= MAX_SECONDS))
      throw failure("bad-args", `seconds must be between ${MIN_SECONDS} and ${MAX_SECONDS}.`);
    body.duration_seconds = seconds;
  }
  if (args.loop === true) body.loop = true;
  if (args.influence !== undefined) {
    const influence = Number(args.influence);
    if (!(influence >= 0 && influence <= 1)) throw failure("bad-args", "influence must be between 0 and 1.");
    body.prompt_influence = influence;
  }
  const route = `/v1/sound-generation?output_format=${OUTPUT_FORMAT}`;
  const audio = await audioOf(await call(ctx, "POST", route, body));
  const record = {
    source: "ElevenLabs API, sound effects",
    model: SOUND_MODEL,
    text: prompt,
    loop: body.loop === true,
  };
  return deliver(ctx, name, record, (file) => writeFile(file, audio));
}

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
    .slice(0, 20)
    .map(({ file, bytes, at }) => ({ file, bytes, savedAt: new Date(at).toISOString() }));
}

/** One fresh audio file from Downloads, checked: a plain name, a real file there (no link), small enough. */
async function downloadedFile(name, home) {
  if (!DOWNLOAD_NAME.test(name))
    throw failure("bad-file", "file must be the plain name of an .mp3, .wav or .ogg in Downloads.");
  const folder = await downloadsFolder(home);
  const file = path.join(folder, name);
  const stats = await lstat(file).catch(() => null);
  if (!stats?.isFile())
    throw failure("not-found", `${name} is not a file in Downloads. Call elevenlabs__downloads to see what is there.`);
  if (path.dirname(await realpath(file)) !== folder)
    throw failure("bad-file", "That file is not in the Downloads folder itself.");
  if (Date.now() - stats.mtimeMs > DOWNLOAD_FRESH_MS)
    throw failure("stale", "That file was not saved in the last two hours.");
  if (stats.size > MAX_BYTES) throw failure("too-large", `The file is over ${MAX_BYTES} bytes.`);
  return file;
}

/** One fresh audio file from Downloads, delivered into the game. */
export async function importDownload(args, ctx, home) {
  const from = await downloadedFile(String(args.file ?? ""), home);
  const ext = path.extname(from).toLowerCase();
  const base = String(args.name ?? "");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(base))
    throw failure("bad-name", "name must be a plain file name without an extension, such as boss_laugh.");
  const kind = KINDS.has(args.kind) ? args.kind : "sound-effect";
  const prompt = typeof args.prompt === "string" ? args.prompt.slice(0, MAX_PROMPT) : null;
  const record = {
    source: "elevenlabs.io web app, saved with its Download button",
    kind,
    prompt,
    downloaded: path.basename(from),
  };
  return deliver(ctx, `${base}${ext}`, record, (file) => copyFile(from, file));
}

/** Whether a session key is unlocked now, as the panel shows it. */
async function keyState(ctx) {
  return { connected: Boolean(await ctx.host("credentials.session")) };
}

/**
 * Whether ElevenLabs takes `key`. A key it does not know answers 401 `invalid_api_key`; a real key
 * limited to some endpoints answers 401 `missing_permissions` for the one asked, and is kept.
 */
async function keyAccepted(key) {
  const response = await fetch(`${API}/v1/voices`, {
    headers: { "xi-api-key": key },
    redirect: "error",
    signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
  });
  if (response.ok) return true;
  const status = await response
    .json()
    .then((body) => body?.detail?.status)
    .catch(() => undefined);
  if (response.status === 401) return status === "missing_permissions";
  throw failure("api-error", `ElevenLabs answered ${response.status} while checking the key.`);
}

/** The panel's Save: the key is checked with ElevenLabs before it is kept. */
export async function connect(args, ctx) {
  const key = String(args.key ?? "").trim();
  if (!API_KEY.test(key)) throw failure("bad-key", "That does not look like an ElevenLabs API key.");
  if (!(await keyAccepted(key))) throw failure("key-refused", "ElevenLabs refused this key.");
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
      "Save this ElevenLabs API key in Genex's protected storage on this computer? Agents can then spend your ElevenLabs credits, each call after you allow it.",
    detail: `Key: ${shown}`,
  };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "voices") return voices(ctx);
    if (name === "speak") return speak(args, ctx);
    if (name === "sound-effect") return soundEffect(args, ctx);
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
