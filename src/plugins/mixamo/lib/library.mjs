// The Mixamo library of one Hugging Face dataset (hub.mjs): 2,317 animations by name with four short
// films of each on a plain figure, and 114 rigged characters with a picture of each. Its lists are kept
// in the plugin's storage.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { addressOf, failure, LibraryFailure, REVISION, readFileOf } from "./hub.mjs";
import { wordChoices } from "./search-words.mjs";

/** What the library holds, by the names tools and the page use. */
export const LibraryKind = Object.freeze({ Animation: "animation", Character: "character" });
/** The sides an animation is filmed from, by the dataset's file names. */
const VIEW_FILES = Object.freeze({ front: "v000", back: "v001", left: "v002", right: "v003" });
const FILE_FOLDER = Object.freeze({ animation: "animation_motion", character: "character_refined" });

const LIST_MAX_BYTES = 8 * 1024 * 1024;
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const FBX_MAX_BYTES = 200 * 1024 * 1024;
const FRAMES_A_SECOND = 30;
const QUERY_MAX = 120;
const SEARCH_MAX = 60;
const SEARCH_DEFAULT = 20;
const PREVIEWS_KEPT = 80;
/** An id: its file's name in the dataset without `.fbx`. */
const FILE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;

/** A query's words, or a refusal. */
function queryOf(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > QUERY_MAX)
    throw failure(LibraryFailure.BadQuery, `query must be text of at most ${QUERY_MAX} characters.`);
  return value.trim().toLowerCase();
}

function wholeNumber(value, fallback, [low, high], code, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < low || value > high)
    throw failure(code, `${name} must be a whole number from ${low} to ${high}.`);
  return value;
}

/** The id a file's name gives, or null for a name this plugin does not take. */
function idOf(file) {
  const id = file.replace(/\.fbx$/, "");
  return file.endsWith(".fbx") && FILE_ID.test(id) ? id : null;
}

/** The animations of the dataset's two lists: id, title, what it shows, how long it lasts. */
function animationsOf(prompts, frames) {
  return Object.entries(prompts).flatMap(([file, about]) => {
    const id = idOf(file);
    if (!id || typeof about?.prompt !== "string") return [];
    const description = typeof about.description === "string" ? about.description : about.prompt;
    const seconds = Math.round((Number(frames[file]) / FRAMES_A_SECOND) * 10) / 10;
    return [{ id, title: about.prompt, description, seconds: Number.isFinite(seconds) ? seconds : null }];
  });
}

/** The characters: id, name, and whether its skeleton has every bone an animation moves, as the table's last column says. */
function charactersOf(names, table) {
  const full = new Set(
    table
      .split(/\r?\n/)
      .flatMap((row) => (row.endsWith(",true") ? [/^character_refined\/([^,]+),/.exec(row)?.[1]] : [])),
  );
  return Object.entries(names).flatMap(([file, about]) => {
    const id = idOf(file);
    return id && typeof about?.name === "string" ? [{ id, title: about.name, hasAllBones: full.has(file) }] : [];
  });
}

/** How well one fits: every word found, in its title before the rest; 0 when one is missing. */
function fit(item, words) {
  const title = ` ${item.title.toLowerCase()} `;
  const rest = ` ${(item.description ?? "").toLowerCase()} ${item.id.toLowerCase().replaceAll("_", " ")} `;
  let score = 1;
  for (const choices of words) {
    const isIn = (text) => choices.some((word) => text.includes(word));
    if (isIn(title)) score += 2;
    else if (isIn(rest)) score += 1;
    else return 0;
  }
  return score;
}

/** Keep a list for the next start; written whole under another name first. */
async function keepList(file, list) {
  await mkdir(path.dirname(file), { recursive: true });
  const part = `${file}.${process.pid}.part`;
  await writeFile(part, JSON.stringify(list));
  await rename(part, file);
}

/** The library over `fetch`; each call names the folder of the plugin's storage its lists are kept in. */
export function mixamoLibrary({ fetch: fetchFile = fetch } = {}) {
  const lists = {};
  const pictures = new Map();
  const get = (name, maxBytes, signal) => readFileOf(fetchFile, name, maxBytes, signal);
  const text = async (name, signal) => (await get(name, LIST_MAX_BYTES, signal)).toString("utf8");

  const fromHub = {
    [LibraryKind.Animation]: async (signal) => {
      const names = ["animation_motion_prompts.json", "animation_motion_frames.json"];
      const [prompts, frames] = await Promise.all(names.map((name) => text(name, signal)));
      return animationsOf(JSON.parse(prompts), JSON.parse(frames));
    },
    [LibraryKind.Character]: async (signal) => {
      const [names, table] = await Promise.all(["characters.json", "characters.csv"].map((name) => text(name, signal)));
      return charactersOf(JSON.parse(names), table);
    },
  };

  /** One kind's list, from memory, the plugin's storage or the Hub, in that order. */
  async function listOf(kind, root, signal) {
    if (lists[kind]) return lists[kind];
    const file = path.join(root, "library", `${kind}-${REVISION}.json`);
    const kept = await readFile(file, "utf8")
      .then(JSON.parse)
      .catch(() => null);
    lists[kind] = Array.isArray(kept) && kept.length ? kept : await fromHub[kind](signal);
    if (lists[kind] !== kept) await keepList(file, lists[kind]);
    return lists[kind];
  }

  async function known(kind, id, root, signal) {
    if (typeof id !== "string" || !FILE_ID.test(id))
      throw failure(LibraryFailure.BadId, `${kind} must be an id exactly as the search answers it.`);
    const found = (await listOf(kind, root, signal)).find((one) => one.id === id);
    if (!found) throw failure(LibraryFailure.NotThere, `The library has no ${kind} ${id}: search for it first.`);
    return found;
  }

  /** A film or picture as a data URL, the last ones kept. */
  async function shown(name, type, signal) {
    const kept = pictures.get(name);
    if (kept) return kept;
    const url = `data:${type};base64,${(await get(name, PREVIEW_MAX_BYTES, signal)).toString("base64")}`;
    pictures.set(name, url);
    if (pictures.size > PREVIEWS_KEPT) pictures.delete(pictures.keys().next().value);
    return url;
  }

  return {
    /** The ones of a kind that hold every word, the best fit first. */
    async search(kind, args, root, signal) {
      const words = wordChoices(queryOf(args.query));
      const limit = wholeNumber(args.limit, SEARCH_DEFAULT, [1, SEARCH_MAX], LibraryFailure.BadLimit, "limit");
      const offset = wholeNumber(args.offset, 0, [0, 1_000_000], LibraryFailure.BadOffset, "offset");
      const fits = (await listOf(kind, root, signal))
        .map((item) => ({ item, score: fit(item, words) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score);
      const found = fits.slice(offset, offset + limit).map(({ item }) => item);
      return { total: fits.length, next: offset + found.length, found };
    },
    /** One animation's short film from one side. */
    async film(id, view, root, signal) {
      if (typeof view !== "string" || !Object.hasOwn(VIEW_FILES, view))
        throw failure(LibraryFailure.BadView, `view must be one of ${Object.keys(VIEW_FILES).join(", ")}.`);
      const animation = await known(LibraryKind.Animation, id, root, signal);
      return shown(`animation_motion_render/${animation.id}/${VIEW_FILES[view]}.mp4`, "video/mp4", signal);
    },
    /** One character's picture, standing in its rest pose. */
    async picture(id, root, signal) {
      const character = await known(LibraryKind.Character, id, root, signal);
      return shown(`character_tpose/${character.id}.png`, "image/png", signal);
    },
    /** One animation or character and its FBX, checked. */
    async file(kind, id, root, signal) {
      const item = await known(kind, id, root, signal);
      const name = `${FILE_FOLDER[kind]}/${item.id}.fbx`;
      return { item, bytes: await get(name, FBX_MAX_BYTES, signal), url: addressOf(name) };
    },
  };
}
