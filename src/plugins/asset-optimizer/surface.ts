/**
 * How far one surface is from another. Points of each are measured against the nearest triangle of
 * the other, both ways: a lost part shows from the old surface, a new bulge from the new one. This is
 * the plugin's own measure, so the simplifier is not asked how well it did.
 */

/** Triangles as positions, three numbers a point, with three indices each. */
export interface Triangles {
  positions: Float64Array;
  indices: Uint32Array;
}

/** The most points measured one way; the surface is sampled evenly past it. */
const MAX_SAMPLES = 6000;
/** A box of the tree with this many triangles or fewer is not split further. */
const LEAF = 8;
const AXES = [0, 1, 2] as const;

type Point = [number, number, number];

const corner = ({ positions, indices }: Triangles, triangle: number, n: number): Point => {
  const at = (indices[triangle * 3 + n] ?? 0) * 3;
  return [positions[at] ?? 0, positions[at + 1] ?? 0, positions[at + 2] ?? 0];
};
const minus = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Point, b: Point): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const along = (a: Point, way: Point, share: number): Point => [
  a[0] + way[0] * share,
  a[1] + way[1] * share,
  a[2] + way[2] * share,
];
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const squared = (a: Point, b: Point) => {
  const way = minus(a, b);
  return dot(way, way);
};

/** The nearest point of a side, squared away. */
function toSide(p: Point, a: Point, b: Point): number {
  const side = minus(b, a);
  const length = dot(side, side);
  return squared(p, along(a, side, length > 0 ? clamp(dot(minus(p, a), side) / length) : 0));
}

/** The squared distance from a point to a triangle: to its plane when it lies over it, else to its nearest side. */
function toTriangle(p: Point, a: Point, b: Point, c: Point): number {
  const [ab, ac, ap] = [minus(b, a), minus(c, a), minus(p, a)];
  const [d1, d2, d3] = [dot(ab, ab), dot(ab, ac), dot(ac, ac)];
  const [e1, e2] = [dot(ab, ap), dot(ac, ap)];
  const flat = d1 * d3 - d2 * d2;
  if (flat > 0) {
    const v = (d3 * e1 - d2 * e2) / flat;
    const w = (d1 * e2 - d2 * e1) / flat;
    if (v >= 0 && w >= 0 && v + w <= 1) return squared(p, along(along(a, ab, v), ac, w));
  }
  return Math.min(toSide(p, a, b), toSide(p, b, c), toSide(p, c, a));
}

/** A box around triangles; a split one holds two smaller boxes, the last ones the triangles themselves. */
interface Box {
  low: Point;
  high: Point;
  halves: [Box, Box] | null;
  triangles: Uint32Array;
}

function boxOf(mesh: Triangles, triangles: Uint32Array): Box {
  const low: Point = [Infinity, Infinity, Infinity];
  const high: Point = [-Infinity, -Infinity, -Infinity];
  for (const triangle of triangles)
    for (const n of AXES) {
      const point = corner(mesh, triangle, n);
      for (const axis of AXES) {
        low[axis] = Math.min(low[axis], point[axis]);
        high[axis] = Math.max(high[axis], point[axis]);
      }
    }
  return { low, high, halves: null, triangles };
}

/** Triangles on one side of the middle and on the other, or cut in two where they all lie together. */
function parted(mesh: Triangles, { low, high, triangles }: Box): [Uint32Array, Uint32Array] {
  const sides = minus(high, low);
  const axis = AXES[sides.indexOf(Math.max(...sides))] ?? 0;
  const middle = ((low[axis] + high[axis]) / 2) * 3;
  const below = triangles.filter(
    (triangle) => AXES.reduce<number>((sum, n) => sum + corner(mesh, triangle, n)[axis], 0) < middle,
  );
  const together = below.length === 0 || below.length === triangles.length;
  if (together) return [triangles.subarray(0, triangles.length >> 1), triangles.subarray(triangles.length >> 1)];
  const isBelow = new Set(below);
  return [below, triangles.filter((triangle) => !isBelow.has(triangle))];
}

/** Split a box at the middle of its longest side until few triangles are left in each. */
function split(mesh: Triangles, box: Box): Box {
  if (box.triangles.length <= LEAF) return box;
  const [first, second] = parted(mesh, box);
  const halves: [Box, Box] = [split(mesh, boxOf(mesh, first)), split(mesh, boxOf(mesh, second))];
  return { ...box, halves, triangles: new Uint32Array() };
}

/** The squared distance from a point to a box, 0 inside it. */
function toBox(p: Point, { low, high }: Box): number {
  let sum = 0;
  for (const axis of AXES) sum += Math.max(low[axis] - p[axis], 0, p[axis] - high[axis]) ** 2;
  return sum;
}

/** The squared distance from a point to the nearest triangle in a box, or `best` when none is nearer. */
function nearest(mesh: Triangles, box: Box, p: Point, best: number): number {
  if (!box.halves) {
    let found = best;
    for (const triangle of box.triangles)
      found = Math.min(
        found,
        toTriangle(p, corner(mesh, triangle, 0), corner(mesh, triangle, 1), corner(mesh, triangle, 2)),
      );
    return found;
  }
  const near = box.halves.map((half) => ({ half, away: toBox(p, half) })).sort((a, b) => a.away - b.away);
  return near.reduce((found, { half, away }) => (away < found ? nearest(mesh, half, p, found) : found), best);
}

const countOf = ({ indices }: Triangles) => Math.floor(indices.length / 3);

/** Points spread over a surface: each triangle's corners and middle, evenly thinned. */
function samplesOf(mesh: Triangles): Point[] {
  const triangles = countOf(mesh);
  const step = Math.max(1, (triangles * 4) / MAX_SAMPLES);
  return Array.from({ length: Math.floor((triangles * 4) / step) }, (_, n) => {
    const at = Math.floor(n * step);
    const triangle = at >> 2;
    if (at % 4 < 3) return corner(mesh, triangle, at % 4);
    const [a, b, c] = [corner(mesh, triangle, 0), corner(mesh, triangle, 1), corner(mesh, triangle, 2)];
    return [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
  });
}

/** The farthest any sampled point of `from` is from `to`. */
function oneWay(from: Triangles, to: Triangles): number {
  const points = samplesOf(from);
  if (!points.length) return 0;
  if (!countOf(to)) return Infinity;
  const tree = split(
    to,
    boxOf(
      to,
      Uint32Array.from({ length: countOf(to) }, (_, n) => n),
    ),
  );
  return Math.sqrt(points.reduce((most, point) => Math.max(most, nearest(to, tree, point, Infinity)), 0));
}

/** How far apart two surfaces are at most, over points sampled on both. */
export const surfacesApart = (a: Triangles, b: Triangles): number => Math.max(oneWay(a, b), oneWay(b, a));

/** The length of the longest way through a surface's points. */
export function diagonalOf({ positions }: Pick<Triangles, "positions">): number {
  const low: Point = [Infinity, Infinity, Infinity];
  const high: Point = [-Infinity, -Infinity, -Infinity];
  for (const [n, value] of positions.entries()) {
    const axis = AXES[n % 3] ?? 0;
    low[axis] = Math.min(low[axis], value);
    high[axis] = Math.max(high[axis], value);
  }
  return positions.length ? Math.hypot(...minus(high, low)) : 0;
}
