// Mixamo: Adobe's free humanoid characters and animations for the game. Mixamo has no public API,
// so the agent works on mixamo.com in the person's own signed-in Chrome (skills/mixamo/SKILL.md):
// it picks a character or uploads the game's own humanoid for the auto-rigger, picks animations,
// and presses the site's Download button. `import-download` then brings each FBX from the Downloads
// folder into the game with provenance.json. Facts on use are from Adobe's Mixamo FAQ
// (helpx.adobe.com/creative-cloud/faq/mixamo-faq.html, last updated 2021-09-14): free with an Adobe
// ID, royalty free in personal, commercial and non-profit projects, video games named.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

/** The largest FBX taken from Downloads: a skinned character with textures is tens of MB. */
const MAX_BYTES = 200 * 1024 * 1024;
/** A downloaded file is taken only while it is this fresh: an old one is not what the agent just saved. */
const DOWNLOAD_FRESH_MS = 2 * 60 * 60 * 1000;
const MAX_LISTED_DOWNLOADS = 20;
const MAX_TEXT = 200;
/** A binary FBX begins with this; Mixamo saves binary FBX. An ASCII FBX begins with "; FBX". */
const FBX_BINARY_MAGIC = Buffer.from("Kaydara FBX Binary  \0", "latin1");
const FBX_TEXT_MAGIC = "; FBX";
const FBX_HEAD_BYTES = FBX_BINARY_MAGIC.length;
/** A name in the Downloads folder: no folders, an FBX. Mixamo's names hold spaces, @ and brackets. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a downloaded file's name refuses every control character on purpose.
const DOWNLOAD_NAME = /^[^\\/:*?"<>|\u0000-\u001f]{1,200}\.fbx$/i;
/** A name in the game: one plain part, without extension. */
const GAME_BASE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Names Windows keeps for devices, whatever their extension: such a file cannot be made. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i;
/** What a downloaded FBX holds, as the agent chose it on Mixamo's Download dialog. */
const FileKind = Object.freeze({
  /** A character with its skin (Download: With Skin), its T-pose or one animation on it. */
  Character: "character",
  /** An animation without the character's skin (Download: Without Skin), only the skeleton's motion. */
  Animation: "animation",
});
const KINDS = new Set(Object.values(FileKind));
/**
 * The Browser panel's check. Mixamo is one page whose views are in the URL's #fragment, so no path
 * means signed out. Its top bar tells (seen 2026-12-15, both ways): signed in it holds the account's
 * menu, signed out plain Log in and Sign up links. Neither mark is text, which Chrome may translate.
 * Someone whose sign-in ran out may be sent to Adobe's sign-in page instead.
 */
const SITE = {
  url: "https://www.mixamo.com/#/",
  signedOut: null,
  signInHosts: ["auth.services.adobe.com"],
  marks: { signedIn: ".navbar-right .fa-user", signedOut: ".navbar-right > li:not(.dropdown) > a" },
};
const TERMS =
  "Downloaded from Adobe Mixamo with the person's Adobe ID. Adobe's Mixamo FAQ: characters and animations may be used royalty free in personal, commercial and non-profit projects, including video games. It grants no right to share or sell the files on their own: keep the raw FBX out of public repositories and asset packs.";
/** The error codes the agent reads; Studio counts them. */
const Code = Object.freeze({
  BadArgs: "bad-args",
  BadName: "bad-name",
  BadFile: "bad-file",
  BadKind: "bad-kind",
  NotFound: "not-found",
  Stale: "stale",
  TooLarge: "too-large",
  NotFbx: "not-fbx",
  Changed: "changed",
  UnknownTool: "unknown-tool",
  UnknownAction: "unknown-action",
});
/** The arguments each tool takes; anything else is refused. */
const FIELDS = Object.freeze({
  downloads: [],
  importDownload: ["file", "name", "kind", "motion", "character"],
});

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

// ---- Arguments ---------------------------------------------------------------------------------

/** The arguments as a plain object holding only `allowed` fields. */
function fields(args, allowed) {
  if (typeof args !== "object" || args === null || Array.isArray(args))
    throw failure(Code.BadArgs, "The arguments must be an object.");
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length)
    throw failure(Code.BadArgs, `Unknown argument ${unknown[0]}; this tool takes ${allowed.join(", ") || "nothing"}.`);
  return args;
}

/** An optional short text, trimmed; null when absent or empty. */
function optionalText(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw failure(Code.BadArgs, `${field} must be text.`);
  const s = value.trim();
  if (s.length > MAX_TEXT) throw failure(Code.BadArgs, `${field} is longer than ${MAX_TEXT} characters.`);
  return s || null;
}

function gameBase(value) {
  const base = typeof value === "string" ? value : "";
  if (!GAME_BASE.test(base) || WINDOWS_DEVICE.test(base))
    throw failure(Code.BadName, "name must be a plain file name without an extension, such as hero_run.");
  return base;
}

function fileKind(value) {
  if (typeof value !== "string" || !KINDS.has(value))
    throw failure(Code.BadKind, `kind must be ${[...KINDS].join(" or ")}: what was chosen as Skin on Download.`);
  return value;
}

// ---- Downloads ---------------------------------------------------------------------------------

/** The person's own Downloads folder, where Chrome saves what Mixamo's Download button gives. */
async function downloadsFolder(home = userInfo().homedir) {
  return realpath(path.join(home, "Downloads"));
}

/** Newest first: the fresh FBX files in Downloads, so the agent can name the one it just saved. */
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

/** One fresh FBX from Downloads, checked: a plain name, a real file there (no link), small enough. */
async function downloadedFile(name, home) {
  if (typeof name !== "string" || !DOWNLOAD_NAME.test(name) || name.startsWith("."))
    throw failure(Code.BadFile, "file must be the plain name of an .fbx in Downloads, as mixamo__downloads lists it.");
  const folder = await downloadsFolder(home);
  const file = path.join(folder, name);
  const stats = await lstat(file).catch(() => null);
  if (!stats?.isFile())
    throw failure(Code.NotFound, `${name} is not a file in Downloads. Call mixamo__downloads to see what is there.`);
  if (path.dirname(await realpath(file)) !== folder)
    throw failure(Code.BadFile, "That file is not in the Downloads folder itself.");
  if (Date.now() - stats.mtimeMs > DOWNLOAD_FRESH_MS)
    throw failure(Code.Stale, "That file was not saved in the last two hours.");
  if (stats.size > MAX_BYTES) throw failure(Code.TooLarge, `The file is over ${MAX_BYTES} bytes.`);
  return { file, stats };
}

/** Whether `head` begins an FBX file, binary or ASCII. */
function isFbx(head) {
  const binary = head.length >= FBX_HEAD_BYTES && head.subarray(0, FBX_HEAD_BYTES).equals(FBX_BINARY_MAGIC);
  return binary || head.toString("latin1").startsWith(FBX_TEXT_MAGIC);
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
 * Copy the checked file through one open handle, refusing it if what was opened is not the file
 * that was checked (a link swapped in between) or is not an FBX: the copy never follows a path twice.
 */
async function copyChecked({ file, stats }, to) {
  const handle = await open(file, "r");
  try {
    const opened = await handle.stat();
    const same = opened.isFile() && opened.ino === stats.ino && opened.dev === stats.dev;
    if (!same) throw failure(Code.Changed, "That file changed while it was being read.");
    const head = Buffer.alloc(FBX_HEAD_BYTES);
    const { bytesRead } = await handle.read(head, 0, FBX_HEAD_BYTES, 0);
    if (!isFbx(head.subarray(0, bytesRead))) throw failure(Code.NotFbx, "That file is not an FBX.");
    await streamTo(handle.createReadStream({ start: 0, autoClose: false }), to);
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
 * Stage the file into a fresh folder beside provenance.json, deliver it into the game, and clean up.
 * It is written under a `.part` name and takes its own only once it is complete and checked.
 */
async function deliver(ctx, name, record, write) {
  const jobId = randomUUID();
  const staging = path.join(await ctx.host("storage.root"), "staging", jobId);
  await mkdir(staging, { recursive: true });
  try {
    const part = path.join(staging, `${name}.part`);
    await write(part);
    const { size: bytes } = await lstat(part);
    const file = path.join(staging, name);
    await rename(part, file);
    const sha256 = await sha256Of(file);
    const provenance = { ...record, file: name, bytes, sha256, madeAt: new Date().toISOString(), terms: TERMS };
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, sha256, bytes };
  } finally {
    // Delivered or refused, nothing of this file stays in the plugin's storage.
    await rm(staging, { recursive: true, force: true });
  }
}

/** One fresh FBX from Downloads, delivered into the game under its own name. */
export async function importDownload(args, ctx, home) {
  fields(args, FIELDS.importDownload);
  const base = gameBase(args.name);
  const kind = fileKind(args.kind);
  const motion = optionalText(args.motion, "motion");
  const character = optionalText(args.character, "character");
  const from = await downloadedFile(args.file, home);
  const record = {
    source: "Adobe Mixamo (mixamo.com), saved with its Download button",
    kind,
    motion,
    character,
    downloaded: path.basename(from.file),
  };
  const delivered = await deliver(ctx, `${base}.fbx`, record, (file) => copyChecked(from, file));
  return { ...delivered, kind };
}

// ---- Activation --------------------------------------------------------------------------------

const TOOLS = {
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
  async action(name, _args, ctx) {
    if (name === "browser-state" || name === "check-browser") {
      // Built beside this backend from one source (scripts/build-plugins.mjs).
      const { browserAction } = await import("./browser-check.mjs");
      return browserAction(name, SITE, ctx);
    }
    throw failure(Code.UnknownAction, `No action named ${name}.`);
  },
});
