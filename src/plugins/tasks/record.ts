/** The plugin's own records: the agents of each game, and the server the saved token was given for. */
import { createHash } from "node:crypto";
import type { PluginContext } from "../../plugin-sdk/index.d.ts";
import { type Agent, afterMoment, isWorking, runOf, withBranches } from "./agents.ts";
import type { GameGit } from "./git.ts";

const JobsService = { Read: "jobs.read", Write: "jobs.write" } as const;
const TOKEN_SERVER = "token-server";
const PROJECT_KEY_CHARS = 32;

/** The running app: it starts this process itself, so its id is the parent's. */
const runningApp = (): number => process.ppid;

/** The record a game's agents are kept in. */
const recordOf = (project: string): string =>
  `agents-${createHash("sha256").update(project).digest("hex").slice(0, PROJECT_KEY_CHARS)}`;

/** Changes of one record wait for each other: several workers start at once. */
const turns = new Map<string, Promise<unknown>>();

function inTurn<T>(record: string, work: () => Promise<T>): Promise<T> {
  const next = (turns.get(record) ?? Promise.resolve()).then(work, work);
  turns.set(
    record,
    next.catch(() => {}),
  );
  return next;
}

async function readAgents({ host }: PluginContext, record: string): Promise<Agent[]> {
  const kept = (await host(JobsService.Read, { id: record })) as { agents?: Agent[] } | null;
  return Array.isArray(kept?.agents) ? kept.agents : [];
}

/** Change a game's agents, writing them only when something is new. */
function change(ctx: PluginContext, next: (agents: Agent[]) => Agent[]): Promise<Agent[]> {
  const record = recordOf(ctx.project ?? "");
  return inTurn(record, async () => {
    const agents = await readAgents(ctx, record);
    const changed = next(agents);
    if (changed !== agents) await ctx.host(JobsService.Write, { id: record, value: { agents: changed } });
    return changed;
  });
}

/** Whether an agent works in the app that runs now. */
export const worksNow = (agent: Agent): boolean => isWorking(agent, runningApp(), Date.now());

/** Record a moment Genex told of; an ended worker's branches are read while its copy is still there. */
export async function recordMoment(ctx: PluginContext, git: GameGit): Promise<void> {
  const { hook, project, directory, threadId } = ctx;
  if (!hook || !project) return;
  const branches = hook.on === "worker.start" || !directory ? [] : await git.branches(directory);
  const moment = { hook, run: runOf(hook.runId, threadId), app: runningApp(), now: Date.now() };
  await change(ctx, (agents) => withBranches(afterMoment(agents, moment), branches));
}

/** A game's agents with the branches git shows now; git is asked only when somebody works or `fresh` says so. */
export async function agentsOf(ctx: PluginContext, git: GameGit, fresh: boolean): Promise<Agent[]> {
  const { project, directory } = ctx;
  if (!project || !directory) return [];
  const agents = await readAgents(ctx, recordOf(project));
  if (!agents.length || !(fresh || agents.some(worksNow))) return agents;
  const branches = await git.branches(directory);
  return branches.length ? change(ctx, (kept) => withBranches(kept, branches)) : agents;
}

/** The server the saved token was given for. */
export async function tokenServer({ host }: PluginContext): Promise<string | null> {
  const kept = (await host(JobsService.Read, { id: TOKEN_SERVER })) as { server?: string } | null;
  return kept?.server ?? null;
}

export const keepTokenServer = ({ host }: PluginContext, server: string | null): Promise<unknown> =>
  host(JobsService.Write, { id: TOKEN_SERVER, value: { server } });
