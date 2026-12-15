/** What an agent asked for, checked: the profile, and what it changes for this one call. */
import type { PluginObjectArgument, PluginScalar } from "../../plugin-sdk/index.d.ts";
import { budgetFor, type GameProfiles, isJoin, isProfileId, Join, PROFILE_IDS, type ProfileId } from "./profiles.ts";
import type { OptimizeRequest } from "./work.ts";
import { Work } from "./work.ts";

export type ToolArgs = Record<string, PluginScalar | PluginObjectArgument>;

const MAX_TRIANGLES = 100_000_000;
const LEAST_RATIO = 0.01;

const MESSAGE = {
  NoProfile: `No quality profile is chosen for this game. Name one in profile (${PROFILE_IDS.join(", ")}), or the person picks one on Asset Optimizer's page.`,
  UnknownProfile: (asked: string) => `${JSON.stringify(asked.slice(0, 60))} is no profile: ${PROFILE_IDS.join(", ")}.`,
  BadRatio: `ratio is the share of the triangles to keep, from ${LEAST_RATIO} to 1.`,
  BadTriangles: `triangles is a whole number from 1 to ${MAX_TRIANGLES}.`,
  OneOfTwo: "Give ratio or triangles, not both.",
  BadJoin: `join is one of ${Object.values(Join).join(", ")}.`,
} as const;

export const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The profile a call names, else the game's own, else null. */
export function profileOf(game: GameProfiles, asked: unknown): ProfileId | null {
  const named = textOf(asked);
  if (!named) return game.use;
  if (!isProfileId(named)) throw new Error(MESSAGE.UnknownProfile(named));
  return named;
}

/** What one call changes of its profile. */
export interface Asked {
  profile: ProfileId;
  ratio: number | null;
  triangles: number | null;
  join: Join | null;
}

function numberOf(value: unknown, isGood: (value: number) => boolean, refusal: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !isGood(value)) throw new Error(refusal);
  return value;
}

/** The arguments of optimize-models, checked before any file is read. */
export function askedOf(game: GameProfiles, args: ToolArgs): Asked {
  const profile = profileOf(game, args.profile);
  if (!profile) throw new Error(MESSAGE.NoProfile);
  const ratio = numberOf(args.ratio, (value) => value >= LEAST_RATIO && value <= 1, MESSAGE.BadRatio);
  const isCount = (value: number) => Number.isInteger(value) && value >= 1 && value <= MAX_TRIANGLES;
  const triangles = numberOf(args.triangles, isCount, MESSAGE.BadTriangles);
  if (ratio !== null && triangles !== null) throw new Error(MESSAGE.OneOfTwo);
  const join = textOf(args.join) || null;
  if (join !== null && !isJoin(join)) throw new Error(MESSAGE.BadJoin);
  return { profile, ratio, triangles, join };
}

/** The work on one model: the game's budget for it, with what the call changes. */
export function optimizeRequest(project: string, file: string, game: GameProfiles, asked: Asked): OptimizeRequest {
  const { steps, limits } = game.profiles[asked.profile];
  const budget = budgetFor(game, asked.profile, file);
  return {
    work: Work.Optimize,
    project,
    file,
    budget: { ...budget, triangles: asked.triangles ?? budget.triangles },
    steps: { ...steps, join: asked.join ?? steps.join, simplify: steps.simplify || asked.triangles !== null },
    limits,
    ratio: asked.ratio,
  };
}
