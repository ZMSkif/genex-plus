/** A game with a git repository on a small Gitea of the test's own, and the Tasks plugin's calls on it. */
import { execFile } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { PluginContext, PluginHookContext, PluginHost } from "../../src/plugin-sdk/index.d.ts";
import { tasksPlugin } from "../../src/plugins/tasks/backend.ts";
import { type AgentBranch, type GameGit, gameGit } from "../../src/plugins/tasks/git.ts";
import { tmpDir } from "./tmp.ts";

const run = promisify(execFile);

export const TOKEN = "0123456789abcdef0123456789abcdef01234567";

type Row = Record<string, unknown>;

/** What the server holds; a test changes it. */
export interface Forge {
  url: string;
  /** Whether a request without the token is refused. */
  isPrivate: boolean;
  issues: Row[];
  pulls: Row[];
  commits: Row[];
  comments: Row[];
  /** Answers every request with this instead, when set. */
  instead: ((request: IncomingMessage, response: ServerResponse) => void) | null;
  /** Each request's path and authorization, in their order. */
  asked: Array<{ path: string; authorization: string | undefined }>;
  close(): Promise<void>;
}

const user = (login: string) => ({ login });

export const issue = (number: number, title: string, more: Row = {}): Row => ({
  number,
  title,
  body: "",
  state: "open",
  user: user("owner"),
  labels: [],
  assignees: [],
  milestone: null,
  comments: 0,
  updated_at: "2026-12-15T10:00:00Z",
  closed_at: null,
  ...more,
});

export const pull = (number: number, title: string, branch: string, more: Row = {}): Row => ({
  ...issue(number, title),
  head: { ref: branch },
  draft: false,
  merged: false,
  ...more,
});

const API = "/api/v1/repos/studio/game";

function answerOf(forge: Forge, url: URL): unknown {
  const route = url.pathname.slice(API.length);
  const inState = (rows: Row[]) => rows.filter(({ state }) => state === url.searchParams.get("state"));
  if (route === "") return { name: "game" };
  if (route === "/issues") return inState(forge.issues);
  if (route === "/pulls") return inState(forge.pulls);
  if (route === "/commits" || /^\/pulls\/\d+\/commits$/.test(route)) return forge.commits;
  if (/^\/issues\/\d+\/comments$/.test(route)) return forge.comments;
  const number = Number(/^\/(?:issues|pulls)\/(\d+)$/.exec(route)?.[1]);
  const found = forge.pulls.find((row) => row.number === number);
  if (found) return { ...found, pull_request: {} };
  return forge.issues.find((row) => row.number === number);
}

/** A Gitea with nothing in it, on this computer. */
export async function fakeForge(): Promise<Forge> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const { authorization } = request.headers;
    forge.asked.push({ path: `${url.pathname}${url.search}`, authorization });
    if (forge.instead) return forge.instead(request, response);
    const isIn = authorization === `token ${TOKEN}` || (!authorization && !forge.isPrivate);
    const answer = isIn ? answerOf(forge, url) : undefined;
    const total = Array.isArray(answer) ? { "x-total-count": String(answer.length) } : {};
    const missing = answer === undefined ? 404 : 200;
    response.writeHead(isIn ? missing : 401, {
      "content-type": "application/json",
      ...total,
    });
    return response.end(JSON.stringify(answer ?? { message: "no" }));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const forge: Forge = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    isPrivate: true,
    issues: [],
    pulls: [],
    commits: [],
    comments: [],
    instead: null,
    asked: [],
    close: () =>
      new Promise((closed) => {
        server.close(() => closed());
        server.closeAllConnections();
      }),
  };
  return forge;
}

/** What the plugin is told of the game's git: the real remote, and the copies a test names. */
export async function tasksGame(remote: string) {
  const directory = await tmpDir("tasks-game");
  await run("git", ["init", "-q", directory]);
  const setRemote = async (address: string) => {
    await run("git", ["-C", directory, "remote", "remove", "origin"]).catch(() => {});
    await run("git", ["-C", directory, "remote", "add", "origin", address]);
  };
  await setRemote(remote);
  const copies: AgentBranch[] = [];
  const opened: string[] = [];
  const git: GameGit = { repo: (folder) => gameGit.repo(folder), branches: async () => [...copies] };
  const kept = new Map<string, unknown>();
  const store = { saved: null as string | null, session: null as string | null };
  const services: Record<string, (args: Row) => unknown> = {
    "jobs.read": ({ id }) => structuredClone(kept.get(String(id)) ?? null),
    "jobs.write": ({ id, value }) => kept.set(String(id), structuredClone(value)) && true,
    "credentials.session": () => store.session,
    "credentials.read": () => {
      store.session = store.saved;
      return store.session;
    },
    "credentials.write": ({ token }) => {
      store.saved = String(token);
      store.session = store.saved;
    },
    "credentials.clear": () => {
      store.saved = null;
      store.session = null;
    },
  };
  const host = async (service: string, args: Row = {}) => {
    const answer = services[service];
    if (!answer) throw new Error(`no ${service} here`);
    return answer(args);
  };
  const plugin = await tasksPlugin({ git, open: async (page) => void opened.push(page) })({
    call: host,
  } as unknown as PluginHost);
  const contextOf = (more: Partial<PluginContext> = {}) =>
    ({ project: "game", directory, host, signal: new AbortController().signal, ...more }) as unknown as PluginContext;
  return {
    directory,
    setRemote,
    copies,
    opened,
    kept,
    store,
    // biome-ignore lint/suspicious/noExplicitAny: the page's answer is read field by field
    action: async (name: string, args: Row = {}): Promise<any> => plugin.action?.(name, args as never, contextOf()),
    // biome-ignore lint/suspicious/noExplicitAny: a tool's answer is read field by field
    tool: async (name: string, args: Row = {}): Promise<any> => plugin.tool?.(name, args as never, contextOf()),
    moment: async (hook: PluginHookContext, threadId = "thread") =>
      plugin.tool?.("note-agent", {}, contextOf({ hook, threadId })),
  };
}
