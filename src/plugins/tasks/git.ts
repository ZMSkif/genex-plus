/**
 * What the game's own git says: the remote its tasks live on, and which branch is checked out in
 * which agent's copy. It only reads, takes no lock, and runs nothing a repository's settings name.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SECOND_MS } from "../../shared/duration.ts";
import { ProblemCode, TasksProblem } from "./problem.ts";
import { type Repo, repoOf } from "./repo.ts";

const run = promisify(execFile);
const GIT_TIMEOUT_MS = 10 * SECOND_MS;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const BRANCH_PREFIX = "refs/heads/";
/** An agent's copy in Genex's scratch: `autopilot/<its run, or chat-<its chat>>/worker-<its id>`. */
const AGENT_COPY = /\/autopilot\/([^/]+)\/worker-([^/]+)(?:\/|$)/;

/** A remote server's reader of a game's folder: a test gives its own. */
export interface GameGit {
  repo(directory: string): Promise<Repo>;
  branches(directory: string): Promise<AgentBranch[]>;
}

/** An agent of Genex: the run (or chat) it works for and its id there. */
export interface AgentPlace {
  run: string;
  worker: string;
}

/** A branch checked out in an agent's copy. */
export interface AgentBranch extends AgentPlace {
  branch: string;
}

/** The agent whose copy `folder` is, or lies in; null for any other folder. */
export function agentAt(folder: string): AgentPlace | null {
  const [, run, worker] = AGENT_COPY.exec(folder.replaceAll("\\", "/")) ?? [];
  return run && worker ? { run, worker } : null;
}

/** The branches in agents' copies, off `git worktree list --porcelain`. */
export function agentBranches(listing: string): AgentBranch[] {
  return listing.split(/\r?\n\r?\n/).flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const said = (key: string) => lines.find((line) => line.startsWith(`${key} `))?.slice(key.length + 1);
    const place = agentAt(said("worktree") ?? "");
    const ref = said("branch");
    return place && ref?.startsWith(BRANCH_PREFIX) ? [{ ...place, branch: ref.slice(BRANCH_PREFIX.length) }] : [];
  });
}

async function git(directory: string, ...args: string[]): Promise<string> {
  // A repository may name a program to run as its file watcher; nothing read here needs it.
  const { stdout } = await run("git", ["-c", "core.fsmonitor=false", "-C", directory, ...args], {
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_OUTPUT_BYTES,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout;
}

/** The addresses to look for a server at: `origin` first, then the others in git's order. */
async function remotesOf(directory: string): Promise<string[]> {
  const listing = await git(directory, "remote", "-v").catch((cause: unknown) => {
    throw new TasksProblem(ProblemCode.NoGit, { cause });
  });
  const rows = listing
    .split(/\r?\n/)
    .map((line) => /^(\S+)\s+(.+) \(fetch\)/.exec(line))
    .flatMap((found) => (found?.[1] && found[2] ? [{ name: found[1], address: found[2] }] : []));
  const isOrigin = ({ name }: { name: string }) => name === "origin";
  return [...rows.filter(isOrigin), ...rows.filter((row) => !isOrigin(row))].map(({ address }) => address);
}

export const gameGit: GameGit = {
  async repo(directory) {
    for (const address of await remotesOf(directory)) {
      const repo = repoOf(address);
      if (repo) return repo;
    }
    throw new TasksProblem(ProblemCode.NoRemote);
  },
  branches: async (directory) => agentBranches(await git(directory, "worktree", "list", "--porcelain").catch(() => "")),
};
