/**
 * The agent's `tiles`: a level's TileMapLayer (2D) or GridMap (3D) read, or painted cell by cell, by
 * Genex's tile script (`scripts/genex_tiles.gd`) in a headless Godot in the sandbox. Godot keeps a
 * layer's cells as packed bytes in the scene, which no agent should write by hand; the script sets
 * them through Godot's own `set_cell` and saves the scene, after checking every tile against the
 * tile set or mesh library.
 */
import { randomUUID } from "node:crypto";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { MINUTE_MS } from "../../shared/duration.ts";
import { realInside, relativeFile } from "./cutout.ts";
import { type GodotCall, GodotJob } from "./godot-run.ts";

/** Genex's tile script, shipped beside the backend in `scripts/`. */
export const TILES_SCRIPT = "genex_tiles.gd";
/** Loading a level and its tile set takes seconds; Godot's start and an import's first look more. */
const TILES_TIMEOUT_MS = 2 * MINUTE_MS;
/** The most cells one call paints or erases, rectangles and boxes counted cell by cell. */
export const MAX_TILE_CELLS = 65_536;
/** The most operations one call holds. */
const MAX_OPS = 256;
/** How far from the origin a cell may be, on each axis. */
const MAX_COORD = 100_000;
/** A GridMap cell's 24 orthogonal orientations. */
const MAX_ORIENTATION = 23;
/** Where the call's operations wait for the script: Godot's own cache folder in the project. */
const OPS_FOLDER = [".godot", "genex-tiles"] as const;
const SCENE_EXTENSIONS: ReadonlySet<string> = new Set([".tscn", ".scn"]);
const RES = "res://";
/** A node path in the scene: names joined by slashes, or "." for the scene's root. */
const NODE_PATH = /^(\.|[\p{L}\p{N}_][\p{L}\p{N}_ -]{0,63}(\/[\p{L}\p{N}_][\p{L}\p{N}_ -]{0,63}){0,15})$/u;
const DONE = /GENEX_TILES (\{.*\})/;
const FAILED = /GENEX_TILES_FAILED (.+)/;
const PAINT_KEYS: ReadonlySet<string> = new Set(["clear", "set", "erase"]);
const FLAT_KEYS: ReadonlySet<string> = new Set(["cells", "rect", "source", "atlas", "alt"]);
const GRID_KEYS: ReadonlySet<string> = new Set(["cells", "box", "item", "orientation"]);

/** Which kind of node the operations are for: a TileMapLayer's flat cells or a GridMap's cubes. */
export const TileKind = { Flat: "2d", Grid: "3d" } as const;
export type TileKind = (typeof TileKind)[keyof typeof TileKind];

const MESSAGE = {
  NoScene: "Name the level as scene, a .tscn in the Godot project such as res://levels/level_1.tscn.",
  Outside: "scene must be a .tscn or .scn path inside the Godot project, as res://levels/level_1.tscn.",
  Missing: (file: string) => `There is no scene ${file} in the project.`,
  BadNode: "node is the layer's path in the scene, as Ground or World/Ground, or \".\" for the scene's root.",
  BadPaint: "paint is an object with clear (true or false), set and erase (lists of operations).",
  UnknownKey: (key: string, where: string) => `${where} has no field ${key}.`,
  TooManyOps: `paint holds at most ${MAX_OPS} operations.`,
  BadOp: (where: string) =>
    `${where} needs cells (a list of [x, y] or [x, y, z]), rect [x1, y1, x2, y2] or box [x1, y1, z1, x2, y2, z2].`,
  Mixed:
    "Every operation is for one kind of node: [x, y] cells, rect, source, atlas and alt for a TileMapLayer; [x, y, z] cells, box, item and orientation for a GridMap.",
  BadNumber: (field: string, least: number, most: number) =>
    `${field} must be a whole number from ${least} to ${most}.`,
  NoTile: (where: string) => `${where} needs source and atlas for a TileMapLayer, or item for a GridMap.`,
  TooManyCells: `One call paints at most ${MAX_TILE_CELLS} cells; split the level into parts.`,
  Failed: (why: string) => `Godot didn't change the tiles: ${why}.`,
  Unreadable: "Godot's answer about the tiles could not be read",
  TimedOut: "Godot didn't finish with the tiles in time.",
  NothingSaid: "Godot stopped before it said anything",
} as const;

/** One checked operation, as the tile script reads it. */
type TileOp = Record<string, number | number[] | number[][]>;
/** What to change: clear first, then set, then erase. */
export type TilePaint = { clear: boolean; set: TileOp[]; erase: TileOp[] };
/** What the agent asked for, checked. */
export type TilesRequest = { scene: string; node: string; kind: TileKind | null; paint: TilePaint | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A whole number in bounds, or a refusal naming `field`. */
function whole(value: unknown, field: string, least: number, most: number): number {
  const fits = typeof value === "number" && Number.isInteger(value) && value >= least && value <= most;
  if (!fits) throw new Error(MESSAGE.BadNumber(field, least, most));
  return value;
}

/** A list of `size` coordinates. */
function coords(value: unknown, field: string, size: number): number[] {
  if (!Array.isArray(value) || value.length !== size) throw new Error(MESSAGE.BadOp(field));
  return value.map((n) => whole(n, field, -MAX_COORD, MAX_COORD));
}

/** How many cells a rectangle or box covers: the product of its sides. */
function spanCount(corners: number[]): number {
  const half = corners.length / 2;
  let count = 1;
  for (let axis = 0; axis < half; axis++) count *= Math.abs(corners[axis + half] - corners[axis]) + 1;
  return count;
}

/** Which kind an operation is for, from its fields; null when it says nothing either way. */
function kindOf(op: Record<string, unknown>): TileKind | null {
  const keys = Object.keys(op);
  const flat = keys.some((key) => ["rect", "source", "atlas", "alt"].includes(key));
  const grid = keys.some((key) => ["box", "item", "orientation"].includes(key));
  if (flat && grid) throw new Error(MESSAGE.Mixed);
  if (flat) return TileKind.Flat;
  if (grid) return TileKind.Grid;
  const first = Array.isArray(op.cells) ? op.cells[0] : undefined;
  if (!Array.isArray(first)) return null;
  return first.length === 3 ? TileKind.Grid : TileKind.Flat;
}

/** The cells an operation names, checked; answers the op's cell fields and how many cells they cover. */
function cellsOf(op: Record<string, unknown>, kind: TileKind, where: string): { fields: TileOp; count: number } {
  const size = kind === TileKind.Flat ? 2 : 3;
  const span = kind === TileKind.Flat ? "rect" : "box";
  const fields: TileOp = {};
  let count = 0;
  if (op.cells !== undefined) {
    if (!Array.isArray(op.cells)) throw new Error(MESSAGE.BadOp(where));
    fields.cells = op.cells.map((cell) => coords(cell, where, size));
    count += fields.cells.length;
  }
  if (op[span] !== undefined) {
    const corners = coords(op[span], where, size * 2);
    fields[span] = corners;
    count += spanCount(corners);
  }
  if (count === 0) throw new Error(MESSAGE.BadOp(where));
  return { fields, count };
}

/** The tile an operation paints: a tile set's source, atlas tile and alternative, or a mesh library's item. */
function tileOf(op: Record<string, unknown>, kind: TileKind, where: string): TileOp {
  if (kind === TileKind.Grid) {
    if (op.item === undefined) throw new Error(MESSAGE.NoTile(where));
    const orientation = op.orientation === undefined ? 0 : whole(op.orientation, "orientation", 0, MAX_ORIENTATION);
    return { item: whole(op.item, "item", 0, MAX_COORD), orientation };
  }
  if (op.source === undefined || op.atlas === undefined) throw new Error(MESSAGE.NoTile(where));
  const atlas = coords(op.atlas, "atlas", 2).map((n) => whole(n, "atlas", 0, MAX_COORD));
  const alt = op.alt === undefined ? 0 : whole(op.alt, "alt", 0, MAX_COORD);
  return { source: whole(op.source, "source", 0, MAX_COORD), atlas, alt };
}

/** One operation checked: only its kind's fields, its cells in bounds, its tile named when it paints. */
function checkedOp(raw: unknown, kind: TileKind, painting: boolean, where: string): { op: TileOp; count: number } {
  if (!isRecord(raw)) throw new Error(MESSAGE.BadOp(where));
  const allowed = kind === TileKind.Flat ? FLAT_KEYS : GRID_KEYS;
  for (const key of Object.keys(raw)) {
    const tileField = !["cells", "rect", "box"].includes(key);
    if (!allowed.has(key) || (!painting && tileField)) throw new Error(MESSAGE.UnknownKey(key, where));
  }
  const { fields, count } = cellsOf(raw, kind, where);
  return { op: painting ? { ...fields, ...tileOf(raw, kind, where) } : fields, count };
}

/** The list at `paint[field]`, as raw operations. */
function opList(paint: Record<string, unknown>, field: string): unknown[] {
  const list = paint[field] ?? [];
  if (!Array.isArray(list)) throw new Error(MESSAGE.BadPaint);
  return list;
}

/** The paint the call asks for, checked; null when it only reads the layer. */
export function checkedPaint(value: unknown): { paint: TilePaint; kind: TileKind | null } | null {
  if (value === undefined) return null;
  if (!isRecord(value)) throw new Error(MESSAGE.BadPaint);
  for (const key of Object.keys(value)) if (!PAINT_KEYS.has(key)) throw new Error(MESSAGE.UnknownKey(key, "paint"));
  if (value.clear !== undefined && typeof value.clear !== "boolean") throw new Error(MESSAGE.BadPaint);
  const sets = opList(value, "set");
  const erases = opList(value, "erase");
  if (sets.length + erases.length > MAX_OPS) throw new Error(MESSAGE.TooManyOps);
  const kinds = new Set([...sets, ...erases].map((op) => (isRecord(op) ? kindOf(op) : null)));
  kinds.delete(null);
  if (kinds.size > 1) throw new Error(MESSAGE.Mixed);
  const kind = [...kinds][0] ?? null;
  const fallback = kind ?? TileKind.Flat;
  let cells = 0;
  const check = (list: unknown[], painting: boolean, field: string) =>
    list.map((raw, index) => {
      const checked = checkedOp(raw, fallback, painting, `paint.${field}[${index}]`);
      cells += checked.count;
      return checked.op;
    });
  const paint = { clear: value.clear === true, set: check(sets, true, "set"), erase: check(erases, false, "erase") };
  if (cells > MAX_TILE_CELLS) throw new Error(MESSAGE.TooManyCells);
  return { paint, kind };
}

/** The level: a real .tscn or .scn in the project, as `res://…`. */
async function sceneFile(project: string, named: unknown): Promise<string> {
  if (typeof named !== "string" || !named.trim()) throw new Error(MESSAGE.NoScene);
  const relative = relativeFile(named.trim());
  if (relative === null || !SCENE_EXTENSIONS.has(path.extname(relative).toLowerCase()))
    throw new Error(MESSAGE.Outside);
  const full = path.join(project, relative);
  const found = await lstat(full).catch(() => null);
  if (!found?.isFile()) throw new Error(MESSAGE.Missing(`${RES}${relative}`));
  if (!(await realInside(project, full))) throw new Error(MESSAGE.Outside);
  return `${RES}${relative}`;
}

/** The layer's path in the scene, "." when the call names none. */
function nodePath(value: unknown): string {
  if (value === undefined) return ".";
  if (typeof value !== "string" || !NODE_PATH.test(value.trim())) throw new Error(MESSAGE.BadNode);
  return value.trim();
}

/** The call's arguments checked against the project: throws the words that say what to fix. */
export async function tilesRequest(project: string, args: Record<string, unknown>): Promise<TilesRequest> {
  const node = nodePath(args.node);
  const checked = checkedPaint(args.paint);
  const scene = await sceneFile(project, args.scene);
  return { scene, node, kind: checked?.kind ?? null, paint: checked?.paint ?? null };
}

/**
 * The operations written where the script reads them, in the project's own `.godot` cache folder;
 * answers the file's `res://` path and how to remove it. Nothing is written for a read.
 */
export async function stageTileOps(
  project: string,
  paint: TilePaint | null,
): Promise<{ ops: string | null; remove: () => Promise<void> }> {
  if (paint === null) return { ops: null, remove: async () => {} };
  const folder = path.join(project, ...OPS_FOLDER);
  await mkdir(folder, { recursive: true });
  if (!(await realInside(project, folder))) throw new Error(MESSAGE.Outside);
  const name = `${randomUUID()}.json`;
  const file = path.join(folder, name);
  await writeFile(file, JSON.stringify(paint), { flag: "wx" });
  return { ops: `${RES}${OPS_FOLDER.join("/")}/${name}`, remove: () => rm(file, { force: true }) };
}

/** The tile job, headless in the project: it reads and writes only there. */
export function tilesCall(project: string, scripts: string, request: TilesRequest, ops: string | null): GodotCall {
  const script = path.join(scripts, TILES_SCRIPT);
  return {
    job: GodotJob.Tiles,
    args: [
      "--headless",
      "--path",
      project,
      "-s",
      script,
      "--",
      `scene=${request.scene}`,
      `node=${request.node}`,
      ...(request.kind ? [`kind=${request.kind}`] : []),
      ...(ops ? [`ops=${ops}`] : []),
    ],
    cwd: project,
    reads: [scripts],
    writes: [project],
    stagedInputs: [script],
    timeoutMs: TILES_TIMEOUT_MS,
    gpu: false,
  };
}

/** `text` as JSON, or null when it is none. */
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** What the tile script said the layer holds; throws why it changed nothing. */
export function tilesAnswer(output: string, timedOut: boolean): Record<string, unknown> {
  const done = DONE.exec(output);
  if (done) {
    const parsed = parsedJson(done[1] ?? "");
    if (isRecord(parsed)) return parsed;
    throw new Error(MESSAGE.Failed(MESSAGE.Unreadable));
  }
  if (timedOut) throw new Error(MESSAGE.TimedOut);
  throw new Error(MESSAGE.Failed(FAILED.exec(output)?.[1]?.trim() || MESSAGE.NothingSaid));
}
