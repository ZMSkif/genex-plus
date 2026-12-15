/**
 * What the plugin asks a worker and what comes back. Types and one word list only, so the backend
 * does not carry the model library with it.
 */
import type { Check } from "./check.ts";
import type { AnimationFact, RepeatedData, TextureFact } from "./measure.ts";
import type { ModelCosts } from "./costs.ts";
import type { Budget, Limits, Steps } from "./profiles.ts";
import type { ShownValidity } from "./validator.ts";

/** What a worker is asked: to look at one model, or to optimize it. */
export const Work = { Analyze: "analyze", Optimize: "optimize" } as const;

export interface AnalyzeRequest {
  work: typeof Work.Analyze;
  project: string;
  file: string;
}

export interface OptimizeRequest {
  work: typeof Work.Optimize;
  project: string;
  file: string;
  budget: Budget;
  steps: Steps;
  limits: Limits;
  /** The share of the triangles to keep, instead of the budget. */
  ratio: number | null;
}

/** One version of a model in numbers. */
export interface Measures extends ModelCosts {
  /** The file and the files it names, in bytes. */
  bytes: number;
  /** Null when the animations could not be read. */
  animationKeys: number | null;
  /** Null when there is no texture whose size could be read. */
  largestTextureSide: number | null;
}

export interface Analysis {
  measures: Measures;
  validity: ShownValidity;
  /** What is inside, or null when the data is stored in a way this plugin does not unpack. */
  contents: { textures: TextureFact[]; animations: AnimationFact[]; repeated: RepeatedData } | null;
  extensions: string[];
  /** Extensions that keep Godot from reading the model. */
  unreadByGodot: string[];
  /** Why optimizing would leave this model alone, or null. */
  notOptimizable: string | null;
}

export interface Optimized {
  /** The result, or null when there was nothing to gain. */
  glb: Uint8Array | null;
  before: Measures;
  after: Measures;
  check: Check;
  validity: { before: ShownValidity; after: ShownValidity };
  said: string[];
  /** Picture files the result names, as the source does: it works beside its source only. */
  ownFiles: string[];
}
