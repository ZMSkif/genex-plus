/**
 * The page's list of heavy models: every model's costs from its JSON alone, read without its binary
 * data, so a whole project takes a moment. Textures are not looked at here.
 */
import { constants, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { SECOND_MS } from "../../shared/duration.ts";
import { glbJsonLength } from "../../shared/model-rig.ts";
import { openNoFollow } from "../../substrate/fsx.ts";
import { type Over, overBudget } from "./budget.ts";
import { costsOf, type ModelCosts } from "./costs.ts";
import { checkedDocument, type GltfJson } from "./gltf-file.ts";
import { findModels, isGlbFile, type Place } from "./model-files.ts";
import { budgetFor, type GameProfiles, type ProfileId } from "./profiles.ts";

/** How many models the list shows, how long looking may take, and the largest JSON it reads. */
const MAX_SHOWN = 40;
const SCAN_TIME_MS = 20 * SECOND_MS;
const MAX_JSON_BYTES = 32 * 1024 * 1024;
/** A GLB's header with the header of its first piece, the JSON. */
const HEAD_BYTES = 20;

export interface ScannedModel extends ModelCosts {
  file: string;
  bytes: number;
  over: Over[];
}

export interface Scan {
  /** The models over their budget first, then the largest. */
  models: ScannedModel[];
  /** How many models the project has, how many of them could not be read in time or at all, and how many are over. */
  found: number;
  notRead: number;
  over: number;
}

async function readAt(handle: FileHandle, from: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, from);
  return buffer.subarray(0, bytesRead);
}

/** A model's checked JSON, with nothing else of the file read. */
async function jsonOf(project: string, file: string, bytes: number): Promise<GltfJson | null> {
  const handle = await openNoFollow(path.join(project, ...file.split("/")), constants.O_RDONLY);
  try {
    const length = isGlbFile(file) ? glbJsonLength(await readAt(handle, 0, HEAD_BYTES)) : bytes;
    if (length === null || length > MAX_JSON_BYTES) return null;
    const json = await readAt(handle, isGlbFile(file) ? HEAD_BYTES : 0, length);
    return checkedDocument(JSON.parse(json.toString("utf8")));
  } finally {
    await handle.close();
  }
}

/** Look through the project's models for the heavy ones. */
export async function scanModels(
  place: Place,
  game: GameProfiles,
  id: ProfileId | null,
  now = Date.now,
): Promise<Scan> {
  const found = await findModels(place, "");
  const until = now() + SCAN_TIME_MS;
  const models: ScannedModel[] = [];
  for (const { file, bytes } of found) {
    if (now() > until) break;
    const json = await jsonOf(place.project, file, bytes).catch(() => null);
    if (!json) continue;
    const costs = costsOf(json);
    const over = id ? overBudget({ ...costs, largestTextureSide: null }, budgetFor(game, id, file)) : [];
    models.push({ file, bytes, ...costs, over });
  }
  const worst = ({ over }: ScannedModel) => (over[0] ? over[0].is / over[0].budget : 0);
  models.sort((a, b) => worst(b) - worst(a) || b.triangles - a.triangles);
  return {
    models: models.slice(0, MAX_SHOWN),
    found: found.length,
    notRead: found.length - models.length,
    over: models.filter(({ over }) => over.length).length,
  };
}
