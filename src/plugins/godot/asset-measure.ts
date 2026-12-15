/**
 * What one imported file costs: a texture's video memory on a computer and on a phone, a glTF or OBJ
 * model's points, triangles and surfaces, a WAV sound's length and channels, and the size of what
 * Godot imported it as. Nothing is run and nothing is written; what the file doesn't tell is null.
 */
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { glbJsonLength } from "../../shared/model-rig.ts";
import { isJsonObject } from "../../substrate/fsx.ts";
import { type ImportFile, Importer, readImport } from "./import-file.ts";
import { readTextureHeader, TEXTURE_HEADER_BYTES, type TextureHeader } from "./imported-size.ts";
import { bytesOf, importedFile, pieceOf } from "./project-files.ts";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_BYTES = 64 * 1024 * 1024;
const MAX_SOUND_BYTES = 64 * 1024 * 1024;
const GLB_HEADER_BYTES = 20;
const STAMP_CHARS = 16;
const TRIANGLE_CORNERS = 3;
/** glTF's primitive modes that draw triangles: a list (the usual one), a strip and a fan. */
const TRIANGLE_LIST = 4;
const TRIANGLE_RUNS: ReadonlySet<unknown> = new Set([5, 6]);
/** The glTF extensions Godot 4.7 reads: a model that requires another isn't imported. */
const READ_EXTENSIONS: ReadonlySet<string> = new Set([
  "GODOT_single_root",
  "KHR_animation_pointer",
  "KHR_lights_punctual",
  "KHR_materials_emissive_strength",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_unlit",
  "KHR_node_visibility",
  "KHR_texture_transform",
  "KHR_texture_basisu",
  "EXT_texture_webp",
  "OMI_collider",
  "OMI_physics_body",
  "OMI_physics_shape",
]);
/** A texture's imported file for a computer, the best first, and for a phone. */
const DESKTOP_PATHS = ["bptc", "s3tc", ""] as const;
const PHONE_PATHS = ["astc", "etc2", ""] as const;
/** A WAV's format tags for plain samples, and the sample size whose channels are compared. */
const WAV_PCM = 1;
const WAV_EXTENSIBLE = 0xfffe;
const SIXTEEN_BITS = 16;

/** A file with an `.import` beside it, as the audit and the settings tool both read it. */
export type Imported = {
  /** The source file, relative to the project. */
  file: string;
  import: ImportFile;
  /** The `.import` file's own bytes. */
  bytes: Buffer;
  /** Names this very state of the `.import` and its source: another one means either changed since. */
  stamp: string;
  /** The source's bytes on disk. */
  sourceBytes: number;
};

/** The file's `.import`, read; null when it has none or either isn't a plain file. */
export async function readImported(project: string, file: string): Promise<Imported | null> {
  const bytes = await bytesOf(project, `${file}.import`, MAX_IMPORT_BYTES);
  const read = bytes && readImport(bytes.toString("utf8"));
  const source = await lstat(path.join(project, ...file.split("/"))).catch(() => null);
  if (!bytes || !read || !source?.isFile()) return null;
  const stamp = createHash("sha256").update(bytes).update(`\n${source.size} ${source.mtimeMs}`).digest("hex");
  return { file, import: read, bytes, stamp: stamp.slice(0, STAMP_CHARS), sourceBytes: source.size };
}

/** One texture's imported files, for a computer and for a phone; null where Godot made none. */
export type TextureCost = { desktop: TextureHeader | null; phone: TextureHeader | null };

async function firstHeader(
  project: string,
  read: ImportFile,
  variants: readonly string[],
): Promise<TextureHeader | null> {
  for (const variant of variants) {
    const file = importedFile(read.paths.get(variant) ?? "");
    const bytes = file && (await pieceOf(project, file, 0, TEXTURE_HEADER_BYTES));
    const header = bytes && readTextureHeader(bytes);
    if (header) return header;
  }
  return null;
}

/** A texture's video memory as Godot imported it. */
export async function textureCost(project: string, read: ImportFile): Promise<TextureCost> {
  return {
    desktop: await firstHeader(project, read, DESKTOP_PATHS),
    phone: await firstHeader(project, read, PHONE_PATHS),
  };
}

/** The bytes of everything Godot made of a file. Null when nothing is there. */
export async function importedBytes(project: string, read: ImportFile): Promise<number | null> {
  const sizes: number[] = [];
  for (const named of read.paths.values()) {
    const file = importedFile(named);
    const info = file ? await lstat(path.join(project, ...file.split("/"))).catch(() => null) : null;
    if (info?.isFile()) sizes.push(info.size);
  }
  return sizes.length ? sizes.reduce((sum, size) => sum + size, 0) : null;
}

/** What a model draws, each mesh counted once; `unread` are extensions it requires and Godot can't read. */
export type ModelCost = { vertices: number; triangles: number; surfaces: number; unread: string[] };

const listOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isJsonObject) : []);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** How many triangles a primitive of this mode draws from its corners. */
function trianglesOf(mode: unknown, corners: number): number {
  if (mode === TRIANGLE_LIST) return Math.floor(corners / TRIANGLE_CORNERS);
  return TRIANGLE_RUNS.has(mode) ? Math.max(0, corners - 2) : 0;
}

/** A glTF document's counts. */
function gltfCost(doc: unknown): ModelCost | null {
  if (!isJsonObject(doc)) return null;
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const countOf = (index: unknown): number => {
    const accessor: unknown = isCount(index) ? accessors[index] : null;
    return isJsonObject(accessor) && isCount(accessor.count) ? accessor.count : 0;
  };
  const primitives = listOf(doc.meshes).flatMap((mesh) => listOf(mesh.primitives));
  const cost = { vertices: 0, triangles: 0, surfaces: primitives.length };
  for (const { attributes, indices, mode = TRIANGLE_LIST } of primitives) {
    const vertices = isJsonObject(attributes) ? countOf(attributes.POSITION) : 0;
    cost.vertices += vertices;
    cost.triangles += trianglesOf(mode, indices === undefined ? vertices : countOf(indices));
  }
  const required: unknown[] = Array.isArray(doc.extensionsRequired) ? doc.extensionsRequired : [];
  const unread = required.filter((name): name is string => typeof name === "string" && !READ_EXTENSIONS.has(name));
  return { ...cost, unread };
}

/** An OBJ's counts: its points, its faces cut into triangles, and a surface for each material used. */
function objCost(text: string): ModelCost {
  const cost = { vertices: 0, triangles: 0, surfaces: 0 };
  for (const line of text.split("\n")) {
    if (line.startsWith("v ")) cost.vertices += 1;
    if (line.startsWith("f ")) cost.triangles += Math.max(0, line.trim().split(/\s+/).length - TRIANGLE_CORNERS);
    if (line.startsWith("usemtl ")) cost.surfaces += 1;
  }
  return { ...cost, surfaces: Math.max(1, cost.surfaces), unread: [] };
}

function parsed(bytes: Buffer | null): unknown {
  try {
    return bytes && JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
}

/** A model's counts; null for a file that can't be counted here (FBX, .blend, a broken one). */
export async function modelCost(project: string, file: string): Promise<ModelCost | null> {
  const extension = path.posix.extname(file).toLowerCase();
  if (extension === ".gltf") return gltfCost(parsed(await bytesOf(project, file, MAX_MODEL_BYTES)));
  if (extension === ".obj") {
    const bytes = await bytesOf(project, file, MAX_MODEL_BYTES);
    return bytes && objCost(bytes.toString("latin1"));
  }
  if (extension !== ".glb") return null;
  const header = await pieceOf(project, file, 0, GLB_HEADER_BYTES);
  const length = header && glbJsonLength(header);
  if (!length || length > MAX_MODEL_BYTES) return null;
  return gltfCost(parsed(await pieceOf(project, file, GLB_HEADER_BYTES, length)));
}

/** A WAV sound: its length, its channels, and whether both hold the same sound (null when not told). */
export type SoundCost = { seconds: number; channels: number; sameChannels: boolean | null };

type WavFormat = { tag: number; channels: number; rate: number; bits: number };

/** Whether a 16-bit stereo sound's two channels are equal, sample by sample. */
function equalChannels(data: Buffer): boolean {
  for (let at = 0; at + 4 <= data.length; at += 4) if (data.readInt16LE(at) !== data.readInt16LE(at + 2)) return false;
  return true;
}

/** The format piece of a WAV, or null when it is cut short. */
function wavFormat(body: Buffer): WavFormat | null {
  if (body.length < 16) return null;
  return {
    tag: body.readUInt16LE(0),
    channels: body.readUInt16LE(2),
    rate: body.readUInt32LE(4),
    bits: body.readUInt16LE(14),
  };
}

/** The sound of a WAV's data piece, or null when its format makes no sense. */
function wavSound({ tag, channels, rate, bits }: WavFormat, data: Buffer): SoundCost | null {
  const frame = (channels * bits) / 8;
  if (frame <= 0 || rate <= 0) return null;
  const plain = tag === WAV_PCM || tag === WAV_EXTENSIBLE;
  const comparable = plain && channels === 2 && bits === SIXTEEN_BITS;
  const seconds = Math.round((data.length / frame / rate) * 100) / 100;
  return { seconds, channels, sameChannels: comparable ? equalChannels(data) : null };
}

/** A WAV's length and channels from its `fmt ` and `data` pieces. */
function wavCost(bytes: Buffer): SoundCost | null {
  if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE") return null;
  let format: WavFormat | null = null;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const name = bytes.toString("latin1", at, at + 4);
    const length = bytes.readUInt32LE(at + 4);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (name === "fmt ") format = wavFormat(body);
    if (name === "data") return format && wavSound(format, body);
    at += 8 + length + (length % 2);
  }
  return null;
}

/** A WAV source's length and channels, or null when it isn't one this can read. */
export async function soundCost(project: string, file: string): Promise<SoundCost | null> {
  const bytes = await bytesOf(project, file, MAX_SOUND_BYTES);
  return bytes && wavCost(bytes);
}

/** Whether an importer makes a model. */
export const isModel = (importer: string): boolean => importer === Importer.Scene || importer === Importer.Obj;
