/**
 * A model's surfaces as plain triangles, at rest and with each of its shapes (morph targets) full on,
 * for measuring how far a changed model is from its source.
 */
import {
  type Accessor,
  type Document,
  type Mesh,
  type Primitive,
  Primitive as PrimitiveClass,
} from "@gltf-transform/core";
import { type Matrix, moved, type NodeTree, numbersOf, poseAt, multiply } from "./pose.ts";
import { diagonalOf, surfacesApart, type Triangles } from "./surface.ts";

const { TRIANGLES, TRIANGLE_STRIP, TRIANGLE_FAN } = PrimitiveClass.Mode;
/** The most shapes of one mesh measured one by one, and the most triangles those hold together. */
const MAX_SHAPES = 64;
const MAX_SHAPE_TRIANGLES = 3_000_000;

/** Whether a primitive is made of triangles: points and lines are left alone. */
export const isSurface = (primitive: Primitive): boolean =>
  [TRIANGLES, TRIANGLE_STRIP, TRIANGLE_FAN].some((mode) => mode === primitive.getMode()) &&
  primitive.getAttribute("POSITION") !== null;

/** A strip's or fan's corners as a list of triangles. */
function listed(corners: Uint32Array, mode: number): Uint32Array {
  if (mode === TRIANGLES) return corners;
  const triangles = Math.max(0, corners.length - 2);
  const at = (index: number) => corners[index] ?? 0;
  return Uint32Array.from({ length: triangles * 3 }, (_, n) => {
    const [triangle, place] = [Math.floor(n / 3), n % 3];
    return at(mode === TRIANGLE_FAN && place === 0 ? 0 : triangle + place);
  });
}

/** A primitive's triangles with one of its shapes full on, or at rest (null). */
export function trianglesOf(primitive: Primitive, shape: number | null): Triangles {
  const base = primitive.getAttribute("POSITION");
  const positions = base ? numbersOf(base) : new Float64Array();
  const delta: Accessor | null =
    shape === null ? null : (primitive.listTargets()[shape]?.getAttribute("POSITION") ?? null);
  if (delta) for (const [n, value] of numbersOf(delta).entries()) positions[n] = (positions[n] ?? 0) + value;
  const drawn = primitive.getIndices()?.getArray();
  const corners = drawn ? Uint32Array.from(drawn) : Uint32Array.from({ length: positions.length / 3 }, (_, n) => n);
  return { positions, indices: listed(corners, primitive.getMode()) };
}

/** Several surfaces as one. */
function together(parts: readonly Triangles[]): Triangles {
  const positions = new Float64Array(parts.reduce((sum, part) => sum + part.positions.length, 0));
  const indices = new Uint32Array(parts.reduce((sum, part) => sum + part.indices.length, 0));
  let [points, corners] = [0, 0];
  for (const part of parts) {
    positions.set(part.positions, points);
    for (const [n, index] of part.indices.entries()) indices[corners + n] = index + points / 3;
    points += part.positions.length;
    corners += part.indices.length;
  }
  return { positions, indices };
}

const surfacesOf = (mesh: Mesh) => mesh.listPrimitives().filter(isSurface);
const shapesIn = (mesh: Mesh) => Math.max(0, ...mesh.listPrimitives().map((one) => one.listTargets().length));
const meshTriangles = (mesh: Mesh, shape: number | null) =>
  together(surfacesOf(mesh).map((primitive) => trianglesOf(primitive, shape)));

/** How many of a mesh's shapes are measured: all, or as many as the limits allow. */
export function measuredShapes(shapes: number, triangles: number): number {
  return Math.min(shapes, MAX_SHAPES, Math.floor(MAX_SHAPE_TRIANGLES / Math.max(1, triangles)));
}

/** At rest (null), then each measured shape. */
const restAndShapes = (shapes: number, triangles: number): Array<number | null> => [
  null,
  ...Array.from({ length: measuredShapes(shapes, triangles) }, (_, n) => n),
];

const trianglesIn = ({ indices }: Triangles) => indices.length / 3;

/** A primitive at rest and in every shape that is measured. */
export const primitiveShapes = (primitive: Primitive): Triangles[] => {
  const rest = trianglesOf(primitive, null);
  const shapes = measuredShapes(primitive.listTargets().length, trianglesIn(rest));
  return [rest, ...Array.from({ length: shapes }, (_, n) => trianglesOf(primitive, n))];
};

/** How far a primitive is from what {@link primitiveShapes} kept of it, as a share of `size`. */
export const primitiveApart = (before: readonly Triangles[], after: Primitive, size: number): number =>
  Math.max(...before.map((was, n) => surfacesApart(was, trianglesOf(after, n === 0 ? null : n - 1)))) / size;

export const meshSize = (mesh: Mesh): number => diagonalOf(meshTriangles(mesh, null)) || 1;

/** How far two versions of a mesh are apart, as a share of the mesh's own size. */
function meshApart(before: Mesh, after: Mesh): number {
  const rest = meshTriangles(before, null);
  const apart = restAndShapes(shapesIn(before), trianglesIn(rest)).map((shape) =>
    surfacesApart(meshTriangles(before, shape), meshTriangles(after, shape)),
  );
  return Math.max(...apart) / (diagonalOf(rest) || 1);
}

/** Every surface of a model in its place in the world, for a model whose parts were joined across nodes. */
function wholeModel(tree: NodeTree): Triangles {
  const { world } = poseAt(tree, null, 0);
  const parts = tree.nodes.flatMap((node, place) => {
    const mesh = node.getMesh();
    const matrix = world[place];
    if (!mesh || !matrix || node.getSkin()) return [];
    const { positions, indices } = meshTriangles(mesh, null);
    const placed = new Float64Array(positions.length);
    for (let at = 0; at < positions.length; at += 3) placed.set(moved(matrix, positions.subarray(at, at + 3)), at);
    return [{ positions: placed, indices }];
  });
  return together(parts);
}

/** How far a model's surfaces are from its source's: mesh by mesh, and as a whole when parts moved between nodes. */
export function shapeError(before: NodeTree, after: NodeTree, partsMoved: boolean): number {
  const compared = new Map<Mesh, number>();
  for (const [place, node] of before.nodes.entries()) {
    const [was, is] = [node.getMesh(), after.nodes[place]?.getMesh()];
    const perNode = was && is && !compared.has(was) && !(partsMoved && !node.getSkin());
    if (perNode) compared.set(was, meshApart(was, is));
  }
  const whole = partsMoved ? wholeModel(before) : null;
  const apart = whole ? surfacesApart(whole, wholeModel(after)) / (diagonalOf(whole) || 1) : 0;
  return Math.max(apart, ...compared.values());
}

/** The least and the most place of a model at rest on each axis, skins applied, and its longest way through. */
export interface Extent {
  low: number[];
  high: number[];
  size: number;
}

/** A skin's matrix for each joint at rest. */
function jointMatrices(document: Document, tree: NodeTree, world: readonly Matrix[]) {
  const places = new Map(tree.nodes.map((node, place) => [node, place]));
  return new Map(
    document
      .getRoot()
      .listSkins()
      .map((skin) => {
        const inverse = skin.getInverseBindMatrices();
        const numbers = inverse ? numbersOf(inverse) : null;
        const joints = skin.listJoints().map((joint, n) => {
          const at = world[places.get(joint) ?? -1];
          return at && numbers ? multiply(at, numbers.subarray(n * 16, n * 16 + 16)) : at;
        });
        return [skin, joints] as const;
      }),
  );
}

/** Each point of a skinned primitive where its joints put it. */
function skinned(
  primitive: Primitive,
  joints: ReadonlyArray<Matrix | undefined>,
  seen: (point: number[]) => void,
): void {
  const [places, numbers, weights] = ["POSITION", "JOINTS_0", "WEIGHTS_0"].map((name) => {
    const accessor = primitive.getAttribute(name);
    return accessor ? numbersOf(accessor) : new Float64Array();
  });
  for (let n = 0; places && n * 3 < places.length; n++) {
    const point = places.subarray(n * 3, n * 3 + 3);
    const at = [0, 0, 0];
    for (let k = 0; k < 4; k++) {
      const matrix = joints[numbers?.[n * 4 + k] ?? 0];
      const weight = weights?.[n * 4 + k] ?? 0;
      if (matrix && weight)
        for (const [axis, value] of moved(matrix, point).entries()) at[axis] = (at[axis] ?? 0) + value * weight;
    }
    seen(at);
  }
}

/** Every point a model draws, at rest. */
function eachPoint(document: Document, tree: NodeTree, seen: (point: readonly number[]) => void): void {
  const { world } = poseAt(tree, null, 0);
  const skins = jointMatrices(document, tree, world);
  for (const [place, node] of tree.nodes.entries()) {
    const [matrix, skin] = [world[place], node.getSkin()];
    const joints = skin ? skins.get(skin) : undefined;
    for (const primitive of node.getMesh()?.listPrimitives() ?? []) {
      if (joints) skinned(primitive, joints, seen);
      else if (matrix) placed(primitive, matrix, seen);
    }
  }
}

/** Where a model is at rest, from every point it draws; from its nodes when it draws nothing. */
export function extentOf(document: Document, tree: NodeTree): Extent {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  const seen = (point: readonly number[]) => {
    for (const [axis, value] of point.entries()) {
      low[axis] = Math.min(low[axis] ?? value, value);
      high[axis] = Math.max(high[axis] ?? value, value);
    }
  };
  eachPoint(document, tree, seen);
  if (low[0] === Infinity) for (const matrix of poseAt(tree, null, 0).world) seen([...matrix.subarray(12, 15)]);
  const size = Math.hypot(...high.map((value, axis) => value - (low[axis] ?? 0)));
  return { low, high, size: Number.isFinite(size) && size > 0 ? size : 1 };
}

/** Each point of a still primitive in the world. */
function placed(primitive: Primitive, matrix: Matrix, seen: (point: number[]) => void): void {
  const accessor = primitive.getAttribute("POSITION");
  const positions = accessor ? numbersOf(accessor) : new Float64Array();
  for (let at = 0; at < positions.length; at += 3) seen(moved(matrix, positions.subarray(at, at + 3)));
}

/** The farthest a side of the model's box moved, as a share of its size. */
export const extentApart = (before: Extent, after: Extent): number =>
  Math.max(
    ...before.low.map((value, axis) => Math.abs(value - (after.low[axis] ?? 0))),
    ...before.high.map((value, axis) => Math.abs(value - (after.high[axis] ?? 0))),
  ) / before.size;

/** Shapes of the model's meshes that were not measured one by one. */
export const shapesNotMeasured = (tree: NodeTree): number =>
  [...new Set(tree.nodes.map((node) => node.getMesh()))].reduce((sum, mesh) => {
    const shapes = mesh ? shapesIn(mesh) : 0;
    return mesh && shapes ? sum + shapes - measuredShapes(shapes, trianglesIn(meshTriangles(mesh, null))) : sum;
  }, 0);
