// Free assets: Poly Haven's CC0 models, textures and skies (api.polyhaven.com, no key), searched by
// kind and words, most downloaded first, and brought into the game with a LICENSE.txt naming the
// authors and a provenance.json (each file's address, size and sha256). Agents use the tools; the
// person uses the panel, whose pictures this backend fetches and hands over as data URLs (a panel
// can load nothing from the network itself).
//
// Every address fetched here is built from fixed hosts. A file the library lists is taken only from
// its download host over https, under a plain relative name of a kind Genex knows, and is checked
// against the listing's size and md5 and its own first bytes. Every file is read into the plugin's
// own storage before any reaches the game, and `assets.deliver` copies the finished folder in.
// Poly Haven's API terms (ToS.md in its Public-API repository on GitHub): a User-Agent
// naming the software, and the person told where the content comes from (the panel says so).
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const API = "https://api.polyhaven.com";
const DOWNLOAD_HOST = "dl.polyhaven.org";
const THUMB_HOST = "cdn.polyhaven.com";
/** Poly Haven's API terms: a unique User-Agent that names the software asking. */
const USER_AGENT = "GenexPlus-FreeAssets/0.2.0 (desktop game studio)";
const LICENSE_NAME = "CC0";
const LICENSE_SPDX = "CC0-1.0";
/** Poly Haven caches its lists for 12 hours; so does this. */
const LIST_TTL_MS = 12 * 60 * 60 * 1000;
/** One request's longest wait: a list or answer, a picture, one file. */
const REQUEST_TIMEOUT_MS = 30 * 1000;
const THUMB_TIMEOUT_MS = 15 * 1000;
const DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;
/**
 * The whole of one call, lists and downloads together, under the host's deadline for it: the add
 * tool declares `timeoutMs` 540 s, any other call (search, the panel's actions) ends at 190 s.
 * Leaves room for the delivery, so a slow library ends in a refusal, never a killed call.
 */
const TOOL_ADD_BUDGET_MS = 480 * 1000;
const CALL_BUDGET_MS = 170 * 1000;
/** Tries of one idempotent request, the first pause between them (doubling), and the longest Retry-After honoured. */
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 1000;
const RETRY_AFTER_MAX_MS = 20 * 1000;
/** The answers worth asking again: the library is busy, overloaded or between deploys. */
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** The largest list answer, picture, single file, glTF document and one Add's files together. */
const LIST_MAX_BYTES = 32 * 1024 * 1024;
const THUMB_MAX_BYTES = 512 * 1024;
const FILE_MAX_BYTES = 200 * 1024 * 1024;
const GLTF_MAX_BYTES = 8 * 1024 * 1024;
const ADD_MAX_BYTES = 600 * 1024 * 1024;
/** The most files one asset brings, and the longest name one may have in its folder (Windows paths stay under 260). */
const ADD_MAX_FILES = 40;
const NAME_MAX_CHARS = 120;
/** How many first bytes of a file its kind is checked by. */
const HEAD_BYTES = 16;
/** The panel's pictures: their size in pixels, how many are fetched at once, and how many are kept. */
const THUMB_PX = 192;
const THUMB_PARALLEL = 6;
const THUMB_CACHE_MAX = 400;
/** The most one search answers, what an agent's search answers by default, and the longest words taken. */
const SEARCH_MAX = 60;
const TOOL_SEARCH_DEFAULT = 20;
const QUERY_MAX = 120;
/** The panel's page of results. */
const PANEL_PAGE = 24;
/** The resolutions a game may take, the lightest first; the default suits any game. */
const RESOLUTIONS = ["1k", "2k", "4k"];
const DEFAULT_RESOLUTION = "1k";
/** Poly Haven ids, some in mixed case (Camera_01). */
const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
/** One part of a file's name in its folder: plain, starting and ending with a letter or digit. */
const NAME_PART = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,118}[A-Za-z0-9])?$/;
/** The most parts a name has (`textures/x.jpg` has two). */
const NAME_MAX_PARTS = 4;
/** Names Windows keeps for its devices, with or without an extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
const MD5_HEX = /^[0-9a-f]{32}$/;
/** A staging folder older than this was left by an Add that was killed: no Add runs this long. */
const STAGING_STALE_MS = 60 * 60 * 1000;
/** The files Genex writes beside an asset's own. */
const LICENSE_FILE = "LICENSE.txt";
const PROVENANCE_FILE = "provenance.json";
/** The texture maps a game material needs, by Poly Haven's names. */
const TEXTURE_MAPS = ["Diffuse", "nor_gl", "Rough", "AO", "arm", "Displacement"];

/** The codes a refusal carries, which the panel and agents tell apart. */
export const FreeAssetsFailure = {
  BadId: "bad-id",
  BadKind: "bad-kind",
  BadResolution: "bad-resolution",
  BadQuery: "bad-query",
  BadLimit: "bad-limit",
  BadOffset: "bad-offset",
  NotFound: "not-found",
  LibraryError: "library-error",
  Unreachable: "unreachable",
  TooSlow: "too-slow",
  TooLarge: "too-large",
  NoFiles: "no-files",
  Refused: "refused",
  Corrupt: "corrupt",
  Cancelled: "cancelled",
  StorageError: "storage-error",
  UnknownTool: "unknown-tool",
  UnknownAction: "unknown-action",
};

/** How waiting for an earlier Add of the same asset ended. */
const Turn = { Mine: "mine", Late: "late", Stopped: "stopped" };

/** The kinds of asset, by the names tools and the panel use. */
const Kind = { Model: "model", Texture: "texture", Hdri: "hdri" };
const KINDS = Object.values(Kind);
/** Poly Haven's list name for each kind, and the kind of each type number it answers. */
const TYPE_OF = { [Kind.Hdri]: "hdris", [Kind.Texture]: "textures", [Kind.Model]: "models" };
const KIND_OF_TYPE = { 0: Kind.Hdri, 1: Kind.Texture, 2: Kind.Model };

/** Whether a file's first bytes start with `magic`. */
const startsWith = (head, magic) => head.subarray(0, magic.length).equals(magic);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RIFF_MAGIC = Buffer.from("RIFF");
const WEBP_MAGIC = Buffer.from("WEBP");
/**
 * The kinds of file an asset may bring, by extension, each with the check of its first bytes. A
 * glTF document is also read whole (`checkGltf`); a .bin buffer has no mark of its own.
 */
const FILE_KINDS = {
  gltf: (head) => head.toString("utf8").trimStart().startsWith("{"),
  bin: () => true,
  jpg: (head) => startsWith(head, JPEG_MAGIC),
  jpeg: (head) => startsWith(head, JPEG_MAGIC),
  png: (head) => startsWith(head, PNG_MAGIC),
  hdr: (head) => /^#\?(RADIANCE|RGBE)/.test(head.toString("latin1")),
};

const pageUrl = (id) => `https://polyhaven.com/a/${id}`;
const thumbUrl = (id) =>
  `https://${THUMB_HOST}/asset_img/thumbs/${encodeURIComponent(id)}.png?width=${THUMB_PX}&height=${THUMB_PX}`;

/** An Error with a code the panel and agents can tell apart; `retry` marks one worth asking again. */
function failure(code, message, retry) {
  return Object.assign(new Error(message), { code }, retry ? { retry } : {});
}

const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/** The milliseconds a refusal's Retry-After asks for (seconds or a date), within RETRY_AFTER_MAX_MS. */
function retryAfterMs(header, nowMs) {
  if (!header) return undefined;
  const seconds = Number(header);
  const asked = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - nowMs;
  if (!Number.isFinite(asked)) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, asked));
}

/**
 * Run `attempt` (one request and its reading) up to RETRY_ATTEMPTS times while the call's time
 * lasts, pausing between tries as the library asks or doubling from RETRY_BASE_MS. Only a refusal
 * marked `retry`, a lost connection or a request's own timeout is tried again.
 */
async function withRetries(io, limits, attempt, attempts = RETRY_ATTEMPTS) {
  for (let tries = 1; ; tries++) {
    const left = limits.until - io.now();
    if (left <= 0)
      throw failure(FreeAssetsFailure.TooSlow, "Poly Haven was too slow; try again or a lower resolution.");
    const timeout = AbortSignal.timeout(Math.min(limits.timeoutMs, left));
    const signal = limits.signal ? AbortSignal.any([limits.signal, timeout]) : timeout;
    try {
      const done = await attempt(signal);
      throwIfCancelled(limits);
      return done;
    } catch (error) {
      throwIfCancelled(limits);
      const typed = typedFailure(error);
      if (!typed.retry || tries >= attempts) throw typed;
      await pause(io, limits, typed.retry.afterMs ?? RETRY_BASE_MS * 2 ** (tries - 1));
    }
  }
}

function throwIfCancelled(limits) {
  if (limits.signal?.aborted) throw failure(FreeAssetsFailure.Cancelled, "The call was cancelled.");
}

/**
 * A thrown error as one of this plugin's refusals. A file the disk refuses (Node names its system
 * call) is not the library's fault and no download fixes it; a lost connection or a timeout is
 * worth one more try.
 */
function typedFailure(error) {
  if (typeof error?.code === "string" && Object.values(FreeAssetsFailure).includes(error.code)) return error;
  if (typeof error?.syscall === "string")
    return failure(
      FreeAssetsFailure.StorageError,
      `Genex could not write the asset in its own storage (${error.code}).`,
    );
  if (error?.name === "TimeoutError")
    return failure(FreeAssetsFailure.TooSlow, "Poly Haven did not answer in time.", { afterMs: undefined });
  return failure(FreeAssetsFailure.Unreachable, "Poly Haven could not be reached.", { afterMs: undefined });
}

/** Wait `ms` before the next try, unless the call's time or the call itself ends first. */
async function pause(io, limits, ms) {
  if (io.now() + ms >= limits.until)
    throw failure(FreeAssetsFailure.TooSlow, "Poly Haven is busy and the call's time ran out; try again later.");
  await io.wait(ms, undefined, limits.signal ? { signal: limits.signal } : undefined).catch(() => undefined);
  throwIfCancelled(limits);
}

/** One request's answer, refused unless it is a 200 with a body; a busy answer is marked worth a retry. */
async function answered(io, url, signal) {
  const response = await io.fetch(url, { headers: { "user-agent": USER_AGENT }, redirect: "error", signal });
  if (response.ok && response.body) return response;
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 404) throw failure(FreeAssetsFailure.NotFound, "Poly Haven has no such asset or file.");
  const retry = RETRY_STATUSES.has(response.status)
    ? { afterMs: retryAfterMs(response.headers.get("retry-after"), io.now()) }
    : undefined;
  throw failure(FreeAssetsFailure.LibraryError, `Poly Haven answered ${response.status}.`, retry);
}

/** A stream's bytes, refused past `maxBytes` without reading on. */
async function readCapped(body, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw failure(FreeAssetsFailure.TooLarge, "Poly Haven sent more than Genex takes.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The bytes at `url`, tried again while the call's time lasts. */
function getBytes(io, url, limits, maxBytes) {
  return withRetries(io, limits, async (signal) => readCapped((await answered(io, url, signal)).body, maxBytes));
}

/** The JSON at `url`; an answer that is not JSON is the library's fault, not a crash. */
async function getJson(io, url, limits) {
  const bytes = await getBytes(io, url, { ...limits, timeoutMs: REQUEST_TIMEOUT_MS }, LIST_MAX_BYTES);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw failure(FreeAssetsFailure.LibraryError, "Poly Haven sent an answer Genex could not read.");
  }
}

/** A listed asset as tools and the panel show it, or null when the entry is not one. */
function assetOf(id, entry) {
  const kind = KIND_OF_TYPE[Number(entry?.type)];
  if (!kind || typeof entry.name !== "string") return null;
  const authors = isObject(entry.authors) ? Object.keys(entry.authors) : [];
  return { id, title: entry.name, kind, authors, license: LICENSE_NAME, page: pageUrl(id) };
}

/** Whether every word is in the asset's id, name, tags or categories. */
function matches(id, entry, words) {
  const hay = [id, String(entry?.name ?? ""), ...strings(entry?.tags), ...strings(entry?.categories)]
    .join(" ")
    .toLowerCase();
  return words.every((word) => hay.includes(word));
}

/** The assets of one list that every word matches, with how often each was downloaded. */
function matching(entries, words) {
  const found = [];
  for (const [id, entry] of Object.entries(entries)) {
    const asset = ASSET_ID.test(id) && matches(id, entry, words) ? assetOf(id, entry) : null;
    if (asset) found.push({ asset, downloads: Number(entry.download_count) || 0 });
  }
  return found;
}

/** Most downloaded first; the same count in id order, so a page never shuffles. */
const byDownloads = (a, b) => b.downloads - a.downloads || (a.asset.id < b.asset.id ? -1 : 1);

/** A listed file Genex takes: https on the download host, no credentials or port; anything else refuses the asset. */
function downloadable(value) {
  let url;
  try {
    url = new URL(String(value?.url));
  } catch {
    throw failure(FreeAssetsFailure.Refused, "Poly Haven listed a file that is not an address.");
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  if (!plain || url.hostname !== DOWNLOAD_HOST)
    throw failure(FreeAssetsFailure.Refused, `Poly Haven listed a file off ${DOWNLOAD_HOST}; Genex takes none of it.`);
  const size = Number.isSafeInteger(value.size) && value.size >= 0 ? value.size : undefined;
  const md5 = typeof value.md5 === "string" && MD5_HEX.test(value.md5) ? value.md5 : undefined;
  return { url: url.href, size, md5 };
}

/** An HDRI: its .hdr. */
function hdriFiles(id, tree, res) {
  const hdr = tree.hdri?.[res]?.hdr;
  return new Map(hdr ? [[`${id}_${res}.hdr`, downloadable(hdr)]] : []);
}

/** A model: its .gltf first, then the buffers and textures it names. */
function modelFiles(id, tree, res) {
  const gltf = tree.gltf?.[res]?.gltf;
  if (!gltf) return new Map();
  const picked = new Map([[`${id}_${res}.gltf`, downloadable(gltf)]]);
  for (const [name, part] of Object.entries(isObject(gltf.include) ? gltf.include : {}))
    picked.set(name, downloadable(part));
  return picked;
}

/** A texture: its maps as JPEGs, the colour map first, each named as the library names it. */
function textureFiles(id, tree, res) {
  const picked = new Map();
  for (const map of TEXTURE_MAPS) {
    const listed = tree[map]?.[res]?.jpg;
    if (!listed) continue;
    const file = downloadable(listed);
    const last = new URL(file.url).pathname.split("/").pop() ?? "";
    picked.set(decodedName(last) || `${id}_${map}.jpg`, file);
  }
  return picked;
}

/** A percent-encoded name part as text; one that does not decode stays as it is and fails the name check. */
function decodedName(part) {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const FILES_FOR = { [Kind.Hdri]: hdriFiles, [Kind.Model]: modelFiles, [Kind.Texture]: textureFiles };

/** Whether `name` may be written in an asset's folder: plain relative parts, a known kind, short enough for Windows. */
function plainName(name) {
  const parts = name.split("/");
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return (
    name.length <= NAME_MAX_CHARS &&
    parts.length <= NAME_MAX_PARTS &&
    parts.every((part) => NAME_PART.test(part) && !WINDOWS_DEVICE.test(part)) &&
    Object.hasOwn(FILE_KINDS, extension)
  );
}

/** Refuse a listing Genex does not take whole: odd names, twins in case, too many or too large. */
function checkListing(files) {
  if (files.size > ADD_MAX_FILES)
    throw failure(FreeAssetsFailure.Refused, "Poly Haven listed more files than Genex takes.");
  const seen = new Set();
  let bytes = 0;
  for (const [name, file] of files) {
    const folded = name.toLowerCase();
    if (!plainName(name) || seen.has(folded))
      throw failure(FreeAssetsFailure.Refused, "Poly Haven named a file Genex does not take.");
    seen.add(folded);
    bytes += file.size ?? 0;
  }
  if (bytes > ADD_MAX_BYTES)
    throw failure(
      FreeAssetsFailure.TooLarge,
      "This asset is larger than Genex brings in at once; try a lower resolution.",
    );
}

/** Stream one answer to `target`, refused past `maxBytes`; answers its size, sha256, md5 and first bytes. */
async function saveBody(body, target, maxBytes) {
  const sha256 = createHash("sha256");
  const md5 = createHash("md5");
  const head = [];
  let size = 0;
  const handle = await open(target, "wx");
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw failure(FreeAssetsFailure.TooLarge, "Poly Haven sent a file larger than Genex takes.");
      if (size - chunk.byteLength < HEAD_BYTES) head.push(chunk.subarray(0, HEAD_BYTES));
      sha256.update(chunk);
      md5.update(chunk);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return {
    size,
    sha256: sha256.digest("hex"),
    md5: md5.digest("hex"),
    head: Buffer.concat(head).subarray(0, HEAD_BYTES),
  };
}

/** A saved file against its listing (a mismatch is worth one more download) and against its own kind. */
function checkSaved(name, file, saved) {
  const differs =
    (file.size !== undefined && saved.size !== file.size) || (file.md5 !== undefined && saved.md5 !== file.md5);
  if (differs) throw failure(FreeAssetsFailure.Corrupt, `${name} arrived damaged.`, { afterMs: undefined });
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (!FILE_KINDS[extension](saved.head))
    throw failure(FreeAssetsFailure.Corrupt, `${name} is not the kind of file its name says.`);
}

/** Download one listed file into `target`, tried again while the call's time lasts. */
function downloadFile(io, name, file, target, limits) {
  return withRetries(io, { ...limits, timeoutMs: DOWNLOAD_TIMEOUT_MS }, async (signal) => {
    await rm(target, { force: true });
    const response = await answered(io, file.url, signal);
    const saved = await saveBody(response.body, target, FILE_MAX_BYTES);
    checkSaved(name, file, saved);
    return { name, url: file.url, bytes: saved.size, sha256: saved.sha256 };
  });
}

/** A glTF document must be glTF 2 and name only parts that came with it, or the model would not load. */
async function checkGltf(file, names) {
  if ((await stat(file)).size > GLTF_MAX_BYTES)
    throw failure(FreeAssetsFailure.Corrupt, "The model's .gltf is larger than a glTF document Genex reads.");
  let doc;
  try {
    doc = JSON.parse(await readFile(file, "utf8"));
  } catch {
    throw failure(FreeAssetsFailure.Corrupt, "The model's .gltf is not glTF.");
  }
  if (!String(doc?.asset?.version ?? "").startsWith("2"))
    throw failure(FreeAssetsFailure.Corrupt, "The model's .gltf is not glTF 2.");
  const uris = [...(doc.buffers ?? []), ...(doc.images ?? [])]
    .map((part) => part?.uri)
    .filter((uri) => typeof uri === "string" && !uri.startsWith("data:"));
  if (!uris.every((uri) => names.has(decodedName(uri))))
    throw failure(FreeAssetsFailure.Corrupt, "The model's .gltf needs a part Poly Haven did not list.");
}

/** The licence and credit an asset keeps beside its files; the same words each time, so a second Add finds it unchanged. */
function licenseText(asset, res) {
  const many = asset.authors.length === 1 ? "" : "s";
  return [
    `${asset.title} — from Poly Haven (${asset.page})`,
    `Author${many}: ${asset.authors.join(", ") || "Poly Haven"}`,
    "Licence: CC0 1.0 Universal (public domain). Free for any use, commercial included; no credit required.",
    "Credit, when you give one: Poly Haven (polyhaven.com).",
    `Brought in by Genex at ${res}; other resolutions are on the asset's page.`,
    "",
  ].join("\n");
}

/** Where the asset's files came from: each one's address, size and sha256, and when they were taken. */
function provenanceOf(asset, res, files, at) {
  return {
    source: "Poly Haven (polyhaven.com)",
    id: asset.id,
    title: asset.title,
    kind: asset.kind,
    page: asset.page,
    authors: asset.authors,
    license: LICENSE_SPDX,
    resolution: res,
    fetchedAt: new Date(at).toISOString(),
    files,
  };
}

/** The same asset at the same resolution always lands in the same folder: a UUID made from both. */
function jobIdOf(id, res) {
  const hex = createHash("sha256").update(`polyhaven:${id}:${res}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const checkId = (value) => {
  if (typeof value !== "string" || !ASSET_ID.test(value))
    throw failure(
      FreeAssetsFailure.BadId,
      "id must be a Poly Haven asset id from free-assets__search, such as wooden_crate_01.",
    );
  return value;
};

const checkKind = (value) => {
  if (value === undefined || value === null || value === "" || value === "all") return undefined;
  if (!KINDS.includes(value)) throw failure(FreeAssetsFailure.BadKind, `kind must be one of ${KINDS.join(", ")}.`);
  return value;
};

const checkResolution = (value) => {
  if (value === undefined || value === null || value === "") return DEFAULT_RESOLUTION;
  if (!RESOLUTIONS.includes(value))
    throw failure(FreeAssetsFailure.BadResolution, `resolution must be one of ${RESOLUTIONS.join(", ")}.`);
  return value;
};

/** The search words, lower case; none for an empty search. */
const wordsOf = (query) => {
  if (query === undefined || query === null) return [];
  if (typeof query !== "string")
    throw failure(FreeAssetsFailure.BadQuery, "query must be words, such as wooden crate.");
  return query.slice(0, QUERY_MAX).toLowerCase().split(/\s+/).filter(Boolean);
};

/** A whole number from `min` to `max`, `fallback` when left out, else the refusal `code`. */
function wholeNumber(value, min, max, fallback, code, words) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw failure(code, words);
  return value;
}

/** A picture's type by its first bytes, or null when it is not a picture the panel shows. */
function pictureType(bytes) {
  if (startsWith(bytes, PNG_MAGIC)) return "image/png";
  if (startsWith(bytes, JPEG_MAGIC)) return "image/jpeg";
  if (startsWith(bytes, RIFF_MAGIC) && bytes.subarray(8, 12).equals(WEBP_MAGIC)) return "image/webp";
  return null;
}

/** One call's limits: when its time ends, each request's longest wait, and the call's own cancel. */
const callLimits = (state, budgetMs, signal) => ({
  until: state.io.now() + budgetMs,
  timeoutMs: REQUEST_TIMEOUT_MS,
  signal,
});

/** One kind's list, kept LIST_TTL_MS; searches at the same time share one request. */
function listOf(state, kind, limits) {
  const kept = state.lists.get(kind);
  if (kept && state.io.now() - kept.at < LIST_TTL_MS) return kept.entries;
  // Searches at the same time share this request: no one caller's cancel ends it for the others.
  const shared = { ...limits, signal: undefined };
  const entries = getJson(state.io, `${API}/assets?t=${TYPE_OF[kind]}`, shared).then((answer) => {
    if (!isObject(answer))
      throw failure(FreeAssetsFailure.LibraryError, "Poly Haven sent a list Genex could not read.");
    return answer;
  });
  state.lists.set(kind, { at: state.io.now(), entries });
  entries.catch(() => {
    if (state.lists.get(kind)?.entries === entries) state.lists.delete(kind);
  });
  return entries;
}

/** Matches of every word, the most downloaded first. */
async function searchLibrary(state, query, kind, limits) {
  const words = wordsOf(query);
  const found = [];
  for (const each of kind ? [kind] : [Kind.Model, Kind.Texture, Kind.Hdri]) {
    const entries = await listOf(state, each, limits);
    throwIfCancelled(limits);
    found.push(...matching(entries, words));
  }
  return found
    .sort(byDownloads)
    .slice(0, SEARCH_MAX)
    .map((f) => f.asset);
}

/** An asset's picture as a data URL, or null when the library has none; a miss is asked again next time. */
async function thumbOf(state, id, limits) {
  if (state.thumbs.has(id)) return state.thumbs.get(id);
  const { io } = state;
  const fetchPicture = async (signal) => readCapped((await answered(io, thumbUrl(id), signal)).body, THUMB_MAX_BYTES);
  const bytes = await withRetries(io, { ...limits, timeoutMs: THUMB_TIMEOUT_MS }, fetchPicture, 1).catch(() => null);
  const type = bytes ? pictureType(bytes) : null;
  if (!type) return null;
  const url = `data:${type};base64,${bytes.toString("base64")}`;
  if (state.thumbs.size >= THUMB_CACHE_MAX) state.thumbs.delete(state.thumbs.keys().next().value);
  state.thumbs.set(id, url);
  return url;
}

/** Pictures for `assets`, a few at a time. */
async function withThumbs(state, assets, limits) {
  const out = [];
  for (let at = 0; at < assets.length; at += THUMB_PARALLEL) {
    const batch = assets.slice(at, at + THUMB_PARALLEL);
    const pictured = batch.map(async (asset) => ({ ...asset, thumb: await thumbOf(state, asset.id, limits) }));
    out.push(...(await Promise.all(pictured)));
  }
  return out;
}

/** The files one asset brings, by the name each gets in its folder, checked whole before any download. */
async function filesOf(io, asset, res, limits) {
  const tree = await getJson(io, `${API}/files/${encodeURIComponent(asset.id)}`, limits);
  const files = FILES_FOR[asset.kind](asset.id, isObject(tree) ? tree : {}, res);
  if (files.size === 0) throw failure(FreeAssetsFailure.NoFiles, `Poly Haven lists no ${res} files for ${asset.id}.`);
  checkListing(files);
  return files;
}

/** Whether the game still holds a delivery of this job: its LICENSE.txt reads back. */
async function stillThere(ctx, jobId) {
  const kept = await ctx.host("jobs.read", { id: jobId }).catch(() => null);
  if (!Array.isArray(kept?.files)) return null;
  const license = kept.files.find((file) => typeof file === "string" && file.endsWith(`/${LICENSE_FILE}`));
  if (!license) return null;
  const reads = await ctx.host("project.read", { path: license }).then(
    () => true,
    () => false,
  );
  return reads ? kept : null;
}

/** Every file of the asset into `staging`, then its licence and provenance. */
async function stage(io, asset, res, files, staging, limits) {
  const records = [];
  for (const [name, file] of files) {
    const target = path.join(staging, ...name.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    records.push(await downloadFile(io, name, file, target, limits));
  }
  if (asset.kind === Kind.Model) await checkGltf(path.join(staging, [...files.keys()][0]), new Set(files.keys()));
  await writeFile(path.join(staging, LICENSE_FILE), licenseText(asset, res), { flag: "wx" });
  const record = provenanceOf(asset, res, records, io.now());
  await writeFile(path.join(staging, PROVENANCE_FILE), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
}

/** Remove staging folders a killed Add left behind (by the disk's own clock); a fresh one is another Add's. */
async function sweepStaging(stagingRoot) {
  const names = await readdir(stagingRoot).catch(() => []);
  for (const name of names) {
    const folder = path.join(stagingRoot, name);
    const changed = await stat(folder).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    );
    if (Date.now() - changed > STAGING_STALE_MS) await rm(folder, { recursive: true, force: true });
  }
}

/** Download one asset into the plugin's storage, deliver it into the game, and clean up. */
async function addOnce(io, ctx, id, res, jobId, limits) {
  const asset = assetOf(id, await getJson(io, `${API}/info/${encodeURIComponent(id)}`, limits));
  if (!asset) throw failure(FreeAssetsFailure.NotFound, `${id} is not in Poly Haven's library.`);
  const kept = await stillThere(ctx, jobId);
  if (kept) return answerOf(asset, res, kept.files, kept.main, true);
  const files = await filesOf(io, asset, res, limits);
  const stagingRoot = path.join(await ctx.host("storage.root"), "staging");
  await sweepStaging(stagingRoot);
  // A folder of this attempt's own: a second Add of the same asset never clears this one's files.
  const staging = path.join(stagingRoot, randomUUID());
  await mkdir(staging, { recursive: true });
  try {
    // Every file is read and checked before any reaches the game: a download cut short leaves nothing there.
    await stage(io, asset, res, files, staging, limits);
    throwIfCancelled(limits);
    const delivered = await ctx.host("assets.deliver", { output: staging, jobId });
    const first = [...files.keys()][0];
    const main = delivered.find((file) => file.endsWith(`/${first}`)) ?? delivered[0];
    await ctx.host("jobs.write", { id: jobId, value: { files: delivered, main } });
    return answerOf(asset, res, delivered, main, false);
  } finally {
    // Delivered or refused, nothing of this asset stays in the plugin's storage.
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Wait for an earlier Add of the same asset to end, within this call's own time and cancel. A real
 * timer: this is the call's deadline, not a pause between tries.
 */
async function waitTurn(before, limits, now) {
  const stop = new AbortController();
  const signal = limits.signal ? AbortSignal.any([limits.signal, stop.signal]) : stop.signal;
  const late = sleep(Math.max(0, limits.until - now()), Turn.Late, { signal }).catch(() => Turn.Stopped);
  const first = await Promise.race([before.then(() => Turn.Mine), late]);
  stop.abort();
  throwIfCancelled(limits);
  if (first === Turn.Late)
    throw failure(FreeAssetsFailure.TooSlow, "Another Add of this asset took the call's time; try again in a moment.");
}

/**
 * Bring one asset in within `budgetMs`. Adds of the same asset and resolution run one after
 * another, so the panel and an agent asking at once download it once; one that waits gives up at
 * its own deadline, and the next waits for every earlier one to end.
 */
async function addAsset(state, ctx, rawId, rawResolution, budgetMs) {
  const id = checkId(rawId);
  const res = checkResolution(rawResolution);
  const jobId = jobIdOf(id, res);
  const limits = callLimits(state, budgetMs, ctx?.signal);
  const before = state.adding.get(jobId) ?? Promise.resolve();
  const running = (async () => {
    await waitTurn(before, limits, state.io.now);
    return addOnce(state.io, ctx, id, res, jobId, limits);
  })();
  const settled = Promise.allSettled([before, running]);
  state.adding.set(jobId, settled);
  try {
    return await running;
  } finally {
    if (state.adding.get(jobId) === settled) state.adding.delete(jobId);
  }
}

/** Search and bring in free assets over `fetchImpl`; one per backend, so lists and pictures stay cached. */
export function library(fetchImpl = fetch, now = Date.now, wait = sleep) {
  const state = { io: { fetch: fetchImpl, now, wait }, lists: new Map(), thumbs: new Map(), adding: new Map() };
  return {
    /** One call's limits: its time from now and its cancel, shared by the steps of one panel page. */
    limits: (budgetMs, signal) => callLimits(state, budgetMs, signal),
    search: (query, kind, limits) => searchLibrary(state, query, kind, limits),
    withThumbs: (assets, limits) => withThumbs(state, assets, limits),
    add: (ctx, id, resolution, budgetMs = TOOL_ADD_BUDGET_MS) => addAsset(state, ctx, id, resolution, budgetMs),
  };
}

/** What an Add answers: the asset, where its files are, and which one to use. */
function answerOf(asset, resolution, files, main, alreadyThere) {
  return { ...asset, resolution, files, main, alreadyThere };
}

/** The agent's search: the matches, at most `limit`, without pictures. */
export async function searchTool(lib, args, signal) {
  const kind = checkKind(args?.kind);
  wordsOf(args?.query);
  const limit = wholeNumber(
    args?.limit,
    1,
    SEARCH_MAX,
    TOOL_SEARCH_DEFAULT,
    FreeAssetsFailure.BadLimit,
    `limit must be a whole number from 1 to ${SEARCH_MAX}.`,
  );
  const assets = await lib.search(args?.query, kind, lib.limits(CALL_BUDGET_MS, signal));
  return { assets: assets.slice(0, limit), total: assets.length, license: LICENSE_NAME, credit: "Poly Haven" };
}

/** The panel's search: one page of matches with their pictures. */
export async function browseAction(lib, args, signal) {
  const kind = checkKind(args?.kind);
  wordsOf(args?.query);
  const offset = wholeNumber(
    args?.offset,
    0,
    SEARCH_MAX,
    0,
    FreeAssetsFailure.BadOffset,
    `offset must be a whole number from 0 to ${SEARCH_MAX}.`,
  );
  // One deadline for the whole page: the search and its pictures together stay inside the action's time.
  const limits = lib.limits(CALL_BUDGET_MS, signal);
  const assets = await lib.search(args?.query, kind, limits);
  const page = assets.slice(offset, offset + PANEL_PAGE);
  return { assets: await lib.withThumbs(page, limits), total: assets.length, offset, next: offset + page.length };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => {
  const lib = library();
  return {
    async tool(name, args, ctx) {
      if (name === "search") return searchTool(lib, args, ctx?.signal);
      if (name === "add") return lib.add(ctx, args?.id, args?.resolution, TOOL_ADD_BUDGET_MS);
      throw failure(FreeAssetsFailure.UnknownTool, `No tool named ${name}.`);
    },
    async action(name, args, ctx) {
      if (name === "browse") return browseAction(lib, args, ctx?.signal);
      // The host ends a panel's action at 190 s, sooner than the add tool's own deadline.
      if (name === "add") return lib.add(ctx, args?.id, args?.resolution, CALL_BUDGET_MS);
      throw failure(FreeAssetsFailure.UnknownAction, `No action named ${name}.`);
    },
  };
};
