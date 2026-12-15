/**
 * A model posed at a moment of one of its animations, by this plugin's own arithmetic: each node's
 * place in the world and the weight of each shape. Two versions of a model are compared pose by
 * pose, so the library that thins the keys is not asked how well it did.
 */
import type { Accessor, Animation, AnimationSampler, Document, Node } from "@gltf-transform/core";

/** A column-major 4 by 4 matrix. */
export type Matrix = Float64Array;
const ROTATION_SIZE = 4;
const IDENTITY = Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** The nodes of a document's scenes in the order they hang, each with its parent's place in the list. */
export interface NodeTree {
  nodes: Node[];
  parents: number[];
}

export function treeOf(document: Document): NodeTree {
  const tree: NodeTree = { nodes: [], parents: [] };
  const places = new Map<Node, number>();
  const visit = (node: Node, parent: number) => {
    if (places.has(node)) return;
    const place = tree.nodes.push(node) - 1;
    places.set(node, place);
    tree.parents.push(parent);
    for (const child of node.listChildren()) visit(child, place);
  };
  for (const scene of document.getRoot().listScenes()) for (const child of scene.listChildren()) visit(child, -1);
  return tree;
}

/** An accessor's numbers as they are meant, whatever they are stored as. */
export function numbersOf(accessor: Accessor): Float64Array {
  const each = accessor.getElementSize();
  const numbers = new Float64Array(accessor.getCount() * each);
  const element: number[] = new Array(each).fill(0);
  for (let index = 0; index < accessor.getCount(); index++)
    numbers.set(accessor.getElement(index, element), index * each);
  return numbers;
}

/** One animated property of one node. */
interface Track {
  path: string;
  kind: string;
  times: Float64Array;
  values: Float64Array;
  /** How many numbers the property has. */
  size: number;
}

/** An animation ready to be posed: each node's tracks by its place in the tree, and every key's time. */
export interface Clip {
  name: string;
  tracks: Map<number, Track[]>;
  times: Float64Array;
  seconds: number;
}

const Interpolation = { Step: "STEP", Cubic: "CUBICSPLINE" } as const;
/** A cubic key holds a value with a slope before it and one after. */
const CUBIC_PARTS = 3;

function trackOf(path: string, sampler: AnimationSampler): Track | null {
  const [input, output] = [sampler.getInput(), sampler.getOutput()];
  if (!input?.getCount() || !output) return null;
  const times = numbersOf(input);
  const values = numbersOf(output);
  const kind = sampler.getInterpolation();
  const perKey = values.length / times.length;
  return { path, kind, times, values, size: kind === Interpolation.Cubic ? perKey / CUBIC_PARTS : perKey };
}

/** One animation over the places its nodes have in the tree. */
function clipOf(animation: Animation, places: ReadonlyMap<Node, number>): Clip {
  const tracks = new Map<number, Track[]>();
  const moments = new Set<number>();
  for (const channel of animation.listChannels()) {
    const [node, sampler, path] = [channel.getTargetNode(), channel.getSampler(), channel.getTargetPath()];
    const place = node ? places.get(node) : undefined;
    const track = sampler && path ? trackOf(path, sampler) : null;
    if (place === undefined || !track) continue;
    tracks.set(place, [...(tracks.get(place) ?? []), track]);
    for (const time of track.times) moments.add(time);
  }
  const times = Float64Array.from(moments).sort();
  return { name: animation.getName(), tracks, times, seconds: times.at(-1) ?? 0 };
}

/** A document's animations over its tree. */
export function clipsOf(document: Document, tree: NodeTree): Clip[] {
  const places = new Map(tree.nodes.map((node, place) => [node, place]));
  return document
    .getRoot()
    .listAnimations()
    .map((animation) => clipOf(animation, places));
}

/** The last key at or before the moment. */
function keyBefore(times: Float64Array, time: number): number {
  let [low, high] = [0, times.length - 1];
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((times[middle] ?? 0) <= time) low = middle;
    else high = middle - 1;
  }
  return low;
}

function normalized(values: number[]): number[] {
  const length = Math.hypot(...values) || 1;
  return values.map((value) => value / length);
}

/** Between two rotations along the shorter way, as glTF asks. */
function slerp(from: number[], to: number[], share: number): number[] {
  const dot = from.reduce((sum, value, index) => sum + value * (to[index] ?? 0), 0);
  const turn = Math.acos(Math.min(1, Math.abs(dot)));
  const sign = dot < 0 ? -1 : 1;
  const straight = Math.sin(turn) < 1e-6;
  const first = straight ? 1 - share : Math.sin((1 - share) * turn) / Math.sin(turn);
  const second = (straight ? share : Math.sin(share * turn) / Math.sin(turn)) * sign;
  return normalized(from.map((value, index) => value * first + (to[index] ?? 0) * second));
}

/** A cubic key pair at a share of the way, by glTF's Hermite formula. */
function cubic({ values, size }: Track, key: number, share: number, span: number): number[] {
  const at = (index: number, part: number, n: number) => values[(index * CUBIC_PARTS + part) * size + n] ?? 0;
  const [two, three] = [share ** 2, share ** 3];
  return Array.from(
    { length: size },
    (_, n) =>
      (2 * three - 3 * two + 1) * at(key, 1, n) +
      span * (three - 2 * two + share) * at(key, 2, n) +
      (3 * two - 2 * three) * at(key + 1, 1, n) +
      span * (three - two) * at(key + 1, 0, n),
  );
}

/** A track's value at a moment. */
function valueAt(track: Track, time: number): number[] {
  const { times, values, size, kind, path } = track;
  const key = keyBefore(times, time);
  const part = kind === Interpolation.Cubic ? CUBIC_PARTS : 1;
  const middle = kind === Interpolation.Cubic ? size : 0;
  const keyValue = (index: number) =>
    Array.from(values.subarray(index * size * part + middle, index * size * part + middle + size));
  const start = times[key] ?? 0;
  const span = (times[key + 1] ?? start) - start;
  const held = span <= 0 || time <= start || kind === Interpolation.Step;
  if (held) return keyValue(key);
  const share = Math.min(1, (time - start) / span);
  const isTurn = path === "rotation" && size === ROTATION_SIZE;
  if (kind === Interpolation.Cubic)
    return isTurn ? normalized(cubic(track, key, share, span)) : cubic(track, key, share, span);
  const [from, to] = [keyValue(key), keyValue(key + 1)];
  return isTurn ? slerp(from, to, share) : from.map((value, index) => value + ((to[index] ?? 0) - value) * share);
}

/** A node's own matrix from its place, turn and size. */
export function localMatrix(
  place: number[],
  [x = 0, y = 0, z = 0, w = 1]: number[],
  [sx = 1, sy = 1, sz = 1]: number[],
): Matrix {
  return Float64Array.from([
    (1 - 2 * (y * y + z * z)) * sx,
    2 * (x * y + z * w) * sx,
    2 * (x * z - y * w) * sx,
    0,
    2 * (x * y - z * w) * sy,
    (1 - 2 * (x * x + z * z)) * sy,
    2 * (y * z + x * w) * sy,
    0,
    2 * (x * z + y * w) * sz,
    2 * (y * z - x * w) * sz,
    (1 - 2 * (x * x + y * y)) * sz,
    0,
    place[0] ?? 0,
    place[1] ?? 0,
    place[2] ?? 0,
    1,
  ]);
}

export function multiply(a: Matrix, b: ArrayLike<number>): Matrix {
  const product = new Float64Array(16);
  for (let column = 0; column < 4; column++)
    for (let row = 0; row < 4; row++)
      for (let n = 0; n < 4; n++)
        product[column * 4 + row] = (product[column * 4 + row] ?? 0) + (a[n * 4 + row] ?? 0) * (b[column * 4 + n] ?? 0);
  return product;
}

/** A point through a matrix. */
export const moved = (
  m: ArrayLike<number>,
  [x = 0, y = 0, z = 0]: ArrayLike<number> & Iterable<number>,
): [number, number, number] => {
  const row = (n: number) => (m[n] ?? 0) * x + (m[n + 4] ?? 0) * y + (m[n + 8] ?? 0) * z + (m[n + 12] ?? 0);
  return [row(0), row(1), row(2)];
};

/** Every node's place in the world, and the shape weights an animation sets. */
export interface Pose {
  world: Matrix[];
  weights: Map<number, number[]>;
}

/** The model at a moment of a clip, or at rest without one. */
export function poseAt({ nodes, parents }: NodeTree, clip: Clip | null, time: number): Pose {
  const world: Matrix[] = [];
  const weights = new Map<number, number[]>();
  for (const [place, node] of nodes.entries()) {
    const set = new Map((clip?.tracks.get(place) ?? []).map((track) => [track.path, valueAt(track, time)]));
    const own = localMatrix(
      set.get("translation") ?? node.getTranslation(),
      set.get("rotation") ?? node.getRotation(),
      set.get("scale") ?? node.getScale(),
    );
    const shape = set.get("weights");
    if (shape) weights.set(place, shape);
    const parent = parents[place] ?? -1;
    world.push(multiply(world[parent] ?? IDENTITY, own));
  }
  return { world, weights };
}
