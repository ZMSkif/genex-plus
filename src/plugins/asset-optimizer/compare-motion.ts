/**
 * How far an optimized model's animations drift from its source's: both are posed at the moments of
 * the source's keys, and every node is followed, with a point beside it that shows a turn or a
 * change of size. The answer is a share of the model's size, or of a shape's full weight.
 */
import { type Clip, type Matrix, type NodeTree, poseAt } from "./pose.ts";

/** The most nodes posed in one comparison, and the moments a clip is looked at: the least and the most. */
const MAX_POSED = 4_000_000;
const MOMENTS = { least: 24, most: 400 } as const;
/** How far beside a node its turn is judged, as a share of the model's size: about a hand from an elbow. */
const REACH = 0.15;

export interface MotionError {
  /** The farthest any node was from its place, as a share of the model's size. */
  move: number;
  /** The largest difference of a shape's weight, where 1 is the full shape. */
  shapes: number;
  /** The clip with the largest difference. */
  worst: string;
  /** How many moments were compared, in all clips. */
  moments: number;
}

/** A model ready to be compared: its nodes and its clips. */
export interface Moving {
  tree: NodeTree;
  clips: Clip[];
}

/** A clip's moments to look at: its keys, evenly thinned when there are too many. */
function momentsOf({ times }: Clip, most: number): number[] {
  if (times.length <= most) return [...times];
  return Array.from({ length: most }, (_, n) => times[Math.round((n * (times.length - 1)) / (most - 1))] ?? 0);
}

const axis = (m: Matrix, column: number): number[] => [
  m[column * 4] ?? 0,
  m[column * 4 + 1] ?? 0,
  m[column * 4 + 2] ?? 0,
];
const apart = (a: readonly number[], b: readonly number[]) => Math.hypot(...a.map((value, n) => value - (b[n] ?? 0)));

/** How far apart two places of a node are, with a point beside it that shows its turn and size. */
function nodeApart(a: Matrix, b: Matrix, reach: number): number {
  const turns = [0, 1, 2].map((column) => {
    const [was, is] = [axis(a, column), axis(b, column)];
    const length = Math.hypot(...was);
    return length > 0 ? apart(was, is) / length : apart(was, is);
  });
  return apart(axis(a, 3), axis(b, 3)) + reach * Math.max(...turns);
}

/** The largest differences of one clip at one moment. */
function momentApart(before: Moving, after: Moving, index: number, time: number, size: number) {
  const was = poseAt(before.tree, before.clips[index] ?? null, time);
  const is = poseAt(after.tree, after.clips[index] ?? null, time);
  let move = 0;
  for (const [place, matrix] of was.world.entries()) {
    const other = is.world[place];
    if (other) move = Math.max(move, nodeApart(matrix, other, size * REACH) / size);
  }
  let shapes = 0;
  for (const [place, weights] of was.weights)
    for (const [n, weight] of weights.entries())
      shapes = Math.max(shapes, Math.abs(weight - (is.weights.get(place)?.[n] ?? 0)));
  return { move, shapes };
}

/** Compare every clip of two versions of a model whose nodes and clips are in the same order. */
export function motionError(before: Moving, after: Moving, size: number): MotionError {
  const worst: MotionError = { move: 0, shapes: 0, worst: "", moments: 0 };
  const perClip = Math.floor(MAX_POSED / Math.max(1, before.clips.length * before.tree.nodes.length));
  const most = Math.min(MOMENTS.most, Math.max(MOMENTS.least, perClip));
  for (const [index, clip] of before.clips.entries()) {
    for (const time of momentsOf(clip, most)) {
      const { move, shapes } = momentApart(before, after, index, time, size);
      if (Math.max(move, shapes) > Math.max(worst.move, worst.shapes)) worst.worst = clip.name;
      worst.move = Math.max(worst.move, move);
      worst.shapes = Math.max(worst.shapes, shapes);
      worst.moments += 1;
    }
  }
  return worst;
}
