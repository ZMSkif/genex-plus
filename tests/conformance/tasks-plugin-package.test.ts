/**
 * The Tasks plugin as it ships, in the app's own plugin registry: the person saves a token once, the
 * app uses it again after a restart without a press, and Genex's moments reach the plugin.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import { HostMethod } from "../../src/shared/harness-api.ts";
import { HookEvent } from "../../src/shared/plugin-hooks.ts";
import { PluginToolAudience } from "../../src/shared/plugins.ts";
import { PluginRegistry } from "../../src/substrate/plugins/registry.ts";
import { type CoreLite, coreLite } from "../helpers/core-lite.ts";
import { PLUGIN_SDK_BACKEND } from "../helpers/plugins.ts";
import { type Forge, fakeForge, issue, TOKEN } from "../helpers/tasks-game.ts";
import { tmpDir } from "../helpers/tmp.ts";

const ID = "tasks";

describe("the Tasks plugin hears of agents through Genex's own moments", () => {
  let lite: CoreLite;
  let directory: string;
  const GAME = "tasks-moments";

  // biome-ignore lint/suspicious/noExplicitAny: the page's answer is read field by field
  const working = async (): Promise<any[]> => {
    const answer = await lite.core.plugins.action(ID, "overview", {}, { project: GAME, directory });
    return (answer as { working: unknown[] }).working;
  };
  const rows = async () => (await working()).map(({ title, branches }) => ({ title, branches }));

  before(async () => {
    lite = await coreLite();
    directory = (await lite.core.games.scaffold(GAME)).dir;
    const git = (...args: string[]) => execFileSync("git", ["-C", directory, ...args]);
    git("init", "-q");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "start");
  });
  after(async () => {
    lite.core.plugins.cancel();
    await lite.close();
  });

  for (const [whose, slug] of [
    ["a run's worker", () => "run_1"],
    ["a chat's worker", (threadId: string) => `chat-${threadId}`],
  ] as const) {
    it(`${whose} is found by its own copy's branch, and leaves when it ends`, async () => {
      const threadId = await lite.core.threadForGame(GAME);
      const api = lite.api() as unknown as Record<string, (params: unknown) => Promise<unknown>>;
      const run = slug(threadId);
      const scope = { project: GAME, threadId, ...(run === "run_1" ? { runId: run } : {}) };
      const worker = { id: "w1", title: whose };
      const branch = `work/${run}`;
      const copy = path.join(await tmpDir("tasks-copies"), "autopilot", run, "worker-w1");
      await api[HostMethod.HooksFire]?.({ ...scope, on: HookEvent.WorkerStart, worker });
      execFileSync("git", ["-C", directory, "worktree", "add", "-q", "-b", branch, copy]);
      assert.deepEqual(await rows(), [{ title: whose, branches: [branch] }]);
      await api[HostMethod.HooksFire]?.({ ...scope, on: HookEvent.WorkerEnd, worker });
      assert.deepEqual(await rows(), []);
    });
  }
});

describe("the built Tasks plugin in Genex", () => {
  let forge: Forge;
  let root: string;
  let game: string;
  const open: PluginRegistry[] = [];
  const kept = new Map<string, unknown>();
  let saved: string | null = null;

  const service = async (_id: string, method: string, args: { id: string; value: unknown; token: string }) => {
    if (method === "jobs.read") return kept.get(args.id) ?? null;
    if (method === "jobs.write") return kept.set(args.id, args.value) && true;
    if (method === "credentials.read") return saved;
    if (method === "credentials.write") saved = args.token;
    if (method === "credentials.clear") saved = null;
    return undefined;
  };
  const launch = async () => {
    const registry = new PluginRegistry(
      path.join(root, "installed"),
      path.join(root, "seeds"),
      PLUGIN_SDK_BACKEND,
      service,
    );
    open.push(registry);
    await registry.init();
    return registry;
  };
  const binding = () => ({ project: "game", directory: game });
  const overview = (registry: PluginRegistry) =>
    // biome-ignore lint/suspicious/noExplicitAny: the page's answer is read field by field
    registry.action(ID, "overview", {}, binding()) as Promise<any>;

  before(async () => {
    forge = await fakeForge();
    forge.issues = [issue(5, "Ship it")];
    root = await tmpDir("tasks-registry");
    const resources = path.join(root, "resources");
    await mkdir(resources);
    await buildPlugins(process.cwd(), resources, { dependencies: false });
    await cp(path.join(resources, "plugins", ID), path.join(root, "seeds", ID), { recursive: true });
    game = path.join(root, "game");
    await mkdir(game);
    execFileSync("git", ["init", "-q", game]);
    execFileSync("git", ["-C", game, "remote", "add", "origin", `${forge.url}/studio/game.git`]);
  });
  after(async () => {
    for (const registry of open) registry.cancel();
    await forge.close();
  });

  it("uses a token saved once after a restart, until it is removed", async () => {
    const first = await launch();
    assert.equal((await overview(first)).problem, "needs-token");
    // What the Plugins page's Connect presses: it changes nothing while no token is saved.
    assert.deepEqual(await first.action(ID, "connect", {}, binding()), { connected: false, problem: null });
    assert.deepEqual(await first.action(ID, "connect", { token: TOKEN }, binding()), {
      connected: true,
      problem: null,
    });
    assert.equal((await overview(first)).tasks[0].title, "Ship it");
    assert.deepEqual(first.heldCredentials(), [TOKEN], "the log redactor knows the bare token");
    first.cancel();

    const second = await launch();
    const again = await overview(second);
    assert.deepEqual([again.problem, again.connected, again.tasks.length], [null, true, 1]);
    await second.action(ID, "disconnect", {}, binding());
    assert.equal(saved, null);
    second.cancel();
    assert.equal((await overview(await launch())).problem, "needs-token");
  });

  it("hears of agents from Genex, and from no agent", async () => {
    const registry = await launch();
    const hook = { on: "worker.start", runId: "run_1", worker: { id: "w1", title: "#5 Ship it" } } as const;
    const moment = { ...binding(), threadId: "chat", hook };
    const note = `${ID}__note-agent`;
    await assert.rejects(registry.tool(note, {}, moment), "an agent can't write the record itself");
    const answer = await registry.tool(note, {}, moment, undefined, PluginToolAudience.Harness);
    assert.deepEqual(answer, {});
    const { working } = await overview(registry);
    assert.deepEqual(
      working.map(({ title }: { title: string }) => title),
      ["#5 Ship it"],
    );
  });
});
