// Free assets: Poly Haven's CC0 models, textures and skies (api.polyhaven.com, no key), searched by
// kind and words, most downloaded first, and brought into the game with a LICENSE.txt naming the
// authors. Agents use the tools; the person uses the panel, whose pictures this backend fetches and
// hands over as data URLs (a panel can load nothing from the network itself).
//
// Every address fetched here is built from fixed hosts. A file the library lists is taken only from
// its download host over https, under a plain relative name. Every file is read into the plugin's
// own storage before any reaches the game, and `assets.deliver` copies the finished folder in.
import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const API = "https://api.polyhaven.com";
const DOWNLOAD_HOST = "dl.polyhaven.org";
const THUMB_HOST = "cdn.polyhaven.com";
/** Poly Haven's API terms: say who is asking. */
const USER_AGENT = "Genex-desktop free-assets plugin (game studio)";
const LICENSE_NAME = "CC0";
/** Poly Haven caches its lists for 12 hours; so does this. */
const LIST_TTL_MS = 12 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const THUMB_TIMEOUT_MS = 15 * 1000;
const DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;
/**
 * All of one Add's downloads together: under the add tool's declared `timeoutMs` (540 s) with room
 * for the lists and the delivery, so a slow library ends in a refusal, never a killed call.
 */
const ADD_BUDGET_MS = 480 * 1000;
/** The largest list answer, picture and single file taken. */
const LIST_MAX_BYTES = 32 * 1024 * 1024;
const THUMB_MAX_BYTES = 512 * 1024;
const FILE_MAX_BYTES = 200 * 1024 * 1024;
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
/** A file name the library may list: relative, plain parts, no climbing. */
const RELATIVE_FILE = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\/){0,3}[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/;
/** The licence file each asset's folder keeps. */
const LICENSE_FILE = "LICENSE.txt";
/** The texture maps a game material needs, by Poly Haven's names. */
const TEXTURE_MAPS = ["Diffuse", "nor_gl", "Rough", "AO", "arm", "Displacement"];

/** The kinds of asset, by the names tools and the panel use. */
const Kind = { Model: "model", Texture: "texture", Hdri: "hdri" };
const KINDS = Object.values(Kind);
/** Poly Haven's list name for each kind, and the kind of each type number it answers. */
const TYPE_OF = { [Kind.Hdri]: "hdris", [Kind.Texture]: "textures", [Kind.Model]: "models" };
const KIND_OF_TYPE = { 0: Kind.Hdri, 1: Kind.Texture, 2: Kind.Model };

const pageUrl = (id) => `https://polyhaven.com/a/${id}`;
const thumbUrl = (id) =>
  `https://${THUMB_HOST}/asset_img/thumbs/${encodeURIComponent(id)}.png?width=${THUMB_PX}&height=${THUMB_PX}`;

/** An Error with a code the panel and agents can tell apart. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

const strings = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

/** A stream's bytes, refused past `maxBytes` without reading on. */
async function readCapped(body, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw failure("too-large", "The library sent a file larger than Genex takes.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** The bytes at `url`, never following a redirect off the host asked. */
async function get(url, maxBytes, timeoutMs, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    headers: { "user-agent": USER_AGENT },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw failure("library-error", `Poly Haven answered ${response.status}.`);
  }
  return readCapped(response.body, maxBytes);
}

const getJson = async (url, fetchImpl) =>
  JSON.parse((await get(url, LIST_MAX_BYTES, REQUEST_TIMEOUT_MS, fetchImpl)).toString("utf8"));

/** A listed asset as tools and the panel show it, or null when the entry is not one. */
function assetOf(id, entry) {
  const kind = KIND_OF_TYPE[Number(entry?.type)];
  if (!kind || typeof entry.name !== "string") return null;
  const authors = typeof entry.authors === "object" && entry.authors ? Object.keys(entry.authors) : [];
  return { id, title: entry.name, kind, authors, license: LICENSE_NAME, page: pageUrl(id) };
}

/** Whether every word is in the asset's id, name, tags or categories. */
function matches(id, entry, words) {
  const hay = [id, String(entry.name ?? ""), ...strings(entry.tags), ...strings(entry.categories)]
    .join(" ")
    .toLowerCase();
  return words.every((word) => hay.includes(word));
}

/** The assets of one list that every word matches, with how often each was downloaded. */
function matching(entries, words) {
  const found = [];
  for (const [id, entry] of Object.entries(entries ?? {})) {
    const asset = matches(id, entry, words) ? assetOf(id, entry) : null;
    if (asset) found.push({ asset, downloads: Number(entry.download_count) || 0 });
  }
  return found;
}

/** A file Poly Haven lists, if it is on its download host over https. */
function downloadable(value) {
  if (typeof value?.url !== "string") return null;
  try {
    const url = new URL(value.url);
    return url.protocol === "https:" && url.host === DOWNLOAD_HOST && !url.username ? value : null;
  } catch {
    return null;
  }
}

/** An HDRI: its .hdr. */
function hdriFiles(id, tree, res) {
  const hdr = downloadable(tree.hdri?.[res]?.hdr);
  return new Map(hdr ? [[`${id}_${res}.hdr`, hdr]] : []);
}

/** A model: its .gltf first, then the buffers and textures it names. */
function modelFiles(id, tree, res) {
  const gltf = downloadable(tree.gltf?.[res]?.gltf);
  if (!gltf) return new Map();
  const picked = new Map([[`${id}_${res}.gltf`, gltf]]);
  for (const [name, part] of Object.entries(gltf.include ?? {})) {
    const file = downloadable(part);
    if (file) picked.set(name, file);
  }
  return picked;
}

/** A texture: its maps as JPEGs, the colour map first. */
function textureFiles(id, tree, res) {
  const picked = new Map();
  for (const map of TEXTURE_MAPS) {
    const file = downloadable(tree[map]?.[res]?.jpg);
    if (file) picked.set(new URL(file.url).pathname.split("/").pop() ?? `${id}_${map}.jpg`, file);
  }
  return picked;
}

const FILES_FOR = { [Kind.Hdri]: hdriFiles, [Kind.Model]: modelFiles, [Kind.Texture]: textureFiles };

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

/** The same asset at the same resolution always lands in the same folder: a UUID made from both. */
function jobIdOf(id, res) {
  const hex = createHash("sha256").update(`polyhaven:${id}:${res}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const checkId = (value) => {
  if (typeof value !== "string" || !ASSET_ID.test(value))
    throw failure("bad-id", "id must be a Poly Haven asset id from free-assets__search, such as wooden_crate_01.");
  return value;
};

const checkKind = (value) => {
  if (value === undefined || value === null || value === "" || value === "all") return undefined;
  if (!KINDS.includes(value)) throw failure("bad-kind", `kind must be one of ${KINDS.join(", ")}.`);
  return value;
};

const checkResolution = (value) => {
  if (value === undefined || value === null || value === "") return DEFAULT_RESOLUTION;
  if (!RESOLUTIONS.includes(value))
    throw failure("bad-resolution", `resolution must be one of ${RESOLUTIONS.join(", ")}.`);
  return value;
};

const wordsOf = (query) =>
  String(query ?? "")
    .slice(0, QUERY_MAX)
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

/** Search and bring in free assets over `fetchImpl`; one per backend, so lists and pictures stay cached. */
export function library(fetchImpl = fetch, now = Date.now) {
  const lists = new Map();
  const thumbs = new Map();

  const list = async (kind) => {
    const kept = lists.get(kind);
    if (kept && now() - kept.at < LIST_TTL_MS) return kept.entries;
    const entries = await getJson(`${API}/assets?t=${TYPE_OF[kind]}`, fetchImpl);
    lists.set(kind, { at: now(), entries });
    return entries;
  };

  /** Matches of every word, the most downloaded first. */
  const search = async (query, kind) => {
    const words = wordsOf(query);
    const found = [];
    for (const each of kind ? [kind] : [Kind.Model, Kind.Texture, Kind.Hdri])
      found.push(...matching(await list(each), words));
    return found
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, SEARCH_MAX)
      .map((f) => f.asset);
  };

  /** An asset's picture as a data URL, or null when the library has none. */
  const thumb = async (id) => {
    if (thumbs.has(id)) return thumbs.get(id);
    const bytes = await get(thumbUrl(id), THUMB_MAX_BYTES, THUMB_TIMEOUT_MS, fetchImpl).catch(() => null);
    const url = bytes ? `data:image/png;base64,${bytes.toString("base64")}` : null;
    if (thumbs.size >= THUMB_CACHE_MAX) thumbs.delete(thumbs.keys().next().value);
    thumbs.set(id, url);
    return url;
  };

  /** Pictures for `assets`, a few at a time. */
  const withThumbs = async (assets) => {
    const out = [];
    for (let at = 0; at < assets.length; at += THUMB_PARALLEL) {
      const batch = assets.slice(at, at + THUMB_PARALLEL);
      out.push(...(await Promise.all(batch.map(async (asset) => ({ ...asset, thumb: await thumb(asset.id) })))));
    }
    return out;
  };

  /** The files one asset brings, by the name each gets in its folder. */
  const filesOf = async (asset, res) => {
    const tree = await getJson(`${API}/files/${encodeURIComponent(asset.id)}`, fetchImpl);
    const files = FILES_FOR[asset.kind](asset.id, tree ?? {}, res);
    if (files.size === 0) throw failure("no-files", `Poly Haven lists no ${res} files for ${asset.id}.`);
    if (![...files.keys()].every((name) => RELATIVE_FILE.test(name)))
      throw failure("refused", "Poly Haven named a file Genex does not take.");
    return files;
  };

  /** Whether the game still holds a delivery of this job: its LICENSE.txt reads back. */
  const stillThere = async (ctx, jobId) => {
    const kept = await ctx.host("jobs.read", { id: jobId }).catch(() => null);
    if (!Array.isArray(kept?.files)) return null;
    const license = kept.files.find((file) => file.endsWith(`/${LICENSE_FILE}`));
    if (!license) return null;
    return (await ctx.host("project.read", { path: license }).then(
      () => true,
      () => false,
    ))
      ? kept
      : null;
  };

  /** Download one asset into the plugin's storage, deliver it into the game, and clean up. */
  const add = async (ctx, rawId, rawResolution) => {
    const id = checkId(rawId);
    const res = checkResolution(rawResolution);
    const asset = assetOf(id, await getJson(`${API}/info/${encodeURIComponent(id)}`, fetchImpl));
    if (!asset) throw failure("not-found", `${id} is not in Poly Haven's library.`);
    const jobId = jobIdOf(id, res);
    const kept = await stillThere(ctx, jobId);
    if (kept) return answerOf(asset, res, kept.files, kept.main, true);
    const files = await filesOf(asset, res);
    const staging = path.join(await ctx.host("storage.root"), "staging", jobId);
    await rm(staging, { recursive: true, force: true });
    try {
      // Every file is read before any reaches the game: a download cut short leaves nothing there.
      const until = now() + ADD_BUDGET_MS;
      for (const [name, file] of files) {
        const left = until - now();
        if (left <= 0)
          throw failure("too-slow", `Poly Haven was too slow to send ${id}; try again or a lower resolution.`);
        const bytes = await get(file.url, FILE_MAX_BYTES, Math.min(DOWNLOAD_TIMEOUT_MS, left), fetchImpl);
        const target = path.join(staging, ...name.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, bytes, { flag: "wx" });
      }
      await writeFile(path.join(staging, LICENSE_FILE), licenseText(asset, res), { flag: "wx" });
      const delivered = await ctx.host("assets.deliver", { output: staging, jobId });
      const first = [...files.keys()][0];
      const main = delivered.find((file) => file.endsWith(`/${first}`)) ?? delivered[0];
      await ctx.host("jobs.write", { id: jobId, value: { files: delivered, main } });
      return answerOf(asset, res, delivered, main, false);
    } finally {
      // Delivered or refused, nothing of this asset stays in the plugin's storage.
      await rm(staging, { recursive: true, force: true });
    }
  };

  return { search, withThumbs, add };
}

/** What an Add answers: the asset, where its files are, and which one to use. */
function answerOf(asset, resolution, files, main, alreadyThere) {
  return { ...asset, resolution, files, main, alreadyThere };
}

/** The agent's search: the matches, at most `limit`, without pictures. */
export async function searchTool(lib, args) {
  const kind = checkKind(args?.kind);
  const limit = Math.min(SEARCH_MAX, Math.max(1, Number(args?.limit) || TOOL_SEARCH_DEFAULT));
  const assets = await lib.search(args?.query, kind);
  return { assets: assets.slice(0, limit), total: assets.length, license: LICENSE_NAME, credit: "Poly Haven" };
}

/** The panel's search: one page of matches with their pictures. */
export async function browseAction(lib, args) {
  const kind = checkKind(args?.kind);
  const offset = Math.max(0, Math.floor(Number(args?.offset) || 0));
  const assets = await lib.search(args?.query, kind);
  const page = assets.slice(offset, offset + PANEL_PAGE);
  return { assets: await lib.withThumbs(page), total: assets.length, offset, next: offset + page.length };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => {
  const lib = library();
  return {
    async tool(name, args, ctx) {
      if (name === "search") return searchTool(lib, args);
      if (name === "add") return lib.add(ctx, args?.id, args?.resolution);
      throw failure("unknown-tool", `No tool named ${name}.`);
    },
    async action(name, args, ctx) {
      if (name === "browse") return browseAction(lib, args);
      if (name === "add") return lib.add(ctx, args?.id, args?.resolution);
      throw failure("unknown-action", `No action named ${name}.`);
    },
  };
};
