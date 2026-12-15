/**
 * The models a call names and the files they name in turn: every one a plain file inside the game's
 * Godot project, reached through no link. A folder is
 * read as Godot reads it, without hidden folders and those with a `.gdignore`.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import { readRegularFile } from "../../substrate/fsx.ts";
import { toPosixRelative } from "../../substrate/paths.ts";
import { checkGameFiles, isPlainPath } from "../blender-production/game-files.ts";
import { requireGameProject } from "../godot/game-project.ts";
import { projectFiles } from "../godot/project-files.ts";
import { MAX_MODEL_BYTES, ModelRefused, Refusal } from "./gltf-file.ts";

export const RES = "res://";
const GLB = ".glb";
const MODEL_KINDS = [GLB, ".gltf"] as const;
const FILE_KINDS = [".bin", ".png", ".jpg", ".jpeg", ".webp", ".ktx2", ".buffer", ".glbin"] as const;
const MAX_NAMED = 2000;

const MESSAGE = {
  NeedsGame: "Asset Optimizer works on a game's models: call it from a game's chat.",
  BadPath: (asked: string) =>
    `${JSON.stringify(asked.slice(0, 120))} is no path in this project: name a .glb, a .gltf or a folder, such as res://art/hero.glb or res://art.`,
  NoPath: (asked: string) => `This project has no ${RES}${asked}.`,
  NotModel: (asked: string) => `${RES}${asked} is no .glb or .gltf: other formats go through Blender first.`,
  OnNetwork: (uri: string) => `it names ${uri}, which is not a file of this project; nothing is fetched`,
  Outside: (uri: string) => `it names ${uri}, which lies outside the project or goes through a link`,
  Unusable: (uri: string, why: string) => `it names ${uri}: ${why}`,
} as const;

/** The game a call works on: its folder, and the Godot project in it. */
export interface Place {
  game: string;
  project: string;
}

/** Where a call works, by real path. */
export async function placeOf(directory: string | undefined): Promise<Place> {
  if (!directory) throw new Error(MESSAGE.NeedsGame);
  return { game: await realpath(directory), project: await realpath(await requireGameProject(directory)) };
}

/** A file of the project as the game's own tools name it: relative to the game's folder. */
export const gamePath = ({ game, project }: Place, file: string): string =>
  toPosixRelative(path.relative(game, path.join(project, ...file.split("/"))));

const extensionOf = (file: string) => path.posix.extname(file).toLowerCase();
export const isModelFile = (file: string): boolean => MODEL_KINDS.some((kind) => kind === extensionOf(file));
export const isGlbFile = (file: string): boolean => extensionOf(file) === GLB;

/** What the caller wrote, as a path of the project: `res://…`, project-relative or game-relative. */
function projectPath(place: Place, asked: string): string {
  const text = asked.trim();
  if (text.startsWith(RES)) return text.slice(RES.length).replace(/\/+$/, "");
  const below = `${gamePath(place, "")}/`;
  const plain = text.replace(/^\.\//, "").replace(/\/+$/, "");
  return below !== "/" && plain.startsWith(below) ? plain.slice(below.length) : plain;
}

/** The models one name stands for: a file, or every model in a folder. */
async function modelsAt(place: Place, asked: string): Promise<string[]> {
  const where = projectPath(place, asked);
  if (where && !isPlainPath(where)) throw new Error(MESSAGE.BadPath(asked));
  const found = where ? await lstat(path.join(place.project, ...where.split("/"))).catch(() => null) : null;
  if (found?.isFile()) {
    if (!isModelFile(where)) throw new Error(MESSAGE.NotModel(where));
    return checkGameFiles(place.project, [{ file: where, kinds: MODEL_KINDS }]);
  }
  if (where && !found?.isDirectory()) throw new Error(MESSAGE.NoPath(where));
  const { files } = await projectFiles(place.project);
  return files.filter((file) => isModelFile(file) && (!where || file.startsWith(`${where}/`)));
}

/** A model with its size on disk. */
export interface FoundModel {
  file: string;
  bytes: number;
}

/** Every model the comma-separated names stand for, each once, the largest files first. */
export async function findModels(place: Place, asked: string): Promise<FoundModel[]> {
  const names = asked.split(",").map((name) => name.trim());
  const files = new Set<string>();
  for (const name of names.length > 1 ? names.filter(Boolean) : names)
    for (const file of await modelsAt(place, name)) if (files.size < MAX_NAMED) files.add(file);
  const sizes = await Promise.all(
    [...files].map(async (file) => {
      const info = await lstat(path.join(place.project, ...file.split("/"))).catch(() => null);
      return { file, bytes: info?.size ?? 0 };
    }),
  );
  return sizes.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
}

/** The project's own path of a file a model names by a relative address. */
function namedPath(model: string, uri: string): string {
  const shown = JSON.stringify(uri.slice(0, 120));
  if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(uri)) throw new ModelRefused(Refusal.OutsideFile, MESSAGE.OnNetwork(shown));
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri);
  } catch {
    throw new ModelRefused(Refusal.OutsideFile, MESSAGE.Outside(shown));
  }
  const file = path.posix.normalize(path.posix.join(path.posix.dirname(model), decoded));
  const inside = !decoded.startsWith("/") && isPlainPath(file);
  if (!inside) throw new ModelRefused(Refusal.OutsideFile, MESSAGE.Outside(shown));
  return file;
}

/** The bytes of a file a model names, read only when it is a plain file of the project. */
export async function readNamed(project: string, model: string, uri: string, most: number): Promise<Uint8Array> {
  const file = namedPath(model, uri);
  try {
    await checkGameFiles(project, [{ file, kinds: FILE_KINDS }]);
    return new Uint8Array(await readRegularFile(path.join(project, ...file.split("/")), most));
  } catch (error) {
    const why = MESSAGE.Unusable(JSON.stringify(uri.slice(0, 120)), errorMessage(error));
    throw new ModelRefused(Refusal.OutsideFile, why);
  }
}

/** A model file's own bytes: a plain file of the project, reached through no link. */
export async function readModelBytes(project: string, file: string): Promise<Uint8Array> {
  await checkGameFiles(project, [{ file, kinds: MODEL_KINDS }]);
  return new Uint8Array(await readRegularFile(path.join(project, ...file.split("/")), MAX_MODEL_BYTES));
}
