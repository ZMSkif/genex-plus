/** A model held against its budget, and what can be done about each part it is over in. */
import type { ModelCosts } from "./costs.ts";
import type { Budget } from "./profiles.ts";

/** One part of a budget a model is over in. */
export interface Over {
  what: keyof Budget;
  is: number;
  budget: number;
}

/** What is measured against a budget; a texture's side is null when it is not known. */
export type Costs = Pick<ModelCosts, "triangles" | "surfaces" | "bones"> & { largestTextureSide: number | null };

/** Where a model is over its budget, the worst first. */
export function overBudget(costs: Costs, budget: Budget): Over[] {
  const measured: Array<[keyof Budget, number | null]> = [
    ["triangles", costs.triangles],
    ["surfaces", costs.surfaces],
    ["bones", costs.bones],
    ["textureSide", costs.largestTextureSide],
  ];
  const over = measured.flatMap(([what, is]): Over[] => {
    const most = budget[what];
    return is !== null && most !== null && is > most ? [{ what, is, budget: most }] : [];
  });
  return over.sort((a, b) => b.is / b.budget - a.is / a.budget);
}

const ADVICE: Readonly<Record<keyof Budget, string>> = {
  triangles:
    "triangles: optimize-models with a profile that simplifies, or a ratio of your own; Blender Production's auto_retopo or make_lods when the shape needs more care.",
  surfaces:
    "surfaces: each is a draw call. join merges those that share a material; fewer materials is work in Blender.",
  bones: "bones: this plugin removes none. Take out helper and end bones in Blender, then check the animations.",
  textureSide:
    "textureSide: this plugin does not resize textures. Limit the imported size instead: godot__audit-assets on the picture, then godot__apply-import-settings with process/size_limit. A texture inside a GLB becomes a picture file beside it when Godot imports it.",
};

/** What helps with the parts models are over in, each once. */
export const adviceFor = (over: readonly Over[]): string[] => [...new Set(over.map(({ what }) => ADVICE[what]))];
