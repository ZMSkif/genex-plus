/**
 * The quality profiles and the game's own budgets. The defaults here are starting points Genex
 * picked, each with its reason; none was measured on a device. A game keeps its numbers in
 * `asset-optimizer/profiles.json`, a file a person or an agent edits, and this module checks every
 * value it reads there.
 */
import { isJsonObject } from "../../substrate/fsx.ts";

/** The profiles, by the ids the tools and the file use. */
export const ProfileId = {
  Master: "master",
  MobileLow: "mobile-low",
  MobileMedium: "mobile-medium",
  MobileHigh: "mobile-high",
  PcLow: "pc-low",
  PcHigh: "pc-high",
  Ultra: "ultra",
  Web: "web",
  Custom: "custom",
} as const;
export type ProfileId = (typeof ProfileId)[keyof typeof ProfileId];
export const PROFILE_IDS: readonly ProfileId[] = Object.values(ProfileId);
export const isProfileId = (value: unknown): value is ProfileId => PROFILE_IDS.includes(value as ProfileId);

/** What gets joined into fewer surfaces: nothing, a mesh's own surfaces, or still neighbours too. */
export const Join = { Off: "off", Surfaces: "surfaces", Still: "still-neighbours" } as const;
export type Join = (typeof Join)[keyof typeof Join];
export const isJoin = (value: unknown): value is Join => Object.values(Join).includes(value as Join);

/** What one model may cost; null is no limit. */
export interface Budget {
  /** Triangles drawn by one copy of the model. */
  triangles: number | null;
  /** Surfaces drawn by one copy: each is a draw call. */
  surfaces: number | null;
  bones: number | null;
  /** The longest side of any of its textures, in pixels. */
  textureSide: number | null;
}

/** What is done to a model besides dropping unused and repeated data. */
export interface Steps {
  /** Drop animation keys the neighbouring keys already give. */
  resample: boolean;
  join: Join;
  /** Make a model over its triangle budget simpler, down to that budget. */
  simplify: boolean;
}

/** How far a result may be from its source, as shares of the model's size. */
export interface Limits {
  shape: number;
  motion: number;
}

export interface Profile {
  why: string;
  budget: Budget;
  steps: Steps;
  limits: Limits;
}

/** A game's profiles: the one it uses, all nine, and models with budgets of their own. */
export interface GameProfiles {
  use: ProfileId | null;
  profiles: Record<ProfileId, Profile>;
  models: Map<string, Partial<Budget>>;
}

const NO_BUDGET: Budget = { triangles: null, surfaces: null, bones: null, textureSide: null };
const LOSSLESS: Steps = { resample: false, join: Join.Off, simplify: false };
const SHAPE_KEPT: Steps = { resample: true, join: Join.Surfaces, simplify: false };
const SIMPLER: Steps = { resample: true, join: Join.Surfaces, simplify: true };
const CLOSE: Limits = { shape: 0.002, motion: 0.001 };

/** The starting points. Each step down about halves the triangles; nothing here was measured. */
export const DEFAULT_PROFILES: Readonly<Record<ProfileId, Profile>> = {
  [ProfileId.Master]: {
    why: "The archive copy: only unused and repeated data goes, so no budget applies.",
    budget: NO_BUDGET,
    steps: LOSSLESS,
    limits: { shape: 0.0001, motion: 0.0001 },
  },
  [ProfileId.MobileLow]: {
    why: "A starting point, not a measurement: half of Mobile Medium, for models seen small or in crowds.",
    budget: { triangles: 4000, surfaces: 1, bones: 40, textureSide: 512 },
    steps: SIMPLER,
    limits: { shape: 0.015, motion: 0.002 },
  },
  [ProfileId.MobileMedium]: {
    why: "A starting point, not a measurement: half of Mobile High. Few surfaces, because each is a draw call for every copy on screen.",
    budget: { triangles: 8000, surfaces: 2, bones: 60, textureSide: 1024 },
    steps: SIMPLER,
    limits: { shape: 0.01, motion: 0.002 },
  },
  [ProfileId.MobileHigh]: {
    why: "A starting point, not a measurement: half of PC Low, for the few models a phone shows large.",
    budget: { triangles: 16_000, surfaces: 3, bones: 80, textureSide: 1024 },
    steps: SIMPLER,
    limits: { shape: 0.006, motion: 0.0015 },
  },
  [ProfileId.PcLow]: {
    why: "A starting point, not a measurement: half of PC High.",
    budget: { triangles: 32_000, surfaces: 4, bones: 100, textureSide: 2048 },
    steps: SIMPLER,
    limits: { shape: 0.004, motion: 0.001 },
  },
  [ProfileId.PcHigh]: {
    why: "A starting point, not a measurement: the step the others are halves of. The shape is kept; over budget is only said.",
    budget: { triangles: 64_000, surfaces: 6, bones: 160, textureSide: 2048 },
    steps: SHAPE_KEPT,
    limits: CLOSE,
  },
  [ProfileId.Ultra]: {
    why: "A starting point, not a measurement: twice PC High, for a model the camera goes close to. The shape is kept.",
    budget: { triangles: 128_000, surfaces: 8, bones: 256, textureSide: 4096 },
    steps: SHAPE_KEPT,
    limits: CLOSE,
  },
  [ProfileId.Web]: {
    why: "A starting point, not a measurement: Mobile Medium with smaller textures, because a browser downloads every byte before play.",
    budget: { triangles: 8000, surfaces: 2, bones: 60, textureSide: 512 },
    steps: SIMPLER,
    limits: { shape: 0.01, motion: 0.002 },
  },
  [ProfileId.Custom]: {
    why: "Yours to fill in: no budget until you write one.",
    budget: NO_BUDGET,
    steps: SHAPE_KEPT,
    limits: CLOSE,
  },
};

/** What the file says about itself, for whoever opens it. */
const ABOUT = [
  "Budgets for this game's 3D models, read by Genex's Asset Optimizer. Change any number; the file is yours.",
  "use: the profile for a call that names none. One of master, mobile-low, mobile-medium, mobile-high, pc-low, pc-high, ultra, web, custom.",
  "budget is for one model: triangles, surfaces (draw calls for one copy), bones, textureSide (pixels). null means no limit.",
  "steps: resample drops animation keys that say nothing new; simplify makes a model over its triangle budget simpler; join is off, surfaces (those of one mesh with one material) or still-neighbours (separate still parts too: a script can't hide one of them any more).",
  "limits: how far a result may be from its source before it is marked as not to be used, as a share of the model's size (0.01 is one hundredth).",
  'models: a budget of its own for one model or folder, such as "res://art/boss.glb": { "triangles": 40000 }.',
  "The numbers Genex wrote are starting points, not measurements. Play the game on the slowest device it is for (godot__measure-performance), then set your own.",
];

const MESSAGE = {
  NotObject: (where: string) => `${where} must be an object.`,
  BadUse: `use is one of ${PROFILE_IDS.join(", ")}, or null.`,
  BadProfile: (id: string) => `${id} is not a profile: they are ${PROFILE_IDS.join(", ")}.`,
  BadKey: (where: string, key: string) => `${where} has no "${key}".`,
  BadNumber: (where: string, least: number, most: number) => `${where} is a number from ${least} to ${most}, or null.`,
  BadLimit: (where: string, least: number, most: number) => `${where} is a number from ${least} to ${most}.`,
  BadFlag: (where: string) => `${where} is true or false.`,
  BadJoin: (where: string) => `${where} is one of ${Object.values(Join).join(", ")}.`,
} as const;

/** The values each budget takes, and the shares a limit takes. */
const BUDGET_RANGE: Readonly<Record<keyof Budget, readonly [number, number]>> = {
  triangles: [1, 100_000_000],
  surfaces: [1, 10_000],
  bones: [1, 10_000],
  textureSide: [1, 16_384],
};
const LIMIT_RANGE = [0.000001, 0.2] as const;

/** What the file says wrongly, in words a person can act on. */
export class ProfileError extends Error {}

const within = (value: unknown, [least, most]: readonly [number, number]): value is number =>
  typeof value === "number" && value >= least && value <= most;

function objectAt(value: unknown, where: string, keys?: readonly string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw new ProfileError(MESSAGE.NotObject(where));
  const strange = keys && Object.keys(value).find((key) => !keys.includes(key));
  if (strange) throw new ProfileError(MESSAGE.BadKey(where, strange));
  return value;
}

/** The budget's keys the file gives, checked; one it leaves out is not there. */
function givenBudget(value: unknown, where: string): Partial<Budget> {
  const given = objectAt(value, where, Object.keys(BUDGET_RANGE));
  for (const [key, range] of Object.entries(BUDGET_RANGE)) {
    const found = given[key];
    const good = found === undefined || found === null || (within(found, range) && Number.isInteger(found));
    if (!good) throw new ProfileError(MESSAGE.BadNumber(`${where}.${key}`, ...range));
  }
  return given as Partial<Budget>;
}

function givenSteps(value: unknown, where: string): Partial<Steps> {
  const given = objectAt(value, where, Object.keys(LOSSLESS));
  for (const key of ["resample", "simplify"])
    if (given[key] !== undefined && typeof given[key] !== "boolean")
      throw new ProfileError(MESSAGE.BadFlag(`${where}.${key}`));
  if (given.join !== undefined && !isJoin(given.join)) throw new ProfileError(MESSAGE.BadJoin(`${where}.join`));
  return given as Partial<Steps>;
}

function givenLimits(value: unknown, where: string): Partial<Limits> {
  const given = objectAt(value, where, Object.keys(CLOSE));
  for (const [key, found] of Object.entries(given))
    if (!within(found, LIMIT_RANGE)) throw new ProfileError(MESSAGE.BadLimit(`${where}.${key}`, ...LIMIT_RANGE));
  return given as Partial<Limits>;
}

/** One profile of the file over its default: what the file leaves out stays. */
function readProfile(id: ProfileId, value: unknown): Profile {
  const usual = DEFAULT_PROFILES[id];
  const given = objectAt(value, id, Object.keys(usual));
  return {
    why: typeof given.why === "string" ? given.why : usual.why,
    budget: { ...usual.budget, ...givenBudget(given.budget ?? {}, `${id}.budget`) },
    steps: { ...usual.steps, ...givenSteps(given.steps ?? {}, `${id}.steps`) },
    limits: { ...usual.limits, ...givenLimits(given.limits ?? {}, `${id}.limits`) },
  };
}

/** The starting points as a game's profiles, with none chosen. */
export const defaultProfiles = (): GameProfiles => ({
  use: null,
  profiles: structuredClone(DEFAULT_PROFILES),
  models: new Map(),
});

/** A model's or folder's name in `models`, as the project's own path. */
const modelKey = (name: string) => name.replace(/^res:\/\//, "").replace(/\/+$/, "");

/** The game's profiles from its file's JSON, every value checked. */
export function readProfiles(value: unknown): GameProfiles {
  const given = objectAt(value, "profiles.json", ["about", "use", "profiles", "models"]);
  const found = defaultProfiles();
  if (given.use !== undefined && given.use !== null) {
    if (!isProfileId(given.use)) throw new ProfileError(MESSAGE.BadUse);
    found.use = given.use;
  }
  for (const [id, profile] of Object.entries(objectAt(given.profiles ?? {}, "profiles"))) {
    if (!isProfileId(id)) throw new ProfileError(MESSAGE.BadProfile(id));
    found.profiles[id] = readProfile(id, profile);
  }
  for (const [name, budget] of Object.entries(objectAt(given.models ?? {}, "models")))
    found.models.set(modelKey(name), givenBudget(budget, `models["${name}"]`));
  return found;
}

/** The profiles as the file holds them, with the words that explain it. */
export function profilesText({ use, profiles, models }: GameProfiles): string {
  const named = Object.fromEntries([...models].map(([name, budget]) => [`res://${name}`, budget]));
  return `${JSON.stringify({ about: ABOUT, use, profiles, models: named }, null, 2)}\n`;
}

/** A model's budget: the profile's, then its folders' own, the nearest last, then its own. */
export function budgetFor(game: GameProfiles, id: ProfileId, file: string): Budget {
  const budget = { ...game.profiles[id].budget };
  const parts = file.split("/");
  for (const index of parts.keys()) Object.assign(budget, game.models.get(parts.slice(0, index + 1).join("/")));
  return budget;
}
