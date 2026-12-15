/**
 * What is done to a model, in order: repeated data once, identical points once, keys that say nothing
 * new dropped, fewer triangles, fewer surfaces, and what nothing uses dropped. Nodes keep their names,
 * their extras and their places; a step that would go past the profile's limit is taken back.
 */
import { type Accessor, type Document, type Node, type Primitive, PropertyType } from "@gltf-transform/core";
import { dedup, join, prune, resample, simplifyPrimitive, unpartition, weldPrimitive } from "@gltf-transform/functions";
import { MeshoptSimplifier } from "meshoptimizer/simplifier";
import { type MotionError, motionError } from "./compare-motion.ts";
import { lostPieces } from "./pieces.ts";
import { clipsOf, treeOf } from "./pose.ts";
import { Join, type Limits } from "./profiles.ts";
import { extentOf, isSurface, meshSize, primitiveApart, primitiveShapes, trianglesOf } from "./shapes.ts";

/** What to do to one model. */
export interface Plan {
  resample: boolean;
  join: Join;
  /** The share of the triangles to keep, 1 to keep them all. */
  ratio: number;
  limits: Limits;
}

/** What a step could not do, in words for the answer. */
const MESSAGE = {
  KeysKept: "Animation keys were kept: thinning them moved the animation past the profile's limit.",
  ShapeLimit: (parts: number) =>
    `${parts} ${parts === 1 ? "surface stays" : "surfaces stay"} above the asked triangle count: fewer triangles changed the shape past the profile's limit, or lost separate pieces.`,
} as const;

/** How far keys may be thinned: first as the library does it, then ten times more carefully. */
const KEY_TOLERANCES = [1e-4, 1e-5] as const;
/** How many times a simplification past the limit is tried again with half the allowed error. */
const SHAPE_TRIES = 5;
/** A primitive with fewer triangles is left as it is: it has no triangle to spare. */
const FEW_TRIANGLES = 24;

/**
 * The simplifier, told to keep folds: without it a thin closed piece (a leaf, a shard, a strap with
 * two sides) costs nothing to flatten, and disappears.
 */
const simplifier = {
  ...MeshoptSimplifier,
  simplify: (
    ...[indices, positions, stride, count, error, flags = []]: Parameters<typeof MeshoptSimplifier.simplify>
  ) => MeshoptSimplifier.simplify(indices, positions, stride, count, error, [...flags, "PreserveFolds"]),
};

const hasExtras = (holder: { getExtras(): object }) => Object.keys(holder.getExtras()).length > 0;
const hasPlaces = (primitive: Primitive) => primitive.getAttribute("POSITION") !== null;

/** Repeated data once. Named things stay apart, and meshes do when any says more than its shape. */
async function once(document: Document): Promise<void> {
  await document.transform(dedup({ propertyTypes: [ACCESSOR, TEXTURE] }));
  const kinds = document.getRoot().listMeshes().some(hasExtras)
    ? [MATERIAL, PropertyType.SKIN]
    : [MATERIAL, MESH, PropertyType.SKIN];
  await document.transform(dedup({ propertyTypes: kinds, keepUniqueNames: true }));
}

/** What may be dropped when nothing uses it. Skins are not in it: one no mesh wears still tells Godot which nodes are bones. */
const { ACCESSOR, ANIMATION, BUFFER, CAMERA, MATERIAL, MESH, NODE, PRIMITIVE, PRIMITIVE_TARGET, TEXTURE } =
  PropertyType;
const DROPPED_UNUSED = [
  NODE,
  MESH,
  CAMERA,
  PRIMITIVE,
  PRIMITIVE_TARGET,
  ANIMATION,
  MATERIAL,
  TEXTURE,
  ACCESSOR,
  BUFFER,
];

/** What nothing uses, gone; empty nodes, attributes and plain-coloured textures stay. */
const unused = (document: Document) =>
  document.transform(
    prune({
      propertyTypes: DROPPED_UNUSED,
      keepLeaves: true,
      keepAttributes: true,
      keepSolidTextures: true,
      keepExtras: true,
    }),
  );

const primitivesOf = (document: Document): Primitive[] =>
  document
    .getRoot()
    .listMeshes()
    .flatMap((mesh) => mesh.listPrimitives())
    .filter(hasPlaces);

/** Thin the animations' keys, more carefully when the motion drifts, and not at all when it still does. */
async function thinKeys(document: Document, limit: number, original: () => Promise<Document>): Promise<string[]> {
  if (!document.getRoot().listAnimations().length) return [];
  const source = await original();
  const tree = treeOf(source);
  const before = { tree, clips: clipsOf(source, tree) };
  const { size } = extentOf(source, tree);
  const saved = samplersOf(document).map((sampler) => {
    const [input, output] = [keptAccessor(sampler.getInput()), keptAccessor(sampler.getOutput())];
    return () => sampler.setInput(input()).setOutput(output());
  });
  for (const tolerance of KEY_TOLERANCES) {
    await document.transform(resample({ tolerance, cleanup: false }));
    const now = treeOf(document);
    if (isWithin(motionError(before, { tree: now, clips: clipsOf(document, now) }, size), limit)) return [];
    for (const putBack of saved) putBack();
  }
  return [MESSAGE.KeysKept];
}

const samplersOf = (document: Document) =>
  document
    .getRoot()
    .listAnimations()
    .flatMap((animation) => animation.listSamplers());

/** Whether a motion's differences are both within a limit. */
export const isWithin = ({ move, shapes }: MotionError, limit: number): boolean => Math.max(move, shapes) <= limit;

/**
 * An accessor to put back later: the library frees one it finds unused, so a copy is kept (over the
 * same numbers) and every time a new copy of it is handed out.
 */
function keptAccessor(accessor: Accessor | null): () => Accessor | null {
  const kept = accessor?.clone() ?? null;
  return () => kept?.clone() ?? null;
}

/** Something that names its data: a primitive, or one of its shapes. */
interface Holder {
  listSemantics(): string[];
  getAttribute(name: string): Accessor | null;
  setAttribute(name: string, accessor: Accessor | null): unknown;
}

/** A primitive's drawing data as it was, to put back. */
function keeper(primitive: Primitive): () => void {
  const indices = keptAccessor(primitive.getIndices());
  const mode = primitive.getMode();
  const holders: Holder[] = [primitive, ...primitive.listTargets()];
  const attributes = holders.flatMap((holder) =>
    holder.listSemantics().map((name) => ({ holder, name, kept: keptAccessor(holder.getAttribute(name)) })),
  );
  return () => {
    primitive.setIndices(indices()).setMode(mode);
    for (const { holder, name, kept } of attributes) holder.setAttribute(name, kept());
  };
}

/**
 * Fewer triangles in one primitive, within the limit; answers whether the asked count was reached.
 * Open edges stay where they are: no gap opens between two surfaces. No separate piece may disappear.
 */
function simplifyOne(primitive: Primitive, ratio: number, limit: number, size: number): boolean {
  const before = primitiveShapes(primitive);
  const [rest] = before;
  const triangles = (rest?.indices.length ?? 0) / 3;
  if (!rest || triangles < FEW_TRIANGLES) return true;
  const restore = keeper(primitive);
  const positions = Float32Array.from(rest.positions);
  const scale = MeshoptSimplifier.getScale(positions, 3) || 1;
  let error = (limit * size) / scale;
  for (let left = SHAPE_TRIES; left > 0; left--) {
    simplifyPrimitive(primitive, { simplifier, ratio, error, lockBorder: true });
    const is = (primitive.getIndices()?.getCount() ?? 0) / 3;
    const isWhole = is > 0 && lostPieces(rest, trianglesOf(primitive, null)) === 0;
    const fits = isWhole && primitiveApart(before, primitive, size) <= limit;
    if (fits) return is <= triangles * ratio + 1;
    restore();
    error /= 2;
  }
  return false;
}

/** Fewer triangles everywhere, as far as the limit allows. */
async function simplify(document: Document, ratio: number, limit: number): Promise<string[]> {
  await MeshoptSimplifier.ready;
  let above = 0;
  for (const mesh of document.getRoot().listMeshes()) {
    const size = meshSize(mesh);
    const surfaces = mesh.listPrimitives().filter(isSurface);
    above += surfaces.filter((primitive) => !simplifyOne(primitive, ratio, limit, size)).length;
  }
  return above ? [MESSAGE.ShapeLimit(above)] : [];
}

/** Whether a node may give its surfaces to a neighbour: nothing is written on it that says otherwise. */
const isPlainPart = (node: Node): boolean => {
  const mesh = node.getMesh();
  const isMarked = hasExtras(node) || node.listExtensions().length > 0 || (mesh !== null && hasExtras(mesh));
  return !isMarked && (mesh?.listPrimitives().every(hasPlaces) ?? false);
};

/** Fewer surfaces, as far as the plan allows; a node left without its surfaces stays, empty. */
async function joinSurfaces(document: Document, how: Join): Promise<void> {
  if (how === Join.Off) return;
  const keepMeshes = how === Join.Surfaces;
  const filter = keepMeshes ? (node: Node) => node.getMesh()?.listPrimitives().every(hasPlaces) ?? false : isPlainPart;
  await document.transform(join({ keepMeshes, cleanup: false, filter }));
  for (const node of document.getRoot().listNodes())
    if (node.getMesh()?.listPrimitives().length === 0) node.setMesh(null);
}

/** Do the plan to a document; answers what it could not do. `original` reads the source anew, to compare with. */
export async function optimize(document: Document, plan: Plan, original: () => Promise<Document>): Promise<string[]> {
  await once(document);
  for (const primitive of primitivesOf(document)) weldPrimitive(primitive);
  const said = plan.resample ? await thinKeys(document, plan.limits.motion, original) : [];
  if (plan.ratio < 1) said.push(...(await simplify(document, plan.ratio, plan.limits.shape)));
  await joinSurfaces(document, plan.join);
  await once(document);
  await unused(document);
  await document.transform(unpartition());
  return said;
}
