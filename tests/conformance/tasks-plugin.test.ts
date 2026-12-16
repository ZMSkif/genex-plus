/**
 * The Tasks plugin: which server a git remote names, where the access token goes, and which agent is
 * shown on which task.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Agent } from "../../src/plugins/tasks/agents.ts";
import { referencesIn } from "../../src/plugins/tasks/forge.ts";
import { agentAt, agentBranches, gameGit } from "../../src/plugins/tasks/git.ts";
import { workOf } from "../../src/plugins/tasks/links.ts";
import { pageOpener } from "../../src/plugins/tasks/open-page.ts";
import { commitPageOf, pageOf, repoOf } from "../../src/plugins/tasks/repo.ts";
import { MINUTE_MS } from "../../src/shared/duration.ts";
import { type Forge, fakeForge, issue, pull, TOKEN, tasksGame } from "../helpers/tasks-game.ts";
import { tmpDir } from "../helpers/tmp.ts";

describe("the server a git remote names", () => {
  const READ: ReadonlyArray<readonly [remote: string, server: string, api: string]> = [
    [
      "https://git.example.com/studio/game.git",
      "https://git.example.com",
      "https://git.example.com/api/v1/repos/studio/game",
    ],
    [
      "https://git.example.com:3000/studio/game/",
      "https://git.example.com:3000",
      "https://git.example.com:3000/api/v1/repos/studio/game",
    ],
    [
      "https://example.com/git/studio/game.git",
      "https://example.com/git",
      "https://example.com/git/api/v1/repos/studio/game",
    ],
    [
      "git@git.example.com:studio/game.git",
      "https://git.example.com",
      "https://git.example.com/api/v1/repos/studio/game",
    ],
    [
      "ssh://git@git.example.com:2222/studio/game.git",
      "https://git.example.com",
      "https://git.example.com/api/v1/repos/studio/game",
    ],
    ["git@github.com:studio/game.git", "https://github.com", "https://api.github.com/repos/studio/game"],
    ["https://www.github.com/studio/game", "https://github.com", "https://api.github.com/repos/studio/game"],
    ["http://localhost:3000/studio/game", "http://localhost:3000", "http://localhost:3000/api/v1/repos/studio/game"],
    ["http://192.168.1.5/studio/game", "http://192.168.1.5", "http://192.168.1.5/api/v1/repos/studio/game"],
    // Plain http over the internet would show the token to anybody on the way.
    [
      "http://git.example.com/studio/game",
      "https://git.example.com",
      "https://git.example.com/api/v1/repos/studio/game",
    ],
    [
      "http://10.evil.example.com/studio/game",
      "https://10.evil.example.com",
      "https://10.evil.example.com/api/v1/repos/studio/game",
    ],
  ];
  for (const [remote, server, api] of READ)
    it(`reads ${remote}`, () => {
      const repo = repoOf(remote);
      assert.deepEqual([repo?.server, repo?.api], [server, api]);
    });

  it("drops a login inside the address", () => {
    const repo = repoOf("https://person:secret@git.example.com/studio/game.git");
    assert.equal(repo?.server, "https://git.example.com");
    assert.doesNotMatch(JSON.stringify(repo), /person|secret/);
  });

  const REFUSED = [
    "",
    "C:/games/game.git",
    "C:\\games\\game.git",
    "/srv/git/game.git",
    "../game",
    "file:///srv/studio/game",
    "git://git.example.com/studio/game",
    "javascript:alert(1)//studio/game",
    "https://git.example.com/game",
    "https://github.com/extra/studio/game",
    "https://git.example.com/studio/ga me",
    "https://git.example.com/studio/game?token=1&x=/a/b&calc",
    "https://git.example.com/stu%2fdio/game",
    "git@git.example.com:studio/../game",
    'git@git.example.com:studio/game"&calc',
    "--upload-pack=calc:studio/game",
  ];
  for (const remote of REFUSED)
    it(`reads no server from ${JSON.stringify(remote)}`, () => {
      const repo = repoOf(remote);
      // An address may lose its question; nothing but plain names ever gets into a page's address.
      if (repo) assert.match(pageOf(repo, 1), /^https:\/\/[\w.:-]+(\/[\w.-]+)+\/issues\/1$/);
      else assert.equal(repo, null);
    });

  it("makes the addresses of its pages itself", () => {
    const repo = repoOf("git@github.com:studio/game.git");
    assert.ok(repo);
    assert.equal(pageOf(repo, 7), "https://github.com/studio/game/issues/7");
    assert.equal(commitPageOf(repo, "abc1234"), "https://github.com/studio/game/commit/abc1234");
  });

  it("opens them with the system's own program", () => {
    assert.equal(pageOpener("win32", { SystemRoot: "D:\\Win" }), "D:\\Win\\explorer.exe");
    assert.equal(pageOpener("darwin", {}), "/usr/bin/open");
  });
});

describe("the game's git", () => {
  const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, ...args], { stdio: "pipe" });

  it("takes origin first, then another remote it can read", async () => {
    const folder = await tmpDir("tasks-remotes");
    git(folder, "init", "-q");
    git(folder, "remote", "add", "backup", "https://backup.example.com/studio/game");
    assert.equal((await gameGit.repo(folder)).server, "https://backup.example.com");
    git(folder, "remote", "add", "origin", "https://git.example.com/studio/game");
    assert.equal((await gameGit.repo(folder)).server, "https://git.example.com");
  });

  it("says when there is no repository or no server", async () => {
    const folder = await tmpDir("tasks-none");
    await assert.rejects(gameGit.repo(path.join(folder, "missing")), { code: "no-git" });
    git(folder, "init", "-q");
    await assert.rejects(gameGit.repo(folder), { code: "no-remote" });
  });

  it("finds the branches in agents' copies, a copy inside a copy too", async () => {
    const root = await tmpDir("tasks-copies");
    const game = path.join(root, "game");
    await mkdir(game);
    git(game, "init", "-q");
    git(game, "config", "user.email", "test@example.com");
    git(game, "config", "user.name", "Test");
    await writeFile(path.join(game, "a.txt"), "a");
    git(game, "add", ".");
    git(game, "commit", "-qm", "first");
    git(game, "worktree", "add", "-q", "-b", "claude/MENU-7", path.join(root, "autopilot/run_1/worker-w2/.scratch/wt"));
    git(game, "worktree", "add", "-q", "--detach", path.join(root, "autopilot/run_1/worker-w3"));
    git(game, "worktree", "add", "-q", "-b", "person", path.join(root, "elsewhere"));
    assert.deepEqual(await gameGit.branches(game), [{ run: "run_1", worker: "w2", branch: "claude/MENU-7" }]);
  });

  it("reads Windows paths and line ends", () => {
    assert.deepEqual(agentAt("C:\\G\\autopilot\\chat-a_b\\worker-w12\\x"), { run: "chat-a_b", worker: "w12" });
    assert.equal(agentAt("C:/G/autopilot/run_1"), null);
    const listing =
      "worktree C:/G\r\nbranch refs/heads/main\r\n\r\nworktree C:/s/autopilot/r/worker-w1\r\nbranch refs/heads/x/y\r\n";
    assert.deepEqual(agentBranches(listing), [{ run: "r", worker: "w1", branch: "x/y" }]);
  });
});

describe("the numbers a text names", () => {
  it("takes #N and not what only looks like one", () => {
    assert.deepEqual(referencesIn("Closes #12, see #7 and #12"), [12, 7]);
    assert.deepEqual(referencesIn("colour #123abc, other/repo#5, &#39; page#4"), []);
  });
});

describe("what an agent works on", () => {
  const task = (number: number, title: string) => ({ number, title, refs: [] });
  const listing = {
    tasks: [task(5, "MENU-7: ship it"), task(6, "MENU-71: later"), task(7, "Sounds"), task(8, "MENU-7-B: more")],
    pulls: [{ number: 20, title: "Ship", branch: "claude/SHIP", refs: [7, 999] }],
    commits: [],
    openCount: null,
  } as never;
  const agent = (title: string, ...branches: string[]) => ({ title, branches }) as unknown as Agent;

  it("goes by its branch's pull request and the tasks that names", () =>
    assert.deepEqual(workOf(agent("Anything", "claude/SHIP"), listing), { pulls: [20], tasks: [7] }));
  it("goes by its branch's code before there is a pull request, and by the whole code only", () =>
    assert.deepEqual(workOf(agent("Anything", "claude/MENU-7"), listing), { pulls: [], tasks: [5] }));
  it("goes by a number in its title", () =>
    assert.deepEqual(workOf(agent("#6 Later"), listing), { pulls: [], tasks: [6] }));
  it("says nothing for a branch that names no task", () =>
    assert.deepEqual(workOf(agent("Sounds of Dante", "main", "claude/SOUNDS"), listing), { pulls: [], tasks: [] }));
});

describe("Tasks on a game", () => {
  let forge: Forge;
  let game: Awaited<ReturnType<typeof tasksGame>>;
  beforeEach(async () => {
    forge = await fakeForge();
    forge.issues = [
      issue(5, "MENU-7: ship it", { labels: [{ name: "P1", color: "#ff0000" }], comments: 1, body: "Do it." }),
      issue(7, "Sounds"),
      issue(3, "Old", { state: "closed", closed_at: "2026-12-10T10:00:00Z" }),
      issue(4, "Newer", { state: "closed", closed_at: "2026-12-14T10:00:00Z" }),
    ];
    forge.pulls = [pull(20, "Ship", "claude/SHIP", { body: "Closes #7" })];
    forge.commits = [
      {
        sha: "abcdef1234",
        commit: { message: "Ship (#5)\n\nmore", author: { name: "A", date: "2026-12-15T10:00:00Z" } },
      },
    ];
    forge.comments = [{ user: { login: "owner" }, created_at: "2026-12-15T10:00:00Z", body: "Please" }];
    game = await tasksGame(`${forge.url}/studio/game.git`);
  });
  afterEach(() => forge.close());
  const connect = () => game.action("connect", { token: TOKEN });
  const start = (id: string, title: string, runId = "run_1") =>
    game.moment({ on: "worker.start", runId, worker: { id, title } });

  it("asks for a token on a private repository, and sends none by itself", async () => {
    const { problem, repo, saved } = await game.action("overview");
    assert.deepEqual([problem, repo.name, saved], ["needs-token", "studio/game", false]);
    assert.ok(forge.asked.every(({ authorization }) => authorization === undefined));
  });

  it("reads an open repository without a token", async () => {
    forge.isPrivate = false;
    const { problem, tasks } = await game.action("overview");
    assert.equal(problem, null);
    assert.deepEqual(
      tasks.map(({ number }: { number: number }) => number),
      [5, 7, 4, 3],
    );
  });

  it("keeps a token its server accepted, and never shows it", async () => {
    assert.deepEqual(await connect(), { connected: true, problem: null });
    const seen = await game.action("overview");
    assert.deepEqual([seen.problem, seen.connected, seen.openCount], [null, true, 2]);
    const said = JSON.stringify([seen, await game.action("detail", { number: 5 }), [...game.kept]]);
    assert.ok(!said.includes(TOKEN));
  });

  for (const [why, token, problem] of [
    ["a token the server refuses", "f".repeat(40), "token-refused"],
    ["two words", "Bearer abcdefgh", "bad-token"],
    ["a header smuggled in", "abcdefgh\r\nx-evil: 1", "bad-token"],
    ["nothing", "", "bad-token"],
    ["something else than text", { a: 1 }, "bad-token"],
  ] as const)
    it(`does not keep ${why}`, async () => {
      assert.deepEqual(await game.action("connect", { token }), { connected: false, problem });
      assert.equal(game.store.saved, null);
    });

  it("never sends the token to another server the remote is changed to", async () => {
    await connect();
    const other = await fakeForge();
    try {
      await game.setRemote(`${other.url}/studio/game.git`);
      const { problem, saved, connected } = await game.action("overview");
      assert.deepEqual([problem, saved, connected], ["needs-token", false, false]);
      await game.action("detail", { number: 5 });
      assert.ok(other.asked.length > 0);
      assert.ok(other.asked.every(({ authorization }) => authorization === undefined));
    } finally {
      await other.close();
    }
  });

  it("follows no redirect, so the token stays with its server", async () => {
    await connect();
    const other = await fakeForge();
    try {
      forge.instead = (request, response) => {
        response.writeHead(307, { location: `${other.url}${request.url}` });
        response.end();
      };
      assert.equal((await game.action("overview", { refresh: true })).problem, "unreachable");
      assert.equal(other.asked.length, 0);
    } finally {
      await other.close();
    }
  });

  it("forgets the token when asked, and asks for it again", async () => {
    await connect();
    await game.action("disconnect");
    assert.equal(game.store.saved, null);
    assert.equal((await game.action("overview")).problem, "needs-token");
  });

  it("answers how things stand when the Plugins page connects without a token", async () => {
    assert.deepEqual(await game.action("connect"), { connected: false, problem: null });
    await connect();
    assert.deepEqual(await game.action("connect"), { connected: true, problem: null });
  });

  for (const [why, status, body, problem] of [
    ["a page that is no API", 200, "<html>", "not-a-forge"],
    ["a server in trouble", 502, "{}", "unreachable"],
    ["too many requests", 429, "{}", "busy"],
  ] as const)
    it(`says ${problem} for ${why}`, async () => {
      forge.instead = (_request, response) => {
        response.writeHead(status);
        response.end(body);
      };
      assert.equal((await game.action("overview")).problem, problem);
    });

  it("gives up on an answer without an end", async () => {
    forge.instead = (_request, response) => {
      response.writeHead(200);
      const more = () => {
        while (!response.destroyed && response.write("x".repeat(64 * 1024)));
        if (!response.destroyed) response.once("drain", more);
      };
      more();
    };
    assert.equal((await game.action("overview")).problem, "not-a-forge");
  });

  it("shows who works on what: the pull request's task, else the branch's", async () => {
    await connect();
    await Promise.all([start("w1", "Ships"), start("w2", "Second"), start("w3", "Third")]);
    game.copies.push({ run: "run_1", worker: "w1", branch: "claude/SHIP" });
    game.copies.push({ run: "run_1", worker: "w2", branch: "claude/MENU-7" });
    game.copies.push({ run: "run_2", worker: "w3", branch: "claude/MENU-7" });
    const { working, tasks } = await game.action("overview");
    const told = (title: string) => {
      const row = working.find((one: { title: string }) => one.title === title);
      return [row.pulls, row.tasks].map((rows) => rows.map(({ number }: { number: number }) => number));
    };
    assert.deepEqual(told("Ships"), [[20], [7]]);
    assert.deepEqual(told("Second"), [[], [5]]);
    assert.deepEqual(told("Third"), [[], []]);
    assert.deepEqual(tasks[0].agents, [{ title: "Second", working: true }]);
    assert.deepEqual(await game.action("status"), { connected: true, badge: "3", tone: "info" });
  });

  it("keeps an ended agent's task after its copy is gone", async () => {
    await connect();
    await start("w1", "Ships");
    game.copies.push({ run: "run_1", worker: "w1", branch: "claude/MENU-7" });
    await game.moment({ on: "worker.end", runId: "run_1", worker: { id: "w1", title: "Ships" } });
    game.copies.length = 0;
    const { working, tasks } = await game.action("overview");
    assert.deepEqual(working, []);
    assert.deepEqual(tasks[0].agents, [{ title: "Ships", working: false }]);
    assert.deepEqual(await game.action("status"), { connected: true });
  });

  it("ends every agent of a run that ended, and no other's", async () => {
    await start("w1", "One");
    await start("w1", "Two", "run_2");
    await game.moment({ on: "run.end", runId: "run_1" });
    const { working } = await game.action("overview");
    assert.deepEqual(
      working.map(({ title }: { title: string }) => title),
      ["Two"],
    );
  });

  it("calls no agent of an app that was closed working", async () => {
    await start("w1", "One");
    const [[record, value]] = [...game.kept] as [[string, { agents: Agent[] }]];
    game.kept.set(record, { agents: value.agents.map((agent) => ({ ...agent, app: agent.app + 1 })) });
    assert.deepEqual((await game.action("overview")).working, []);
  });

  it("asks the server nothing for the button, and little for a page opened twice", async () => {
    await connect();
    await game.action("overview");
    const asked = forge.asked.length;
    await Promise.all([game.action("status"), game.action("overview"), game.tool("list-tasks")]);
    assert.equal(forge.asked.length, asked);
  });

  it("tells a task in full, and says when there is none", async () => {
    await connect();
    const { task, text, comments, commits } = await game.action("detail", { number: 5 });
    assert.deepEqual([task.title, text, comments[0].text], ["MENU-7: ship it", "Do it.", "Please"]);
    assert.deepEqual(
      commits.map(({ title }: { title: string }) => title),
      ["Ship (#5)"],
    );
    assert.equal((await game.action("detail", { number: 99 })).problem, "no-such-task");
    forge.isPrivate = false;
    await game.action("disconnect");
    assert.equal((await game.action("detail", { number: 99 })).problem, "no-such-task");
  });

  it("reads an open GitHub repository seldom: sixty requests an hour are all it gives", async (t) => {
    await game.setRemote("https://github.com/studio/game.git");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const asked = t.mock.method(globalThis, "fetch", async () => Response.json([]));
    assert.equal((await game.action("overview")).problem, null);
    const once = asked.mock.callCount();
    t.mock.timers.tick(9 * MINUTE_MS);
    await game.action("overview");
    assert.equal(asked.mock.callCount(), once, "nine minutes later the same reading serves");
    t.mock.timers.tick(2 * MINUTE_MS);
    await game.action("overview");
    assert.equal(asked.mock.callCount(), 2 * once);
    assert.ok(6 * once <= 60, "an open page stays within the hour's requests");
  });

  it("tells a pull request that went in from one that was only closed", async () => {
    await connect();
    const closed = { state: "closed", closed_at: "2026-12-14T10:00:00Z" };
    forge.pulls = [pull(21, "In", "a", { ...closed, merged: true }), pull(22, "Dropped", "b", closed)];
    const { pulls } = await game.action("overview");
    assert.deepEqual(
      pulls.map(({ state }: { state: string }) => state),
      ["merged", "closed"],
    );
  });

  it("opens only a page of the game's own repository", async () => {
    await game.action("open-page", { number: 5, url: "https://evil.example.com" });
    await game.action("open-page", { sha: "abcdef1234" });
    const page = `${forge.url}/studio/game`;
    assert.deepEqual(game.opened, [`${page}/issues/5`, `${page}/commit/abcdef1234`]);
    for (const args of [{}, { number: "5&calc" }, { sha: "../x" }, { number: -1 }])
      await assert.rejects(game.action("open-page", args));
    assert.equal(game.opened.length, 2);
  });

  it("gives agents the tasks and who is on them", async () => {
    await connect();
    await start("w1", "#7 Sounds");
    const { tasks, openPullRequests } = await game.tool("list-tasks");
    assert.deepEqual(
      tasks.map(({ number, agents }: { number: number; agents: string[] }) => [number, agents]),
      [
        [5, []],
        [7, ["#7 Sounds"]],
      ],
    );
    assert.deepEqual(openPullRequests, [{ number: 20, title: "Ship", branch: "claude/SHIP", names: [7] }]);
    assert.equal((await game.tool("list-tasks", { search: "p1 ship" })).tasks.length, 1);
    assert.equal((await game.tool("list-tasks", { state: "closed" })).tasks[0].number, 4);
    assert.deepEqual((await game.tool("read-task", { number: 7 })).pullRequests, [
      { number: 20, title: "Ship", state: "open" },
    ]);
    assert.deepEqual((await game.tool("read-task", { number: 20 })).tasks, [{ number: 7, title: "Sounds" }]);
  });

  it("never holds an agent back when its record can't be kept", async () => {
    assert.deepEqual(await game.moment({ on: "worker.start" }, ""), {});
  });
});
