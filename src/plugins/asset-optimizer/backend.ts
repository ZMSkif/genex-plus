/**
 * Asset Optimizer: looks at a game's models (analyze-model), makes lighter copies of them under a
 * quality profile (optimize-models) and checks every copy against its source. The work on a model
 * runs in a thread of its own (`worker-run.ts`); this module names the files, keeps the results and
 * writes the answers. A source is never written, and a result goes into the plugin's own folder.
 */
import { createHash } from "node:crypto";
import type { Activate, PluginContext } from "../../plugin-sdk/index.d.ts";
import { MINUTE_MS } from "../../shared/duration.ts";
import { errorMessage } from "../../shared/errors.ts";
import { adviceFor, type Over, overBudget } from "./budget.ts";
import { type Asked, askedOf, optimizeRequest, profileOf, type ToolArgs, textOf } from "./call.ts";
import { ModelRefused } from "./gltf-file.ts";
import { type FoundModel, findModels, gamePath, type Place, placeOf, RES, readModelBytes } from "./model-files.ts";
import { budgetFor, type GameProfiles, isProfileId, PROFILE_IDS, type ProfileId } from "./profiles.ts";
import { keepResult, loadProfiles, OWN_FOLDER, projectKey, saveProfiles } from "./results.ts";
import { scanModels } from "./scan.ts";
import type { Analysis, Measures, Optimized, OptimizeRequest } from "./work.ts";
import { type Allowance, analyzeRequest, inTurns, runWork } from "./worker-run.ts";

/** The tools and page actions plugin.json declares. */
const Tool = { Analyze: "analyze-model", Optimize: "optimize-models" } as const;
const Action = { Overview: "overview", ChooseProfile: "choose-profile" } as const;
const HostService = { JobsRead: "jobs.read", JobsWrite: "jobs.write" } as const;

/** How many models one call takes, the largest files first, and how long it works on them. */
const MAX_ANALYZED = 200;
const MAX_OPTIMIZED = 50;
const CALL_TIME_MS = 8 * MINUTE_MS;
/** How many models a long answer tells of, how many entries a model's lists show, and how many results the page keeps. */
const MAX_ROWS = 40;
const MAX_LISTED = 40;
const MAX_LAST = 30;

const MESSAGE = {
  UnknownOperation: "Unknown Asset Optimizer operation.",
  NoModels: (asked: string) => `There is no .glb or .gltf in ${asked || "this project"}.`,
  OwnResult: `That is a result in ${OWN_FOLDER}/: optimize the source it was made from, or the copy you put into the game.`,
  UnknownProfile: `A profile is one of ${PROFILE_IDS.join(", ")}.`,
  Less: (most: number, left: number) =>
    `Only the ${most} largest were taken; ${left} more are there: name a smaller folder.`,
  NotReached: "the call's time ended before it; call again with this file",
  StartingPoint: (file: string) =>
    `These budgets are starting points Genex picked, not measurements: the game's own go into ${file}.`,
  NoBudget: "No profile is chosen, so nothing was held against a budget: name one in profile.",
  NoGain: "Nothing to gain: the result would be no smaller, so none was kept. Keep the source.",
  Failed: "Do not use this result: the check did not pass. The source is as it was.",
  Passed:
    "The check passed. Look at it before the game uses it: copy it beside the source under a new name, run godot__check, compare a picture of both, then switch the scene. The asset-optimizer skill has the order.",
  SurfacesMoved:
    "Surfaces were joined, so their numbers changed: a scene that overrides a material by its number (surface_material_override) has to be set again.",
  OwnFiles: "It names picture files by their place: it works only in its source's folder.",
  TexturesKept: "Textures are kept as they were: limit their size with Godot's import settings.",
} as const;

const measured = ({ triangles, surfaces, bones, animations, animationKeys, bytes, largestTextureSide }: Measures) => ({
  bytes,
  triangles,
  surfaces,
  bones,
  animations,
  animationKeys,
  largestTextureSide,
});

/** A list cut to what an answer holds, with how many it left out. */
const cut = <T>(list: readonly T[]) =>
  list.length > MAX_LISTED ? { shown: list.slice(0, MAX_LISTED), more: list.length - MAX_LISTED } : list;

/** A model that gave no answer, with the reason. */
interface Refused {
  file: string;
  refused: string;
  why: string;
}

/** Do one model's work; a model refused is an answer, a call cancelled is not. */
async function orRefused<T>(file: string, allowance: Allowance, work: () => Promise<T>): Promise<T | Refused> {
  if (Date.now() >= allowance.by) return { file, refused: "not-reached", why: MESSAGE.NotReached };
  try {
    return await work();
  } catch (error) {
    allowance.signal?.throwIfAborted();
    return { file, refused: error instanceof ModelRefused ? error.code : "failed", why: errorMessage(error) };
  }
}

/** The answers of a call apart: what was done, and what was refused. */
function apart<T extends object>(answers: ReadonlyArray<T | Refused>): { done: T[]; refused: Refused[] } {
  const isRefused = (answer: T | Refused): answer is Refused => "refused" in answer;
  return {
    done: answers.filter((answer): answer is T => !isRefused(answer)),
    refused: answers.filter(isRefused),
  };
}

/** The models a call names, the largest first, no more than it takes. */
async function taken(place: Place, asked: string, most: number): Promise<{ models: FoundModel[]; note: string[] }> {
  const all = await findModels(place, asked);
  if (!all.length) throw new Error(MESSAGE.NoModels(asked));
  const left = all.length - most;
  return { models: all.slice(0, most), note: left > 0 ? [MESSAGE.Less(most, left)] : [] };
}

/** One model told in full. */
function wholeAnalysis(file: string, analysis: Analysis, over: Over[] | null) {
  const { measures, validity, contents, extensions, unreadByGodot, notOptimizable } = analysis;
  const { trianglesInFile, vertices } = measures;
  return {
    file,
    ...measured(measures),
    trianglesInFile,
    vertices,
    overBudget: over,
    validator: validity,
    textures: contents && cut(contents.textures),
    animationsList: contents && cut(contents.animations),
    repeatedData: contents?.repeated ?? null,
    ...(extensions.length ? { extensions } : {}),
    ...(unreadByGodot.length ? { godotCannotRead: unreadByGodot } : {}),
    ...(notOptimizable ? { cannotOptimize: notOptimizable } : {}),
  };
}

/** One model of many, in a line. */
const shortAnalysis = (
  file: string,
  { measures, validity, contents, unreadByGodot }: Analysis,
  over: Over[] | null,
) => ({
  file,
  ...measured(measures),
  errors: validity.errors,
  warnings: validity.warnings,
  repeatedBytes: contents ? contents.repeated.data.bytes + contents.repeated.pictures.bytes : null,
  overBudget: over,
  ...(unreadByGodot.length ? { godotCannotRead: unreadByGodot } : {}),
});

const allowanceOf = (ctx: PluginContext): Allowance => ({ by: Date.now() + CALL_TIME_MS, signal: ctx.signal });

async function analyze(args: ToolArgs, ctx: PluginContext) {
  const place = await placeOf(ctx.directory);
  const { game, isOwn } = await loadProfiles(place.project);
  const profile = profileOf(game, args.profile);
  const asked = textOf(args.path);
  const { models, note } = await taken(place, asked, MAX_ANALYZED);
  const allowance = allowanceOf(ctx);
  const seen = await inTurns(models, ({ file }) =>
    orRefused(`${RES}${file}`, allowance, async () => {
      const analysis = await runWork(analyzeRequest(place.project, file), allowance);
      const over = profile && overBudget(analysis.measures, budgetFor(game, profile, file));
      const tell = models.length === 1 ? wholeAnalysis : shortAnalysis;
      return { over: over ?? [], answer: tell(`${RES}${file}`, analysis, over) };
    }),
  );
  const { done: good, refused } = apart(seen);
  const over = good.flatMap((one) => one.over);
  return {
    profile,
    models: good.slice(0, MAX_ROWS).map(({ answer }) => answer),
    ...(good.length > MAX_ROWS ? { modelsNotShown: good.length - MAX_ROWS } : {}),
    overBudget: good.filter((one) => one.over.length).length,
    refused,
    advice: adviceFor(over),
    notes: [...note, ...budgetNotes(place, profile, isOwn)],
  };
}

/** What an answer says about where its budgets come from. */
function budgetNotes(place: Place, profile: ProfileId | null, isOwn: boolean): string[] {
  if (!profile) return [MESSAGE.NoBudget];
  return isOwn ? [] : [MESSAGE.StartingPoint(gamePath(place, `${OWN_FOLDER}/profiles.json`))];
}

/** A result as the answer, its record and the page tell it. */
interface ResultRow {
  file: string;
  /** Where it is in the game, or null when none was kept. */
  result: string | null;
  use: "look-then-use" | "not-to-use" | "keep-source";
  profile: ProfileId;
  before: ReturnType<typeof measured>;
  after: ReturnType<typeof measured>;
}

function verdictOf({ glb, check }: Optimized): ResultRow["use"] {
  if (!check.passed) return "not-to-use";
  return glb ? "look-then-use" : "keep-source";
}

const NEXT: Readonly<Record<ResultRow["use"], string>> = {
  "look-then-use": MESSAGE.Passed,
  "not-to-use": MESSAGE.Failed,
  "keep-source": MESSAGE.NoGain,
};

/** A result of many, in short: its record beside it has the rest. */
const shortResult = ({ check, validator, ...told }: Awaited<ReturnType<typeof optimizeOne>>) => ({
  ...told,
  check: {
    passed: check.passed,
    ...(check.passed ? {} : { problems: check.problems }),
    shape: check.shape,
    motion: check.motion && { move: check.motion.move, shapes: check.motion.shapes, limit: check.motion.limit },
    errors: { before: validator.before.errors, after: validator.after.errors },
  },
});

/** Makes a lighter version of one model and checks it: {@link runWork} in the plugin. */
export type OptimizeWork = (request: OptimizeRequest, allowance: Allowance) => Promise<Optimized>;

/** Optimize one model, keep the result under a new number, and tell what became of it. */
async function optimizeOne(
  place: Place,
  file: string,
  game: GameProfiles,
  asked: Asked,
  allowance: Allowance,
  work: OptimizeWork,
) {
  const request = optimizeRequest(place.project, file, game, asked);
  const source = createHash("sha256")
    .update(await readModelBytes(place.project, file))
    .digest("hex");
  const done = await work(request, allowance);
  const { glb, check, validity, said, ownFiles } = done;
  const { profile } = asked;
  const { steps, limits, budget, ratio } = request;
  const row = {
    file: `${RES}${file}`,
    use: verdictOf(done),
    profile,
    before: measured(done.before),
    after: measured(done.after),
  };
  const over = overBudget(done.after, budget);
  const notes = [
    ...said,
    ...(done.after.surfaces < done.before.surfaces ? [MESSAGE.SurfacesMoved] : []),
    ...(glb && ownFiles.length ? [MESSAGE.OwnFiles] : []),
    ...(over.some(({ what }) => what === "textureSide") ? [MESSAGE.TexturesKept] : []),
  ];
  const told = { ...row, overBudget: over, check, validator: validity, notes };
  const settings = { budget, steps, limits, ratio };
  const record = (made: string) => ({
    ...told,
    result: made,
    sourceSha256: source,
    settings,
    madeAt: new Date().toISOString(),
  });
  const kept = glb && (await keepResult(place.project, { file, profile, passed: check.passed, glb, record }));
  return { ...told, result: kept && gamePath(place, kept) };
}

async function optimizeAll(args: ToolArgs, ctx: PluginContext, work: OptimizeWork) {
  const place = await placeOf(ctx.directory);
  const { game, isOwn } = await loadProfiles(place.project);
  const asked = askedOf(game, args);
  const { models, note } = await taken(place, textOf(args.path), MAX_OPTIMIZED);
  if (models.some(({ file }) => file.startsWith(`${OWN_FOLDER}/`))) throw new Error(MESSAGE.OwnResult);
  // The budgets a result was made with are written down before the first one: the person can read and change them.
  if (!isOwn) await saveProfiles(place.project, game);
  const allowance = allowanceOf(ctx);
  const seen = await inTurns(models, ({ file }) =>
    orRefused(`${RES}${file}`, allowance, () => optimizeOne(place, file, game, asked, allowance, work)),
  );
  const { done, refused } = apart(seen);
  await remember(ctx, place, done);
  return {
    profile: asked.profile,
    models: done.length > 1 ? done.map(shortResult) : done,
    ...(done.length > 1 ? { notChecked: [...new Set(done.flatMap(({ check }) => check.notChecked))] } : {}),
    refused,
    next: Object.fromEntries([...new Set(done.map(({ use }) => use))].map((use) => [use, NEXT[use]])),
    advice: adviceFor(done.flatMap(({ overBudget: over }) => over)),
    notes: [...note, ...budgetNotes(place, asked.profile, isOwn)],
  };
}

/** The results the page shows: the newest first, one for each source and profile. */
async function remember(ctx: PluginContext, place: Place, done: readonly ResultRow[]): Promise<void> {
  if (!done.length) return;
  const rows = done.map(({ file, result, use, profile, before, after }) => ({
    file,
    result,
    use,
    profile,
    before,
    after,
  }));
  const same = (a: ResultRow) => `${a.profile} ${a.file}`;
  const fresh = new Set(rows.map(same));
  const last = [...rows, ...(await lastResults(ctx, place)).filter((row) => !fresh.has(same(row)))].slice(0, MAX_LAST);
  await ctx.host(HostService.JobsWrite, { id: projectKey(place.project), value: { last } });
}

async function lastResults(ctx: PluginContext, place: Place): Promise<ResultRow[]> {
  const kept = (await ctx.host(HostService.JobsRead, { id: projectKey(place.project) })) as {
    last?: ResultRow[];
  } | null;
  return Array.isArray(kept?.last) ? kept.last : [];
}

/** What the page shows: the profiles, the heavy models and the last results. */
async function overview(_args: ToolArgs, ctx: PluginContext) {
  const place = await placeOf(ctx.directory);
  const { game } = await loadProfiles(place.project);
  return {
    use: game.use,
    profiles: PROFILE_IDS.map((id) => ({ id, budget: game.profiles[id].budget })),
    budgetsFile: gamePath(place, `${OWN_FOLDER}/profiles.json`),
    scan: await scanModels(place, game, game.use),
    last: await lastResults(ctx, place),
  };
}

/** The person's choice of a profile, kept in the game's own file. */
async function chooseProfile(args: ToolArgs, ctx: PluginContext) {
  if (!isProfileId(args.profile)) throw new Error(MESSAGE.UnknownProfile);
  const place = await placeOf(ctx.directory);
  const { game } = await loadProfiles(place.project);
  await saveProfiles(place.project, { ...game, use: args.profile });
  return overview({}, ctx);
}

type Handler = (args: ToolArgs, ctx: PluginContext) => Promise<unknown>;
const toolsWith = (work: OptimizeWork): Readonly<Record<string, Handler>> => ({
  [Tool.Analyze]: analyze,
  [Tool.Optimize]: (args, ctx) => optimizeAll(args, ctx, work),
});
const ACTIONS: Readonly<Record<string, Handler>> = {
  [Action.Overview]: overview,
  [Action.ChooseProfile]: chooseProfile,
};

/** The plugin over the work that makes and checks one model. */
export const assetOptimizer = (work: OptimizeWork): ReturnType<Activate> => {
  const run =
    (handlers: Readonly<Record<string, Handler>>) => async (name: string, args: ToolArgs, ctx: PluginContext) => {
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      if (!handler) throw new Error(MESSAGE.UnknownOperation);
      return handler(args ?? {}, ctx);
    };
  return { tool: run(toolsWith(work)), action: run(ACTIONS) };
};

/** Start the plugin: agents call its tools, its page the actions. */
export const activate: Activate = () => assetOptimizer(runWork);
