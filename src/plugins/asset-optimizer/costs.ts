/**
 * What a model costs to draw, counted from its JSON alone: triangles, surfaces and bones as one copy
 * of it has them. No library and no binary data, so a folder of models is looked through quickly.
 */
import type { GltfJson } from "./gltf-file.ts";

const TRIANGLE_LIST = 4;
/** glTF's triangle strips and fans. */
const TRIANGLE_RUNS: ReadonlySet<number> = new Set([5, 6]);

/** What one copy of a model draws and holds. */
export interface ModelCosts {
  triangles: number;
  /** Triangles in the file, each mesh once, however many nodes show it. */
  trianglesInFile: number;
  vertices: number;
  surfaces: number;
  bones: number;
  animations: number;
}

/** The triangles and points of one primitive. */
function primitiveCost(json: GltfJson, primitive: NonNullable<GltfJson["meshes"]>[number]["primitives"][number]) {
  const countOf = (index: number | undefined) => (index === undefined ? 0 : (json.accessors?.[index]?.count ?? 0));
  const vertices = countOf(primitive.attributes?.POSITION);
  const corners = primitive.indices === undefined ? vertices : countOf(primitive.indices);
  const mode = primitive.mode ?? TRIANGLE_LIST;
  if (mode === TRIANGLE_LIST) return { vertices, triangles: Math.floor(corners / 3) };
  return { vertices, triangles: TRIANGLE_RUNS.has(mode) ? Math.max(0, corners - 2) : 0 };
}

/** A document's costs, from its JSON alone. */
export function costsOf(json: GltfJson): ModelCosts {
  const meshes = (json.meshes ?? []).map(({ primitives }) => {
    const all = (Array.isArray(primitives) ? primitives : []).map((one) => primitiveCost(json, one));
    return {
      surfaces: all.length,
      triangles: all.reduce((sum, { triangles }) => sum + triangles, 0),
      vertices: all.reduce((sum, { vertices }) => sum + vertices, 0),
    };
  });
  const shown = (json.nodes ?? []).flatMap(({ mesh }) => (mesh === undefined ? [] : [meshes[mesh]])).filter(Boolean);
  const joints = (json.skins ?? []).flatMap((skin) => (Array.isArray(skin.joints) ? skin.joints : []));
  return {
    triangles: shown.reduce((sum, mesh) => sum + (mesh?.triangles ?? 0), 0),
    trianglesInFile: meshes.reduce((sum, { triangles }) => sum + triangles, 0),
    vertices: meshes.reduce((sum, { vertices }) => sum + vertices, 0),
    surfaces: shown.reduce((sum, mesh) => sum + (mesh?.surfaces ?? 0), 0),
    bones: new Set(joints).size,
    animations: json.animations?.length ?? 0,
  };
}
