/**
 * Between a model's bytes and the library's document. The library is never handed a path or an
 * address: this module gives it the JSON and the bytes of every file the model names, already
 * checked. A result is always one plain GLB; a picture the source kept as a file of its own stays
 * that file, so models that share a texture go on sharing it.
 */
import {
  BufferUtils,
  type Document,
  type JSONDocument,
  Logger,
  type Texture,
  Verbosity,
  WebIO,
} from "@gltf-transform/core";
import { errorMessage } from "../../shared/errors.ts";
import { carriedExtensions } from "./extensions.ts";
import {
  checkedDocument,
  type GltfJson,
  MAX_MODEL_BYTES,
  ModelRefused,
  modelParts,
  namedFiles,
  Refusal,
} from "./gltf-file.ts";
import { checkRanges } from "./gltf-ranges.ts";
import { isGlbFile, readNamed } from "./model-files.ts";

/** The library's name for a GLB's own binary piece. */
const GLB_BUFFER = "@glb.bin";
const JSON_CHUNK_AT = 12;
const CHUNK_HEADER_BYTES = 8;
const JSON_PAD = 0x20;
const WORD = 4;
/** Stands in for a picture kept as its own file while the library writes; its piece is taken out again. */
const PLACEHOLDER = new Uint8Array(WORD);

const MESSAGE = {
  Unreadable: (why: string) => `it can't be read: ${why}`,
  TooMuch: `the model and the files it names are over ${MAX_MODEL_BYTES / 1024 / 1024} MiB together`,
} as const;

/** A model's checked JSON with the bytes of everything it names. */
export interface LoadedModel {
  json: GltfJson;
  resources: Record<string, Uint8Array>;
  /** The file's own bytes and those of the files it names. */
  totalBytes: number;
}

/** Gather a model from its bytes: the JSON checked, every file it names read from inside the project. */
export async function loadModel(project: string, file: string, bytes: Uint8Array): Promise<LoadedModel> {
  const { json: raw, bin } = modelParts(bytes, isGlbFile(file));
  const json = checkedDocument(raw);
  const resources: Record<string, Uint8Array> = bin ? { [GLB_BUFFER]: bin } : {};
  let totalBytes = bytes.length;
  for (const uri of namedFiles(json)) {
    const named = await readNamed(project, file, uri, MAX_MODEL_BYTES);
    totalBytes += named.length;
    if (totalBytes > MAX_MODEL_BYTES) throw new ModelRefused(Refusal.TooLarge, MESSAGE.TooMuch);
    resources[uri] = named;
  }
  checkRanges(
    json,
    (json.buffers ?? []).map(({ uri }) => bytesOf(uri, resources)),
  );
  return { json, resources, totalBytes };
}

/** How many bytes a buffer really has: of the GLB's own piece, of a file, or written into its address. */
function bytesOf(uri: string | undefined, resources: LoadedModel["resources"]): number {
  const named = resources[uri ?? GLB_BUFFER];
  if (named || !uri) return named?.length ?? 0;
  try {
    return BufferUtils.createBufferFromDataURI(uri).length;
  } catch {
    return 0;
  }
}

const modelIo = () => new WebIO().setLogger(new Logger(Verbosity.SILENT)).registerExtensions(carriedExtensions());

/** A fresh document of a loaded model; its bytes are copied, so no two documents share them. */
export async function readDocument({ json, resources }: LoadedModel): Promise<Document> {
  try {
    // The library's own type asks for a plain ArrayBuffer behind every view, which a file's bytes have.
    const source = { json: structuredClone(json), resources: structuredClone(resources) } as JSONDocument;
    return withoutMadeUpNames(json, await modelIo().readJSON(source));
  } catch (error) {
    throw new ModelRefused(Refusal.Broken, MESSAGE.Unreadable(errorMessage(error)));
  }
}

/**
 * The library numbers the shapes of a mesh whose file names none, and would write the numbers as their
 * names. Godot calls them `morph_0` and so on, and animations and scripts use that, so they stay nameless.
 */
function withoutMadeUpNames(json: GltfJson, document: Document): Document {
  for (const [index, mesh] of document.getRoot().listMeshes().entries()) {
    if (json.meshes?.[index]?.extras?.targetNames) continue;
    for (const primitive of mesh.listPrimitives()) for (const target of primitive.listTargets()) target.setName("");
  }
  return document;
}

/** The library's JSON with what it adds taken out: empty node lists, which glTF does not allow, and empty shape names. */
function tidied(json: GltfJson): GltfJson {
  const scenes: Array<{ nodes?: number[] }> = json.scenes ?? [];
  for (const scene of scenes) if (scene.nodes?.length === 0) delete scene.nodes;
  for (const mesh of json.meshes ?? []) {
    const { targetNames, ...extras } = mesh.extras ?? {};
    const isNameless = Array.isArray(targetNames) && targetNames.every((name) => name === "");
    if (!isNameless) continue;
    if (Object.keys(extras).length) mesh.extras = extras;
    else delete mesh.extras;
  }
  return json;
}

/** A document as the library writes it, for comparing two documents in one form. */
export const documentJson = async (document: Document): Promise<GltfJson> =>
  tidied((await modelIo().writeJSON(document, { basename: "model" })).json);

/** Whether the source kept this picture as a file of its own. */
export const isOwnFile = (texture: Texture): boolean => texture.getURI() !== "";

/** Every bufferView number in the JSON, through `move`. */
function moveBufferViews(json: GltfJson, move: (view: number) => number): void {
  const holders = (json.accessors ?? []).flatMap((accessor) => [
    accessor,
    ...(accessor.sparse ? [accessor.sparse.indices, accessor.sparse.values] : []),
  ]);
  for (const holder of [...holders, ...(json.images ?? [])])
    if (holder.bufferView !== undefined) holder.bufferView = move(holder.bufferView);
}

/** The JSON with each picture of its own named by its address again, and its placeholder's view gone. */
function nameOwnFiles(json: GltfJson, addresses: ReadonlyMap<number, string>): GltfJson {
  const dropped = new Set<number>();
  for (const [index, uri] of addresses) {
    const image = json.images?.[index];
    if (image?.bufferView === undefined) continue;
    dropped.add(image.bufferView);
    delete image.bufferView;
    delete image.mimeType;
    image.uri = uri;
  }
  const kept = (json.bufferViews ?? []).map((_, index) => index).filter((index) => !dropped.has(index));
  const places = new Map(kept.map((from, to) => [from, to]));
  moveBufferViews(json, (view) => places.get(view) ?? view);
  json.bufferViews = json.bufferViews?.filter((_, index) => !dropped.has(index));
  return json;
}

/** A GLB with another JSON in the place of its own. */
function withJson(glb: Uint8Array, json: GltfJson): Uint8Array {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const rest = glb.subarray(JSON_CHUNK_AT + CHUNK_HEADER_BYTES + view.getUint32(JSON_CHUNK_AT, true));
  const text = new TextEncoder().encode(JSON.stringify(json));
  const length = Math.ceil(text.length / WORD) * WORD;
  const from = JSON_CHUNK_AT + CHUNK_HEADER_BYTES;
  const made = new Uint8Array(from + length + rest.length).fill(JSON_PAD, from, from + length);
  made.set(glb.subarray(0, from));
  made.set(text, from);
  made.set(rest, from + length);
  const header = new DataView(made.buffer);
  header.setUint32(WORD * 2, made.length, true);
  header.setUint32(JSON_CHUNK_AT, length, true);
  return made;
}

/** The document as one plain GLB; its pictures' bytes are gone from it afterwards. */
export async function writeGlb(document: Document): Promise<Uint8Array> {
  const root = document.getRoot();
  const textures = root.listTextures();
  // The library writes pictures into a buffer, and a file that kept all its data in its JSON has none.
  if (textures.length && !root.listBuffers().length) document.createBuffer();
  const addresses = new Map<number, string>();
  for (const [index, texture] of textures.entries()) {
    if (!isOwnFile(texture)) continue;
    addresses.set(index, texture.getURI());
    texture.setImage(PLACEHOLDER.slice());
  }
  const glb = await modelIo().writeBinary(document);
  const json = tidied(checkedDocument(modelParts(glb, true).json));
  return withJson(glb, nameOwnFiles(json, addresses));
}
