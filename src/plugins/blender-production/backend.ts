/**
 * Blender Production: runs the shipped Blender scripts on a game's models as declared native jobs,
 * and delivers what they make as new, numbered files. `policy.ts` says which tools there are and what
 * each may do, `request.ts` checks a call, `wrapper.py` runs it inside Blender and `delivery.ts`
 * brings the files in. `script-run.ts` does the same for an agent's own script with add-ons. Jobs are
 * started by the host only, in its sandbox; what the person does with add-ons on the plugin's page is
 * `addon-desk.ts`.
 */
import { homedir } from "node:os";
import type {
  Activate,
  PluginActivation,
  PluginContext,
  PluginNativeResult,
  PluginNativeStatus,
  PluginObjectArgument,
  PluginScalar,
} from "../../plugin-sdk/index.d.ts";
import { addonDesk } from "./addon-desk.ts";
import { deliver, fileStem, reserveVersion } from "./delivery.ts";
import { HostService } from "./host-service.ts";
import { ADDON_PACK, describeTool, listAddons, listTools, toolCount, usableAddons } from "./listing.ts";
import { type OwnBlenderDeps, systemDeps } from "./own-blender.ts";
import { PROVEN } from "./policy.ts";
import { buildRequest, type RunArguments, type WrapperRequest } from "./request.ts";
import { type JobResult, parseResult, passed } from "./result.ts";
import { loadOthers } from "./other-addons.ts";
import { addonNotes, checkScript, readyAddons, type ScriptArguments, scriptRequest, withPack } from "./script-run.ts";

/** The native runtime plugin.json declares, and its ready state. */
const BLENDER = { runtime: "blender" } as const;
const RUNTIME_READY = "ready";
const JOB_COMPLETED = "completed";
const JOB_CANCELLED = "cancelled";
const ENDED_AT_TIME_LIMIT = "timeout";

/** The agent tools plugin.json declares; `status` is a panel action too, beside `AddonAction`. */
const ProductionTool = {
  Status: "status",
  ListTools: "list-tools",
  RunTool: "run-tool",
  RunScript: "run-script",
  Retrieve: "retrieve",
} as const;
type ProductionTool = (typeof ProductionTool)[keyof typeof ProductionTool];

/** Why a job made nothing, as the code its refusal carries. */
const JobFailure = {
  TimedOut: "timed-out",
  Stopped: "stopped",
  BlenderFailed: "blender-failed",
  ToolFailed: "tool-failed",
} as const;

/** The jobs plugin.json declares, by how many file slots each has: the host stages every slot of a job. */
const JOB_SLOTS = [0, 1, 4, 16] as const;
const jobName = (slots: number) => `files-${slots}`;
/** The jobs that take a pack of add-ons beside the game's files. */
const ADDON_JOB_SLOTS = [4, 15] as const;
const addonJobName = (slots: number) => `addons-${slots}`;
/** The request's base64url pieces: how many the jobs declare, the longest one, and an unused one. */
const REQUEST_CHUNKS = 8;
const CHUNK_CHARS = 1024;
const NO_CHUNK = "=";
/** How many of a game's jobs `status` answers, and how much of a failed job's log a refusal repeats. */
const RECENT_JOBS = 10;
const ERROR_CHARS = 1500;

const MESSAGE = {
  NeedsGame: "Blender Production works on a game's files: call it from a game's chat.",
  UnknownOperation: "Unknown Blender Production operation.",
  NoJob: "No recorded Blender Production job has that id in this game.",
  ArgumentsShape: 'arguments takes an object of the tool\'s arguments by name, such as {"res": 1024}.',
  RequestTooLong: "The arguments and file names are too long for one job: pass fewer objects or shorter paths.",
  JobFailed: (id: string, why: string) => `Blender job ${id} made nothing: ${why}`,
  TimedOut: "it ran past 5 minutes; ask for less (a lower resolution, fewer samples, frames or objects)",
  Ended: "Blender ended without an answer",
  NotReady: (detail: string) =>
    `Blender Production can't run on this computer: ${detail} It needs Blender 5.2 or newer. Tell the person in your next reply. Genex can download Blender 5.2.1 for its Local Blender plugin, and Blender Production then uses that copy: call blender__install (they confirm it on a card), or they press Download Blender in Settings, Plugins, Local Blender. A Blender in an unusual place is chosen in Settings, Plugins, Blender Production: the choice in Local Blender's settings does not reach this plugin.`,
  MissingCollections: (names: string) =>
    `The scene has no collection ${names}, and this tool passes over a missing one in silence: nothing there was checked, so this is not a pass. Put the objects into the collections the tool reads (its collections, low or high argument).`,
  Next: "Paths are relative to the game. Look at every picture yourself. Numbers alone approve nothing: shape, deformation and motion need eyes from several angles, and the final look needs the person. Log the attempt in the game's production log. Godot tries to import every .blend inside its project: keep the source .blend files in a folder that holds an empty .gdignore file.",
  Untested:
    "Nobody has checked this tool's results inside Genex yet: check what it made with particular care, and say so in your report.",
  Failed: "The check did not pass: fix what result and reports name, then run it again on the new version.",
} as const;

type ToolArgs = Record<string, PluginScalar | PluginObjectArgument>;

/** What a delivered job left for `retrieve`, in the plugin's job references. */
interface JobReference {
  project: string;
  answer: Record<string, unknown>;
}

const textOf = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

/** The tool's own arguments by name. Some agents send an object as its JSON text. */
function valuesOf(given: ToolArgs[string] | undefined): PluginObjectArgument {
  let values: unknown = given ?? {};
  try {
    if (typeof given === "string") values = JSON.parse(given);
  } catch {
    throw new Error(MESSAGE.ArgumentsShape);
  }
  if (typeof values !== "object" || values === null || Array.isArray(values)) throw new Error(MESSAGE.ArgumentsShape);
  return values as PluginObjectArgument;
}

/** The call's arguments in the types the request takes. */
function runArguments(args: ToolArgs): RunArguments {
  const values = valuesOf(args.arguments);
  const inputs = textOf(args.inputs).split(",");
  return {
    tool: textOf(args.tool),
    file: textOf(args.file) || null,
    inputs: inputs.map((file) => file.trim()).filter(Boolean),
    values,
    save: typeof args.save === "boolean" ? args.save : undefined,
  };
}

/** The request in the pieces the job's values take. */
function requestChunks(request: WrapperRequest): Record<string, string> {
  const packed = Buffer.from(JSON.stringify(request), "utf8").toString("base64url");
  if (packed.length > REQUEST_CHUNKS * CHUNK_CHARS) throw new Error(MESSAGE.RequestTooLong);
  const pieces = Array.from({ length: REQUEST_CHUNKS }, (_, i) => packed.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS));
  return Object.fromEntries(pieces.map((piece, i) => [`request${i + 1}`, piece || NO_CHUNK]));
}

/** The native job for a request: the smallest with a slot for every file, spare slots filled with the smallest file again. */
function nativeRequest(request: WrapperRequest, pack: string | null) {
  const files = request.inputs;
  const counts: readonly number[] = pack ? ADDON_JOB_SLOTS : JOB_SLOTS;
  const slots = counts.find((count) => count >= files.length) ?? files.length;
  const staged = Array.from({ length: slots }, (_, i) => files[i] ?? files.at(-1) ?? "");
  const inputs = Object.fromEntries(staged.map((file, i) => [`input${i + 1}`, file]));
  const values = requestChunks(request);
  return pack
    ? { job: addonJobName(slots), inputs: { ...inputs, pack }, values }
    : { job: jobName(slots), inputs, values };
}

/** Blender's state on this computer, with what to tell the person when it can't run. */
async function runtimeStatus(ctx: PluginContext) {
  const runtime = await ctx.host(HostService.RuntimeDetect, BLENDER);
  const isReady = runtime?.state === RUNTIME_READY;
  return { runtime, tools: toolCount(), ...(isReady ? {} : { next: MESSAGE.NotReady(runtime?.detail ?? "") }) };
}

/** Why a job that never answered failed, as a coded error. */
function jobError(job: PluginNativeResult): Error {
  if (job.reason === ENDED_AT_TIME_LIMIT)
    return coded(MESSAGE.JobFailed(job.id, MESSAGE.TimedOut), JobFailure.TimedOut);
  const why = (job.stderr || job.stdout || job.reason || MESSAGE.Ended).trim().slice(-ERROR_CHARS);
  const code = job.state === JOB_CANCELLED ? JobFailure.Stopped : JobFailure.BlenderFailed;
  return coded(MESSAGE.JobFailed(job.id, why), code);
}

/** Run the request and read its answer; a job that gave none, or a tool that raised, is an error. */
async function runJob(ctx: PluginContext, request: WrapperRequest, pack: string | null) {
  const job = await ctx.host(HostService.NativeRun, nativeRequest(request, pack)).catch(async (error: unknown) => {
    const status = await runtimeStatus(ctx).catch(() => null);
    throw status?.next ? new Error(status.next) : error;
  });
  if (job.state !== JOB_COMPLETED) throw jobError(job);
  const result = await parseResult(request.tool, job);
  if (result.error) throw coded(MESSAGE.JobFailed(job.id, result.error.slice(0, ERROR_CHARS)), JobFailure.ToolFailed);
  return { job, result };
}

/** What the agent should know about a finished run before it trusts it. */
function notesFor(tool: string, result: JobResult, pass: boolean | null): string[] {
  const notes = Object.hasOwn(PROVEN, tool) ? result.warnings : [...result.warnings, MESSAGE.Untested];
  if (result.missing.length) return [...notes, MESSAGE.MissingCollections(result.missing.join(", "))];
  return pass === false ? [...notes, MESSAGE.Failed] : notes;
}

/** The game a call works on. */
function boundGame(ctx: PluginContext): { directory: string; project: string } {
  const { directory, project } = ctx;
  if (!directory || !project) throw new Error(MESSAGE.NeedsGame);
  return { directory, project };
}

/** Run a checked request, bring what it made into the game and keep the answer for `retrieve`. */
async function carryOut(
  ctx: PluginContext,
  request: WrapperRequest,
  more: { version?: string; pack?: string | null; facts?: Record<string, unknown>; notes?: string[] },
): Promise<Record<string, unknown>> {
  const { project } = boundGame(ctx);
  const { job, result } = await runJob(ctx, request, more.pack ?? null);
  const pass = passed(request.tool, result);
  const delivered = await deliver(ctx, job, request, result, pass);
  const answer = {
    jobId: job.id,
    tool: request.tool,
    ...(more.version ? { version: more.version } : {}),
    blender: result.blender,
    seconds: result.seconds,
    ...more.facts,
    ...(pass === null ? {} : { pass }),
    result: result.said,
    ...(Object.keys(result.reports).length ? { reports: result.reports } : {}),
    ...(result.log.length ? { log: result.log } : {}),
    files: delivered.files,
    notes: [...notesFor(request.tool, result, pass), ...(more.notes ?? [])],
  };
  await ctx.host(HostService.JobsWrite, { id: job.id, value: { project, answer } satisfies JobReference });
  return { ...answer, images: delivered.images, next: MESSAGE.Next };
}

/** Run one tool on a game file and bring what it made into the game. */
async function runTool(args: ToolArgs, ctx: PluginContext): Promise<Record<string, unknown>> {
  const { directory, project } = boundGame(ctx);
  const call = runArguments(args);
  const base = fileStem(textOf(args.name), call.file, call.tool);
  // Everything is checked under a trial name before a number is taken, and only for a tool that makes files.
  const trial = await buildRequest(call, directory, `${base}-v000`);
  const makesFiles = trial.argv.some((token) => typeof token === "object" && "out" in token);
  if (!makesFiles) return carryOut(ctx, trial, {});
  const version = await reserveVersion(ctx, directory, project, base);
  return carryOut(ctx, await buildRequest(call, directory, version), { version });
}

const listed = (value: unknown) =>
  textOf(value)
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Run the agent's own script with the add-ons it names, and bring what it made into the game. */
async function runScript(args: ToolArgs, ctx: PluginContext, deps: OwnBlenderDeps): Promise<Record<string, unknown>> {
  const { directory, project } = boundGame(ctx);
  const call: ScriptArguments = {
    script: textOf(args.script),
    file: textOf(args.file) || null,
    inputs: listed(args.inputs),
    addons: listed(args.addons),
    save: args.save !== false,
    review: args.review !== false,
  };
  const storage = await ctx.host(HostService.StorageRoot);
  const blender = await ctx.host(HostService.RuntimeDetect, BLENDER);
  const checked = await checkScript(call, { directory, storage, blender, deps });
  const version = await reserveVersion(
    ctx,
    directory,
    project,
    fileStem(textOf(args.name), call.file ?? call.script, call.script),
  );
  const { sources } = checked.chosen;
  return withPack(sources, storage, (pack, addons) =>
    carryOut(ctx, scriptRequest(call, checked, version), {
      version,
      pack,
      facts: sources.size ? { addons } : {},
      notes: addonNotes(sources.keys()),
    }),
  );
}

/** A finished job's answer again, from the plugin's record of it. */
async function retrieve(id: string, ctx: PluginContext): Promise<Record<string, unknown>> {
  const job = await ctx.host(HostService.NativeResult, { id });
  if (!job) throw new Error(MESSAGE.NoJob);
  const reference = (await ctx.host(HostService.JobsRead, { id: job.id })) as JobReference | null;
  if (reference?.answer && reference.project === ctx.project) return reference.answer;
  return { jobId: job.id, state: job.state, reason: job.reason, files: [] };
}

/** The game's latest jobs, newest first, without the host's own folders. */
async function recentJobs(ctx: PluginContext) {
  const jobs = await ctx.host(HostService.NativeJobs);
  const newest = [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, RECENT_JOBS);
  return newest.map(({ id, state, createdAt, finishedAt }) => ({ id, state, createdAt, finishedAt }));
}

/** One Blender at a time: a second one beside it could take the memory both need. */
function oneAtATime() {
  let last: Promise<unknown> = Promise.resolve();
  return <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
    const turn = last.then(() => {
      signal.throwIfAborted();
      return work();
    });
    last = turn.catch(() => {});
    return turn;
  };
}

/** What the plugin needs of this computer; tests answer in its place. */
export interface ProductionDeps extends OwnBlenderDeps {
  fetch: typeof fetch;
  system: string;
}

/** The plugin's backend on a given computer. */
export function productionBackend(deps: ProductionDeps): PluginActivation {
  const inTurn = oneAtATime();
  const desk = addonDesk({ ...deps, inTurn });
  // The page asks for the add-ons every two seconds while work goes on: Blender is looked for once, and again on `status`.
  let found: PluginNativeStatus | null = null;
  async function deskContext(ctx: PluginContext) {
    found ??= await ctx.host(HostService.RuntimeDetect, BLENDER);
    const blender = found.state === RUNTIME_READY ? found : null;
    const storage = await ctx.host(HostService.StorageRoot);
    await loadOthers(storage);
    return { storage, blender };
  }
  async function addonList(ctx: PluginContext) {
    const { copies, installed } = await readyAddons({ ...(await deskContext(ctx)), deps });
    return listAddons(copies, installed);
  }
  /** The add-ons a script can name now; none when they can't be read, so that `status` always answers. */
  async function usable(ctx: PluginContext) {
    const ready = await deskContext(ctx)
      .then((context) => readyAddons({ ...context, deps }))
      .catch(() => null);
    return ready ? usableAddons(ready.copies, ready.installed) : [];
  }
  async function list(args: ToolArgs, ctx: PluginContext) {
    const [tool, pack] = [textOf(args.tool), textOf(args.pack)];
    if (tool) return describeTool(tool);
    return pack === ADDON_PACK ? addonList(ctx) : listTools(pack);
  }
  const tools: Record<ProductionTool, (args: ToolArgs, ctx: PluginContext) => Promise<unknown>> = {
    [ProductionTool.Status]: async (_args, ctx) => ({
      ...(await runtimeStatus(ctx)),
      addons: await usable(ctx),
      jobs: ctx.project ? await recentJobs(ctx) : [],
    }),
    [ProductionTool.ListTools]: list,
    [ProductionTool.RunTool]: (args, ctx) => inTurn(ctx.signal, () => runTool(args, ctx)),
    [ProductionTool.RunScript]: (args, ctx) => inTurn(ctx.signal, () => runScript(args, ctx, deps)),
    [ProductionTool.Retrieve]: (args, ctx) => retrieve(textOf(args.id), ctx),
  };
  return {
    async action(name, args, ctx) {
      if (name === ProductionTool.Status) {
        found = null;
        return runtimeStatus(ctx);
      }
      if (!desk.has(name)) throw new Error(MESSAGE.UnknownOperation);
      return desk.act(name, args, await deskContext(ctx));
    },
    async review(name, args, ctx) {
      return desk.review(name, args, await deskContext(ctx));
    },
    async tool(name, args: ToolArgs, ctx) {
      const run = Object.hasOwn(tools, name) ? tools[name as keyof typeof tools] : undefined;
      if (!run) throw new Error(MESSAGE.UnknownOperation);
      return run(args, ctx);
    },
  };
}

/** The plugin's backend on this computer. */
export const activate: Activate = () =>
  productionBackend({
    ...systemDeps(process.platform, homedir()),
    fetch,
    system: `${process.platform}-${process.arch}`,
  });
