/**
 * Free assets from public CC0 libraries: search them, and bring one into a game with its licence
 * beside it. Poly Haven today (models, textures, HDRIs; api.polyhaven.com, CC0, no key; its API
 * terms ask for an app name in the User-Agent and a visible credit, which the Assets tab and each
 * asset's LICENSE.txt give).
 *
 * The renderer names a source and an id only. Every address fetched here is built from fixed hosts,
 * and a file the library lists is taken only from its download host, under a plain relative name.
 */
import { lstat, rename, rm } from "node:fs/promises";
import path from "node:path";
import { HOUR_MS, MINUTE_MS, SECOND_MS } from "../../shared/duration.ts";
import { readCapped } from "../play/asset-library.ts";
import { createFileInDir, ensureDirBelow } from "../../substrate/fsx.ts";
import {
  FREE_ASSETS_FOLDER,
  FREE_SEARCH_MAX,
  type FreeAddOutcome,
  type FreeAsset,
  FreeKind,
  type FreeSearch,
  FreeSource,
} from "../../shared/free-assets.ts";

const API = "https://api.polyhaven.com";
const DOWNLOAD_HOST = "dl.polyhaven.org";
const THUMB = (id: string) => `https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=256&height=256`;
const PAGE = (id: string) => `https://polyhaven.com/a/${id}`;
/** Poly Haven's API terms: say who is asking. */
const USER_AGENT = "Genex-desktop (game studio; free assets browser)";
/** Poly Haven caches its lists for 12 hours; so does this. */
const LIST_TTL_MS = 12 * HOUR_MS;
const REQUEST_TIMEOUT_MS = 30 * SECOND_MS;
const DOWNLOAD_TIMEOUT_MS = 5 * MINUTE_MS;
/** The largest list answer and the largest single file taken. */
const LIST_MAX_BYTES = 32 * 1024 * 1024;
const FILE_MAX_BYTES = 200 * 1024 * 1024;
/** The resolution brought into a game: light enough for any game, sharper ones are on the asset's page. */
const RESOLUTION = "1k";
/** A file name a library may list: relative, plain parts, no climbing. */
const RELATIVE_FILE = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\/){0,3}[A-Za-z0-9][A-Za-z0-9_.-]{0,120}$/;
/** The folder an asset is written in before it lands; never a valid id, which starts with a letter or digit. */
const STAGING_PREFIX = ".adding-";
/** The licence file each free asset's folder keeps, written last. */
const LICENSE = "LICENSE.txt";
/** The texture maps a game material needs, by Poly Haven's names, and their file stem. */
const TEXTURE_MAPS = ["Diffuse", "nor_gl", "Rough", "AO", "arm", "Displacement"] as const;

/** Poly Haven's type number for each kind. */
const TYPE_OF: Record<FreeKind, string> = {
  [FreeKind.Hdri]: "hdris",
  [FreeKind.Texture]: "textures",
  [FreeKind.Model]: "models",
};
const KIND_OF_TYPE: Record<number, FreeKind> = { 0: FreeKind.Hdri, 1: FreeKind.Texture, 2: FreeKind.Model };

const MESSAGE = {
  notFound: "That free asset is not in the library any more.",
  noFiles: "The library lists no files for that asset at this size.",
  refused: "The library named a file Genex does not take.",
  failed: (status: number) => `The free library answered ${status}.`,
} as const;

/** One entry of Poly Haven's list, the fields read here. */
interface ListEntry {
  name?: unknown;
  type?: unknown;
  tags?: unknown;
  categories?: unknown;
  authors?: unknown;
  download_count?: unknown;
}

/** A file Poly Haven lists: where it is and how big. */
interface ListedFile {
  url: string;
  size?: number;
  include?: Record<string, ListedFile>;
}

/** What free assets need from the app: the fetch, the clock and the game's folder. */
export interface FreeAssetsDeps {
  fetch: typeof fetch;
  gameDir: (project: string) => Promise<string>;
  now?: () => number;
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

/** Whether every word of `query` is in the asset's name, tags or categories. */
function matches(id: string, entry: ListEntry, words: readonly string[]): boolean {
  const hay = [id, String(entry.name ?? ""), ...strings(entry.tags), ...strings(entry.categories)]
    .join(" ")
    .toLowerCase();
  return words.every((word) => hay.includes(word));
}

/** The assets of one list that every word matches, with how often each was downloaded. */
function matching(entries: Record<string, ListEntry>, words: readonly string[]) {
  const found: Array<{ asset: FreeAsset; downloads: number }> = [];
  for (const [id, entry] of Object.entries(entries)) {
    const asset = matches(id, entry, words) ? assetOf(id, entry) : null;
    if (asset) found.push({ asset, downloads: Number(entry.download_count) || 0 });
  }
  return found;
}

/** A listed asset as the Assets tab shows it. */
function assetOf(id: string, entry: ListEntry): FreeAsset | null {
  const kind = KIND_OF_TYPE[Number(entry.type)];
  if (!kind || typeof entry.name !== "string") return null;
  const authors = typeof entry.authors === "object" && entry.authors ? Object.keys(entry.authors) : [];
  return {
    source: FreeSource.PolyHaven,
    id,
    title: entry.name,
    kind,
    thumbnail: THUMB(id),
    page: PAGE(id),
    authors,
    license: "CC0",
  };
}

/** A file Poly Haven lists, if it is on its download host over https. */
function downloadable(value: unknown): ListedFile | null {
  const file = value as ListedFile | undefined;
  if (typeof file?.url !== "string") return null;
  try {
    const url = new URL(file.url);
    return url.protocol === "https:" && url.host === DOWNLOAD_HOST && !url.username ? file : null;
  } catch {
    return null;
  }
}

/** Poly Haven's file tree: format → resolution → kind of file → the file. */
type FileTree = Record<string, Record<string, Record<string, unknown>>>;

/** An HDRI: its .hdr. */
function hdriFiles(id: string, tree: FileTree): Map<string, ListedFile> {
  const hdr = downloadable(tree.hdri?.[RESOLUTION]?.hdr);
  return new Map(hdr ? [[`${id}_${RESOLUTION}.hdr`, hdr]] : []);
}

/** A model: its .gltf first, then the buffers and textures it names. */
function modelFiles(id: string, tree: FileTree): Map<string, ListedFile> {
  const gltf = downloadable(tree.gltf?.[RESOLUTION]?.gltf);
  if (!gltf) return new Map();
  const picked = new Map<string, ListedFile>([[`${id}_${RESOLUTION}.gltf`, gltf]]);
  for (const [name, part] of Object.entries(gltf.include ?? {})) {
    const file = downloadable(part);
    if (file) picked.set(name, file);
  }
  return picked;
}

/** A texture: its maps as JPEGs, the colour map first. */
function textureFiles(id: string, tree: FileTree): Map<string, ListedFile> {
  const picked = new Map<string, ListedFile>();
  for (const map of TEXTURE_MAPS) {
    const file = downloadable(tree[map]?.[RESOLUTION]?.jpg);
    if (file) picked.set(new URL(file.url).pathname.split("/").pop() ?? `${id}_${map}.jpg`, file);
  }
  return picked;
}

/** The files to bring for one asset, by the name each gets in its folder. */
const FILES_FOR: Record<FreeKind, (id: string, tree: FileTree) => Map<string, ListedFile>> = {
  [FreeKind.Hdri]: hdriFiles,
  [FreeKind.Model]: modelFiles,
  [FreeKind.Texture]: textureFiles,
};

/** Write files already read into `root`, each under its relative name. */
async function writeAll(root: string, read: ReadonlyMap<string, Uint8Array>): Promise<void> {
  for (const [name, bytes] of read) {
    const segments = name.split("/");
    const folder = await ensureDirBelow(root, segments.slice(0, -1));
    await createFileInDir(folder, segments[segments.length - 1] ?? name, bytes);
  }
}

/** The licence and credit a free asset keeps beside its files. */
function licenseText(asset: { id: string; title: string; authors: string[] }): string {
  return [
    `${asset.title} — from Poly Haven (${PAGE(asset.id)})`,
    `Author${asset.authors.length === 1 ? "" : "s"}: ${asset.authors.join(", ") || "Poly Haven"}`,
    "Licence: CC0 1.0 Universal (public domain). Free for any use, commercial included; no credit required.",
    "Credit, when you give one: Poly Haven (polyhaven.com).",
    `Brought in by Genex at ${RESOLUTION}; sharper versions are on the asset's page.`,
    "",
  ].join("\n");
}

/** Search and bring in free assets over `deps`. */
export function freeAssets(deps: FreeAssetsDeps) {
  const now = deps.now ?? Date.now;
  const lists = new Map<string, { at: number; entries: Record<string, ListEntry> }>();

  const get = async (url: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array> => {
    const res = await deps.fetch(url, {
      headers: { "user-agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(MESSAGE.failed(res.status));
    }
    return readCapped(res.body, maxBytes);
  };
  const json = async (url: string): Promise<unknown> =>
    JSON.parse(Buffer.from(await get(url, LIST_MAX_BYTES, REQUEST_TIMEOUT_MS)).toString("utf8"));

  const list = async (type: string): Promise<Record<string, ListEntry>> => {
    const kept = lists.get(type);
    if (kept && now() - kept.at < LIST_TTL_MS) return kept.entries;
    const entries = (await json(`${API}/assets?t=${type}`)) as Record<string, ListEntry>;
    lists.set(type, { at: now(), entries });
    return entries;
  };

  const search = async ({ query, kind }: FreeSearch): Promise<FreeAsset[]> => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const kinds = kind ? [kind] : [FreeKind.Model, FreeKind.Texture, FreeKind.Hdri];
    const found: Array<{ asset: FreeAsset; downloads: number }> = [];
    for (const each of kinds) found.push(...matching(await list(TYPE_OF[each]), words));
    return found
      .sort((a, b) => b.downloads - a.downloads)
      .slice(0, FREE_SEARCH_MAX)
      .map((f) => f.asset);
  };

  const add = async (project: string, id: string): Promise<FreeAddOutcome> => {
    const info = (await json(`${API}/info/${id}`)) as ListEntry | null;
    const asset = info ? assetOf(id, info) : null;
    if (!asset) throw new Error(MESSAGE.notFound);
    const files = FILES_FOR[asset.kind](id, (await json(`${API}/files/${id}`)) as FileTree);
    if (files.size === 0) throw new Error(MESSAGE.noFiles);
    if (![...files.keys()].every((name) => RELATIVE_FILE.test(name))) throw new Error(MESSAGE.refused);
    const parts = [...FREE_ASSETS_FOLDER, FreeSource.PolyHaven];
    const names = [...files.keys(), LICENSE];
    const library = await ensureDirBelow(await deps.gameDir(project), parts);
    const root = path.join(library, id);
    const mainName = names[0] ?? LICENSE;
    const outcome = {
      files: names.map((name) => [...parts, id, name].join("/")),
      main: path.join(root, ...mainName.split("/")),
      mainName,
    };
    // Added before: the folder only ever lands whole, so it is already there.
    if (await lstat(root).catch(() => null)) return outcome;
    // Every file is read before any is written, into a folder of its own that lands in one rename:
    // a download or a write cut short leaves no half asset, and the next Add starts that folder again.
    const read = new Map<string, Uint8Array>();
    for (const [name, file] of files) read.set(name, await get(file.url, FILE_MAX_BYTES, DOWNLOAD_TIMEOUT_MS));
    const staging = path.join(library, `${STAGING_PREFIX}${id}`);
    await rm(staging, { recursive: true, force: true });
    const stage = await ensureDirBelow(library, [`${STAGING_PREFIX}${id}`]);
    await writeAll(stage, read);
    await createFileInDir(stage, LICENSE, licenseText(asset));
    await rename(stage, root);
    return outcome;
  };

  return { search, add };
}

/** Free assets as `freeAssets` makes them. */
export type FreeAssets = ReturnType<typeof freeAssets>;
