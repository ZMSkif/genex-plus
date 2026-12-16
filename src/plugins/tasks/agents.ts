/**
 * Which agents of Genex worked on a game, when, and on which branches. Genex names a worker as it
 * starts and ends; its branch is read off git while its copy is there, and kept with it after.
 */
import type { PluginHookContext } from "../../plugin-sdk/index.d.ts";
import { HOUR_MS } from "../../shared/duration.ts";
import type { AgentBranch, AgentPlace } from "./git.ts";

/** How many agents a game's record keeps, the newest. */
const MAX_AGENTS = 120;
const MAX_BRANCHES = 12;
/** An agent whose end never came is not called working longer than this. */
const WORKING_AT_MOST_MS = 12 * HOUR_MS;

/** One agent of the game. */
export interface Agent extends AgentPlace {
  title: string;
  type: string | null;
  startedAt: number;
  endedAt: number | null;
  /** The running app that started it: an agent does not outlive its app. */
  app: number;
  branches: string[];
}

/** The folder name Genex gives a chat's workers (the loop's `threadSlug`). */
const chatRun = (thread: string): string => `chat-${thread.replace(/[^A-Za-z0-9_-]/g, "-").slice(-64) || "chat"}`;

/** The run or the chat a moment belongs to, as its agents' folders are named. */
export const runOf = (runId: string | undefined, thread: string | undefined): string => runId ?? chatRun(thread ?? "");

const isSame = (a: AgentPlace, b: AgentPlace): boolean => a.run === b.run && a.worker === b.worker;

/** A moment Genex told of, as the record keeps it. */
export interface Moment {
  hook: PluginHookContext;
  run: string;
  app: number;
  now: number;
}

function started(agents: readonly Agent[], place: AgentPlace, { hook, app, now }: Moment): Agent[] {
  const agent: Agent = {
    ...place,
    title: hook.worker?.title ?? place.worker,
    type: hook.worker?.type ?? null,
    startedAt: now,
    endedAt: null,
    app,
    branches: [],
  };
  return [...agents.filter((one) => !isSame(one, place)), agent].slice(-MAX_AGENTS);
}

/** The record after a moment: a worker started or ended, or a run ended with every worker it had. */
export function afterMoment(agents: readonly Agent[], moment: Moment): Agent[] {
  const { hook, run, now } = moment;
  const ended = (one: Agent): Agent => ({ ...one, endedAt: one.endedAt ?? now });
  if (hook.on === "run.end") return agents.map((one) => (one.run === run ? ended(one) : one));
  if (!hook.worker) return [...agents];
  const place = { run, worker: hook.worker.id };
  if (hook.on === "worker.start") return started(agents, place, moment);
  return agents.map((one) => (isSame(one, place) ? ended(one) : one));
}

/** The record with the branches git shows in the agents' copies now; the same array when nothing is new. */
export function withBranches(agents: Agent[], seen: readonly AgentBranch[]): Agent[] {
  let changed = false;
  const told = agents.map((agent) => {
    const fresh = seen.filter((one) => isSame(one, agent) && !agent.branches.includes(one.branch));
    if (!fresh.length) return agent;
    changed = true;
    return { ...agent, branches: [...agent.branches, ...fresh.map(({ branch }) => branch)].slice(-MAX_BRANCHES) };
  });
  return changed ? told : agents;
}

/** Whether an agent works now, in the app that runs now. */
export const isWorking = ({ endedAt, app, startedAt }: Agent, running: number, now: number): boolean =>
  endedAt === null && app === running && now - startedAt < WORKING_AT_MOST_MS;
