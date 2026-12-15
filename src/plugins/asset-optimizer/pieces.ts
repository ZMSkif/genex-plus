/**
 * The separate pieces of a surface: leaves, rivets, shards that touch nothing else. One that is small or
 * close to its neighbours can vanish while every distance stays within the limit, so they are counted
 * by themselves.
 */
import type { Triangles } from "./surface.ts";

/** Points by their place: a seam splits a point's numbers, not the surface. */
function placesOf({ positions }: Triangles): (index: number) => string {
  return (index) => `${positions[index * 3]},${positions[index * 3 + 1]},${positions[index * 3 + 2]}`;
}

/** The places of each triangle's corners, without the triangles that are only a line or a point. */
function cornersOf(surface: Triangles): string[][] {
  const placeOf = placesOf(surface);
  const corners: string[][] = [];
  for (let at = 0; at < surface.indices.length; at += 3) {
    const places = [...surface.indices.subarray(at, at + 3)].map(placeOf);
    if (new Set(places).size === 3) corners.push(places);
  }
  return corners;
}

/** Which piece each place of a surface belongs to, named by one of the piece's places. */
function piecesOf(surface: Triangles): Map<string, string> {
  const above = new Map<string, string>();
  const topOf = (place: string): string => {
    let top = place;
    for (let next = above.get(top); next !== undefined && next !== top; next = above.get(top)) {
      above.set(top, above.get(next) ?? next);
      top = next;
    }
    return top;
  };
  for (const [first = "", ...others] of cornersOf(surface)) {
    const top = topOf(first);
    above.set(top, top);
    for (const other of others) above.set(topOf(other), top);
  }
  return new Map([...above.keys()].map((place) => [place, topOf(place)]));
}

/**
 * How many separate pieces of a surface have no triangle left in its simpler version. For a simplifier
 * that keeps points where they are, as meshopt's does.
 */
export function lostPieces(before: Triangles, after: Triangles): number {
  const pieces = piecesOf(before);
  const left = new Set(cornersOf(after).flatMap((places) => places.map((place) => pieces.get(place))));
  return [...new Set(pieces.values())].filter((piece) => !left.has(piece)).length;
}
