/**
 * The check every result carries: the source and the written file are both read anew and compared.
 * A result that fails is kept, and marked as not to be used.
 */
import type { Document } from "@gltf-transform/core";
import { type MotionError, motionError } from "./compare-motion.ts";
import { usedExtensions } from "./extensions.ts";
import { type Facts, factsOf, firstDifference, Part } from "./facts.ts";
import type { GltfJson } from "./gltf-file.ts";
import { isOwnFile } from "./gltf-io.ts";
import { clipsOf, type NodeTree, treeOf } from "./pose.ts";
import type { Limits } from "./profiles.ts";
import { extentApart, extentOf, shapeError, shapesNotMeasured } from "./shapes.ts";
import { isWithin } from "./steps.ts";
import type { Validity } from "./validator.ts";

/** One version of a model, read for the comparison. */
export interface Version {
  document: Document;
  json: GltfJson;
  validity: Validity;
}

/** What the comparison found. */
export interface Check {
  passed: boolean;
  /** Why it did not pass, each in a sentence. */
  problems: string[];
  /** The parts that are the same in both. */
  kept: Part[];
  shape: { error: number; limit: number };
  motion: (MotionError & { limit: number }) | null;
  /** How far the model's box moved, as a share of its size. */
  bounds: number;
  /** What nobody checked here. */
  notChecked: string[];
}

const NAME_OF_PART: Readonly<Record<Part, string>> = {
  [Part.Nodes]: "The nodes (their names, extras or places)",
  [Part.Materials]: "The materials",
  [Part.Skins]: "The skeleton's bones",
  [Part.Shapes]: "The shapes (morph targets)",
  [Part.Animations]: "The animations (their names, lengths or what they move)",
};

const MESSAGE = {
  Changed: (part: Part) => `${NAME_OF_PART[part]} are not the same as in the source.`,
  NewErrors: (codes: string) => `The glTF validator finds errors the source does not have: ${codes}.`,
  CutShort: "The glTF validator stopped before the end of the result.",
  NewExtensions: (names: string) => `It uses extensions the source does not: ${names}.`,
  Shape: (error: number, limit: number) =>
    `The shape is ${error} of its size away from the source, over the limit of ${limit}.`,
  Motion: (clip: string, limit: number) => `The animation "${clip}" drifts past the limit of ${limit}.`,
  Bounds: "The model's size or place changed past the shape limit.",
  Look: "How it looks: normals, shading, texture seams and silhouettes need an eye.",
  Skinning: "How the simplified skin bends in poses: the shape was compared at rest and in the model's shapes only.",
  Coordinates: "Texture coordinates, normals, colours and skin weights, point by point.",
  Shapes: (count: number) => `${count} of the model's shapes: it has more than are measured one by one.`,
  OwnFiles: "The picture files it names: they stay as they are, outside the result.",
} as const;

/** Numbers as an answer shows them: four digits that say something. */
export const rounded = (value: number): number => Number(value.toPrecision(4));
/** Rounding of 32-bit numbers: a model that did not change can still be this far off. */
const NOISE = 1e-5;
/** Past a limit, or no number at all: a file can hold points that are none. */
const isPast = (value: number, limit: number): boolean => !(value <= limit + NOISE);

/** The kinds of errors only the result has, or has more of than the source had. */
function newErrors(before: Validity, after: Validity): string[] {
  const known = new Map(before.errorKinds.map((kind) => [kind.code, kind.orMore ? Infinity : kind.times]));
  return after.errorKinds.filter(({ code, times }) => times > (known.get(code) ?? 0)).map(({ code }) => code);
}

/** What the files say differently, part by part. */
function partProblems(before: Facts, after: Facts): Part[] {
  return Object.values(Part).filter((part) => firstDifference(before[part], after[part]) !== null);
}

function notChecked(tree: NodeTree, before: Version, isSimplified: boolean): string[] {
  const { document } = before;
  const shapes = shapesNotMeasured(tree);
  const isSkinned = document.getRoot().listSkins().length > 0;
  return [
    MESSAGE.Look,
    MESSAGE.Coordinates,
    ...(isSimplified && isSkinned ? [MESSAGE.Skinning] : []),
    ...(shapes ? [MESSAGE.Shapes(shapes)] : []),
    ...(document.getRoot().listTextures().some(isOwnFile) ? [MESSAGE.OwnFiles] : []),
  ];
}

/** The drift of the animations; none when the model has no animation. */
function motionOf(
  before: Version,
  after: Version,
  trees: readonly [NodeTree, NodeTree],
  size: number,
): MotionError | null {
  const clips = clipsOf(before.document, trees[0]);
  if (!clips.length) return null;
  return motionError({ tree: trees[0], clips }, { tree: trees[1], clips: clipsOf(after.document, trees[1]) }, size);
}

/** Compare a result with its source. */
export async function compare(
  before: Version,
  after: Version,
  limits: Limits,
  done: { partsMoved: boolean; isSimplified: boolean },
): Promise<Check> {
  const trees = [treeOf(before.document), treeOf(after.document)] as const;
  const extents = [extentOf(before.document, trees[0]), extentOf(after.document, trees[1])] as const;
  const [was, is] = [await factsOf(before.document, done.partsMoved), await factsOf(after.document, done.partsMoved)];
  const changed = partProblems(was, is);
  const errors = newErrors(before.validity, after.validity);
  const extensions = usedExtensions(after.json).filter((name) => !usedExtensions(before.json).includes(name));
  const shape = shapeError(trees[0], trees[1], done.partsMoved);
  const motion = motionOf(before, after, trees, extents[0].size);
  const bounds = extentApart(extents[0], extents[1]);
  const problems = [
    ...changed.map(MESSAGE.Changed),
    ...(errors.length ? [MESSAGE.NewErrors(errors.join(", "))] : []),
    ...(after.validity.cut && !before.validity.cut ? [MESSAGE.CutShort] : []),
    ...(extensions.length ? [MESSAGE.NewExtensions(extensions.join(", "))] : []),
    ...(isPast(shape, limits.shape) ? [MESSAGE.Shape(rounded(shape), limits.shape)] : []),
    ...(motion && !isWithin(motion, limits.motion + NOISE) ? [MESSAGE.Motion(motion.worst, limits.motion)] : []),
    ...(isPast(bounds, limits.shape) ? [MESSAGE.Bounds] : []),
  ];
  return {
    passed: problems.length === 0,
    problems,
    kept: Object.values(Part).filter((part) => !changed.includes(part)),
    shape: { error: rounded(shape), limit: limits.shape },
    motion: motion && { ...motion, move: rounded(motion.move), shapes: rounded(motion.shapes), limit: limits.motion },
    bounds: rounded(bounds),
    notChecked: notChecked(trees[0], before, done.isSimplified),
  };
}
