/**
 * A model file taken apart before any library sees it: the GLB container or the glTF text, its JSON
 * checked for the shape and the sizes the steps after it count on. A model is somebody else's file:
 * a few bytes can ask for billions of points, a node can be its own child, a picture can name an
 * address. Whatever is past a limit is refused here, in words that say what is wrong.
 */
import type { GLTF } from "@gltf-transform/core";
import { isJsonObject } from "../../substrate/fsx.ts";

export type GltfJson = GLTF.IGLTF;

const MIB = 1024 * 1024;
/** The largest model file, and the largest JSON inside one. */
export const MAX_MODEL_BYTES = 256 * MIB;
const MAX_JSON_BYTES = 64 * MIB;
/** How many of each thing a model may hold, how deep its nodes may hang, and how many numbers in all. */
const MAX_ITEMS = {
  accessors: 100_000,
  animations: 4096,
  bufferViews: 200_000,
  buffers: 256,
  cameras: 1024,
  images: 1024,
  materials: 4096,
  meshes: 50_000,
  nodes: 50_000,
  samplers: 4096,
  scenes: 256,
  skins: 1024,
  textures: 4096,
} as const;
const MAX_DEPTH = 512;
const MAX_NUMBERS = 150_000_000;

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const GLB_HEADER_BYTES = 12;
const CHUNK_HEADER_BYTES = 8;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
/** How many numbers one element of each accessor type holds. */
const NUMBERS_IN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 } as const;

const MESSAGE = {
  NotGlb: "it is not a GLB of glTF 2.0",
  CutShort: "the file is cut short",
  NotJson: "its JSON can't be read",
  JsonTooLarge: `its JSON is over ${MAX_JSON_BYTES / MIB} MiB`,
  NotGltf2: "it is not glTF 2.0 (asset.version)",
  BadList: (name: string) => `its "${name}" is no list of objects`,
  TooMany: (name: string, count: number, most: number) => `it holds ${count} ${name}, more than ${most}`,
  BadCount: (index: number) => `accessor ${index} has no sensible count or type`,
  TooManyNumbers: `its accessors hold more than ${MAX_NUMBERS / 1_000_000} million numbers`,
  Loop: "a node hangs below itself, or below two others",
  TooDeep: `its nodes hang more than ${MAX_DEPTH} deep`,
} as const;

/** Why a model was not read or not changed, as the code an answer carries. */
export const Refusal = {
  /** The file is no glTF this plugin can read. */
  Broken: "broken-file",
  /** It asks for more than this plugin reads. */
  TooLarge: "too-large",
  /** It needs something Godot can't read. */
  GodotCannotRead: "godot-cannot-read",
  /** It uses something a rewrite would lose. */
  WouldLose: "would-lose-data",
  /** It names a file that is not there, outside the project, on the network or behind a link. */
  OutsideFile: "unusable-file",
  /** The work ran past its time. */
  TooSlow: "too-slow",
} as const;
export type Refusal = (typeof Refusal)[keyof typeof Refusal];

/** A model refused, with its code; the message is the reason alone, without the file's name. */
export class ModelRefused extends Error {
  readonly code: Refusal;
  constructor(code: Refusal, message: string) {
    super(message);
    this.name = "ModelRefused";
    this.code = code;
  }
}

const broken = (message: string) => new ModelRefused(Refusal.Broken, message);
const tooLarge = (message: string) => new ModelRefused(Refusal.TooLarge, message);

/** A model taken apart: its JSON, and a GLB's own binary piece. */
export interface ModelParts {
  json: unknown;
  bin: Uint8Array | null;
}

function parsed(bytes: Uint8Array): unknown {
  if (bytes.length > MAX_JSON_BYTES) throw tooLarge(MESSAGE.JsonTooLarge);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw broken(MESSAGE.NotJson);
  }
}

/** The container's pieces, each checked to lie inside the file. */
function chunks(bytes: Uint8Array): Array<{ type: number; body: Uint8Array }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const isGlb = bytes.length >= GLB_HEADER_BYTES && view.getUint32(0, true) === GLB_MAGIC;
  if (!isGlb || view.getUint32(4, true) !== GLB_VERSION) throw broken(MESSAGE.NotGlb);
  const found: Array<{ type: number; body: Uint8Array }> = [];
  // glTF has two pieces, the JSON and the binary one; anything after them is not read.
  for (let at = GLB_HEADER_BYTES; at + CHUNK_HEADER_BYTES <= bytes.length && found.length < 2; ) {
    const from = at + CHUNK_HEADER_BYTES;
    const length = view.getUint32(at, true);
    if (from + length > bytes.length) throw broken(MESSAGE.CutShort);
    found.push({ type: view.getUint32(at + 4, true), body: bytes.subarray(from, from + length) });
    at = from + length;
  }
  return found;
}

/** Take a `.glb` or `.gltf` file apart. */
export function modelParts(bytes: Uint8Array, isGlb: boolean): ModelParts {
  if (!isGlb) return { json: parsed(bytes), bin: null };
  const [first, second] = chunks(bytes);
  if (first?.type !== CHUNK_JSON) throw broken(MESSAGE.NotGlb);
  return { json: parsed(first.body), bin: second?.type === CHUNK_BIN ? second.body : null };
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isJsonObject) : []);

/** Each list is one of objects, and no longer than its limit. */
function checkLists(json: Record<string, unknown>): void {
  for (const [name, most] of Object.entries(MAX_ITEMS)) {
    const list = json[name];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every(isJsonObject)) throw broken(MESSAGE.BadList(name));
    if (list.length > most) throw tooLarge(MESSAGE.TooMany(name, list.length, most));
  }
}

/** The accessors' numbers, counted before anything makes room for them. */
function checkNumbers(json: Record<string, unknown>): void {
  let numbers = 0;
  for (const [index, { count, type }] of listOf(json.accessors).entries()) {
    const each =
      typeof type === "string" && Object.hasOwn(NUMBERS_IN, type) && NUMBERS_IN[type as keyof typeof NUMBERS_IN];
    if (!each || !isCount(count)) throw broken(MESSAGE.BadCount(index));
    numbers += count * each;
    if (numbers > MAX_NUMBERS) throw tooLarge(MESSAGE.TooManyNumbers);
  }
}

/** The children a node names that are there. */
const childrenOf = (node: Record<string, unknown> | undefined): number[] =>
  Array.isArray(node?.children) ? node.children.filter(isCount) : [];

/** Each node's parent; a node below two others, or below itself, is refused. */
function parentsOf(nodes: readonly Record<string, unknown>[]): Map<number, number> {
  const parents = new Map<number, number>();
  for (const [index, node] of nodes.entries()) {
    for (const child of childrenOf(node)) {
      if (parents.has(child) || child === index) throw broken(MESSAGE.Loop);
      parents.set(child, index);
    }
  }
  return parents;
}

/** The tree of nodes ends, and not too deep. */
function checkTree(json: Record<string, unknown>): void {
  const nodes = listOf(json.nodes);
  const parents = parentsOf(nodes);
  for (const start of nodes.keys()) {
    let depth = 0;
    for (let at: number | undefined = start; at !== undefined; at = parents.get(at))
      depth = stepDown(depth, nodes.length);
  }
}

/** One step deeper into the tree: past the number of nodes it goes round, past the limit it is too deep. */
function stepDown(depth: number, nodes: number): number {
  if (depth >= nodes) throw broken(MESSAGE.Loop);
  if (depth >= MAX_DEPTH) throw tooLarge(MESSAGE.TooDeep);
  return depth + 1;
}

/** The JSON as a glTF 2.0 document whose lists, counts and tree are within limits. */
export function checkedDocument(json: unknown): GltfJson {
  if (!isJsonObject(json)) throw broken(MESSAGE.NotJson);
  const version = isJsonObject(json.asset) ? json.asset.version : null;
  if (typeof version !== "string" || !/^2\.\d+$/.test(version)) throw broken(MESSAGE.NotGltf2);
  checkLists(json);
  checkNumbers(json);
  checkTree(json);
  return json as unknown as GltfJson;
}

/** The addresses a document's buffers and pictures name, each once; data inside the file is none. */
export function namedFiles(json: GltfJson): string[] {
  const named = [...(json.buffers ?? []), ...(json.images ?? [])].map(({ uri }) => uri);
  return [...new Set(named.filter((uri): uri is string => typeof uri === "string" && !/^data:/i.test(uri)))];
}
