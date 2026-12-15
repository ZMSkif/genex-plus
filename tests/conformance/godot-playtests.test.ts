/**
 * The Godot plugin's playtests over a fake engine: a scenario file checked before anything runs
 * (hostile names, links, keys, paths and numbers start no Godot), what each start of the game is
 * handed and what its answer becomes, pictures against their baselines, and the one report with its
 * priorities. `godot-playtests-live.test.ts` plays the same files in a real Godot.
 */
import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { type GameTestsBase, playScenarios, testReport, uncovered } from "../../src/plugins/godot/game-tests.ts";
import type { GodotInstall } from "../../src/plugins/godot/find-godot.ts";
import { GodotJob, type GodotCall } from "../../src/plugins/godot/godot-run.ts";
import { readScenario } from "../../src/plugins/godot/scenario-file.ts";
import { encodePng, type RgbImage } from "../../src/substrate/png.ts";
import type { PluginContext, PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import {
  godotBackendFixture,
  godotOutput,
  godotWindowsFixture,
  type JobAnswers,
  playArg,
  GODOT_472,
  recordingRunner,
  SCRIPTS,
} from "../helpers/godot-fake-engine.ts";
import { tmpDir } from "../helpers/tmp.ts";

type Answer = Record<string, unknown>;
type Args = Record<string, PluginScalar>;
type Line = Record<string, unknown>;
type Plan = {
  scene: string;
  size: number[];
  saves: string;
  last: boolean;
  frame: number;
  steps: Line[];
  checks: Line[];
};
/** The fake game's part: what it says after its start line, or null to stop right there. */
type Play = (plan: Plan, part: number) => Line[];

const CHECK = { node: "HUD/Score", property: "text", equals: "3" };
const HOST = { name: "host", args: ["--host", "--port={port}"] };
const ANNA = { name: "anna", args: ["--join", "--port={port}"] };
const withArg = (arg: unknown) => ({ ...ANNA, args: [arg] });
const resPath = (project: string, res: string) => path.join(project, res.replace(/^res:\/\//, ""));
const done = (frame: number): Line => ({ type: "done", frame });
const good: Play = (plan) => [
  ...plan.steps.map((step) => ({ type: "step", index: step.index, ok: true, frame: plan.frame + 6 })),
  ...(plan.last ? plan.checks.map((_check, index) => ({ type: "check", index, ok: true, frame: plan.frame + 6 })) : []),
  done(plan.frame + 6),
];

/** A scenario script played by the test: it reads its plan and says what `play` gives. */
function playing(project: () => string, play: Play, plans: Plan[] = []) {
  return async (call: GodotCall) => {
    const folder = resPath(project(), playArg(call, "run"));
    const part = Number(playArg(call, "part"));
    const plan: Plan = JSON.parse(await readFile(path.join(folder, `plan-${part}.json`), "utf8"));
    plans.push(plan);
    const said = [{ type: "start", scene: plan.scene, timesErrors: true, frame: plan.frame }, ...play(plan, part)];
    await writeFile(path.join(folder, `said-${part}.jsonl`), said.map((line) => `${JSON.stringify(line)}\n`).join(""));
    return "";
  };
}

/** The open game with a project, its playtest files, and a fake Godot. */
async function gameWith(files: Record<string, unknown>, answers: JobAnswers | ((project: () => string) => JobAnswers)) {
  let project = "";
  const own = typeof answers === "function" ? answers(() => project) : answers;
  const fixture = await godotBackendFixture({ answers: own });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, fixture.context());
  project = path.join(fixture.gameDir, "godot");
  await mkdir(path.join(project, "playtests"), { recursive: true });
  for (const [name, value] of Object.entries(files)) {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    await writeFile(path.join(project, "playtests", `${name}.json`), text);
  }
  fixture.jobs.length = 0;
  const call = async (tool: string, args: Args = {}) =>
    (await fixture.backend.tool?.(tool, args, fixture.context())) as Answer;
  return { ...fixture, project, call };
}

const ran = (jobs: ReadonlyArray<{ call: GodotCall }>) => jobs.map(({ call }) => call.job);

describe("a scenario file", () => {
  it("is refused by field, before anything runs, for each way it can be wrong", async () => {
    const project = await tmpDir("godot-scenario-");
    await writeFile(path.join(project, "project.godot"), "config_version=5\n");
    const one = (step: unknown) => ({ steps: [step], checks: [CHECK] });
    const check = (more: object) => ({ checks: [{ ...CHECK, ...more }] });
    const table: Array<[name: string, value: unknown, why: RegExp]> = [
      ["no object", [], /the scenario must be an object/],
      ["a field it doesn't know", { checks: [CHECK], script: "x" }, /no field "script"/],
      ["nothing checked", { steps: [{ wait: 1 }] }, /checks nothing/],
      ["two things in a step", one({ wait: 1, press: "a" }), /steps\[0\] must do one thing/],
      ["a key no one has", one({ press: "f13" }), /the key "f13"/],
      ["a key with arguments", one({ press: "a --script x.gd" }), /can't press/],
      ["no time", one({ wait: 0 }), /above 0/],
      ["endless time", one({ wait: 1e9 }), /at most 60/],
      ["time as text", one({ wait: "1" }), /must be seconds/],
      ["too long in all", { steps: Array.from({ length: 4 }, () => ({ wait: 60 })), checks: [CHECK] }, /180 seconds/],
      ["too many steps", { steps: Array.from({ length: 81 }, () => ({ wait: 1 })), checks: [CHECK] }, /at most 80/],
      ["too many restarts", { steps: Array(4).fill({ restart: true }), checks: [CHECK] }, /restarts/],
      ["a node above the scene", check({ node: "../Secret" }), /node's path/],
      ["a node inside and out", check({ node: "HUD/../../x" }), /node's path/],
      ["a property with code", check({ property: "text; OS.execute()" }), /property's name/],
      ["two comparisons", check({ above: 1 }), /needs a node and property with one of/],
      ["a word above another", { checks: [{ node: "A", property: "b", above: "c" }] }, /must be a number/],
      ["a value never kept", check({ equals: { remembered: "gold" } }), /no earlier remember/],
      ["a place off the window", one({ click: [2, 0.5] }), /shares of the window/],
      ["a size too small", { sizes: ["10x10"], checks: [CHECK] }, /160 to 3840/],
      ["a size with more in it", { sizes: ["1280x720 --editor"], checks: [CHECK] }, /160 to 3840/],
      ["a scene outside", { scene: "../../x.tscn", checks: [CHECK] }, /scene: /],
      ["a scene not there", { scene: "res://no.tscn", checks: [CHECK] }, /scene: /],
      ["luck with a fraction", { dice: 1.5, checks: [CHECK] }, /whole number/],
      ["no such priority", { priority: "P9", checks: [CHECK] }, /one of P0, P1, P2, P3/],
      ["a leaving player alone", one({ restart: true, away: 1 }), /only for a scenario with players/],
      ["ready for no one", one({ ready: true }), /only for a scenario with players/],
      ["one player", { players: [HOST] }, /2 to 4 copies/],
      ["five players", { players: Array(5).fill(HOST) }, /at most 4/],
      ["steps beside the players", { steps: [{ wait: 1 }], players: [HOST, ANNA] }, /keeps steps in each player/],
      ["two players of one name", { players: [HOST, HOST] }, /players\[1\].name must be a name of its own/],
      ["a player named as a path", { players: [HOST, { ...ANNA, name: "../x" }] }, /players\[1\].name/],
      ["no port", { players: [HOST, { ...ANNA, args: ["--join"] }] }, /players\[1\].args must hold \{port\}/],
      ["no arguments", { players: [HOST, { name: "anna" }] }, /must hold \{port\}/],
      ["an argument with a quote", { players: [HOST, withArg('{port}" --editor')] }, /without " or a backslash/],
      ["an argument on two lines", { players: [HOST, withArg("{port}\n--editor")] }, /on one line/],
      ["an argument that ends in a backslash", { players: [HOST, withArg("{port}\\")] }, /without " or a backslash/],
      ["an argument that is no text", { players: [HOST, withArg(7)] }, /must be text/],
      ["a program for a player", { players: [HOST, { ...ANNA, program: "cmd.exe" }] }, /no field "program"/],
      ["players that look at nothing", { players: [HOST, ANNA] }, /checks nothing/],
      ["a player too long away", { players: [HOST, { ...ANNA, steps: [{ restart: true, away: 99 }] }] }, /at most 30/],
      [
        "a player's value kept by another",
        {
          players: [
            { ...HOST, steps: [{ remember: "A", property: "b", as: "gold" }] },
            { ...ANNA, checks: [{ ...CHECK, equals: { remembered: "gold" } }] },
          ],
        },
        /players\[1\].checks\[0\].equals uses "gold"/,
      ],
    ];
    for (const [name, value, why] of table) await assert.rejects(readScenario(project, "one", value), why, name);
  });

  it("starts no Godot for a bad name, a missing file or a linked folder, and writes nothing through the link", async () => {
    const game = await gameWith({ jump: { checks: [CHECK] } }, {});
    for (const name of ["../jump", "a/b", "C:\\x", "con", "Jump", "jump.json", "-x"])
      await assert.rejects(game.call(GodotTool.PlayScenario, { name }), /isn't a scenario's name/, name);
    await assert.rejects(game.call(GodotTool.PlayScenario, { name: "fly" }), /no playtests\/fly\.json.*jump/);
    assert.deepEqual(ran(game.jobs), []);
    const outside = await tmpDir("godot-outside-");
    await writeFile(path.join(outside, "jump.json"), JSON.stringify({ checks: [CHECK] }));
    const other = await gameWith({}, {});
    await rm(path.join(other.project, "playtests"), { recursive: true });
    await symlink(outside, path.join(other.project, "playtests"), "junction");
    await assert.rejects(other.call(GodotTool.PlayScenario, {}), /never links/);
    await assert.rejects(other.call(GodotTool.TestReport, { only: "check" }));
    assert.deepEqual(await readdir(outside), ["jump.json"]);
  });

  it("names a file that is no scenario and still plays the others", async () => {
    const files = { broken: "{", empty: { steps: [] }, jump: { checks: [CHECK] } };
    const game = await gameWith(files, (project) => ({ [GodotJob.Scenario]: playing(project, good) }));
    const answer = await game.call(GodotTool.PlayScenario);
    assert.equal(answer.ok, false);
    assert.deepEqual(answer.plays, [{ scenario: "jump", size: "1280x720", result: "passed" }]);
    assert.match((answer.unreadable as string[]).join("\n"), /broken: the file isn't JSON.*\nempty: it checks nothing/);
  });
});

describe("play-scenario", () => {
  it("plays each size and each start of the game on its own saves, and leaves nothing in the project", async () => {
    const plans: Plan[] = [];
    const save = {
      sizes: ["1280x720", "720x1280"],
      steps: [{ press: "right", for: 1 }, { restart: true }],
      checks: [CHECK],
    };
    const game = await gameWith({ save }, (project) => ({ [GodotJob.Scenario]: playing(project, good, plans) }));
    const answer = await game.call(GodotTool.PlayScenario, { name: "save" });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(ran(game.jobs), [GodotJob.Import, ...Array(4).fill(GodotJob.Scenario)]);
    assert.deepEqual(
      plans.map(({ size, last, steps }) => [size.join("x"), last, steps.length]),
      [
        ["1280x720", false, 1],
        ["1280x720", true, 0],
        ["720x1280", false, 1],
        ["720x1280", true, 0],
      ],
    );
    assert.equal(new Set(plans.map(({ saves }) => saves)).size, 4);
    assert.ok(game.jobs.slice(1).every(({ call }) => call.args.includes("--headless")));
    assert.deepEqual(await readdir(path.join(game.project, ".godot", "genex-scenarios")), []);
  });

  it("says the step, the node and the value found when one fails, and what was not reached", async () => {
    const steps = [{ click: "Shop/Buy" }, { until: CHECK, within: 2 }, { wait: 1 }];
    const game = await gameWith({ shop: { steps, checks: [CHECK] } }, (project) => ({
      [GodotJob.Scenario]: playing(project, () => [
        { type: "step", index: 0, ok: true, frame: 6 },
        {
          type: "step",
          index: 1,
          ok: false,
          why: "value",
          node: "HUD/Score",
          property: "text",
          found: '"2"',
          late: true,
          frame: 126,
        },
        done(126),
      ]),
    }));
    const { plays } = await game.call(GodotTool.PlayScenario, { name: "shop" });
    assert.deepEqual(plays, [
      {
        scenario: "shop",
        size: "1280x720",
        result: "failed",
        failures: ['2.1s until HUD/Score:text equals "3": FAILED not within 2s: HUD/Score:text is "2"'],
        steps: [
          "0.1s click Shop/Buy: ok",
          '2.1s until HUD/Score:text equals "3": FAILED not within 2s: HUD/Score:text is "2"',
        ],
        checks: [],
        notes: ["Not reached: 1 steps and 1 checks."],
      },
    ]);
  });

  it("tells a game that stopped from one that said nothing at all", async () => {
    const wait = { wait: { steps: [{ wait: 1 }], checks: [CHECK] } };
    const closed = await gameWith(wait, (project) => ({
      [GodotJob.Scenario]: playing(project, () => [{ type: "begin", index: 0, frame: 1 }]),
    }));
    const [play] = (await closed.call(GodotTool.PlayScenario)).plays as Answer[];
    assert.equal(play?.result, "closed");
    assert.match(String(play?.failures), /closed itself during "wait 1s"/);
    const silent = await gameWith(wait, { [GodotJob.Scenario]: "" });
    const [nothing] = (await silent.call(GodotTool.PlayScenario)).plays as Answer[];
    assert.equal(nothing?.result, "not started");
  });

  it("stages both scripts for Windows's sandbox user and reads what was said from the project", async () => {
    const asked: string[][] = [];
    const pc = await godotWindowsFixture({
      installed: true,
      sandbox: async (request) => {
        const script = request.args.find((arg) => arg.endsWith("genex_scenario.gd"));
        if (!script) return {};
        const value = (key: string) =>
          request.args.find((arg) => arg.startsWith(`${key}=`))?.slice(key.length + 1) ?? "";
        asked.push([script, value("player")]);
        for (const file of [script, value("player")]) await access(file);
        const folder = resPath(project, value("run"));
        const plan: Plan = JSON.parse(await readFile(path.join(folder, "plan-0.json"), "utf8"));
        const said = [{ type: "start", frame: 0 }, ...good(plan, 0)];
        await writeFile(path.join(folder, "said-0.jsonl"), said.map((line) => JSON.stringify(line)).join("\r\n"));
        return {};
      },
    });
    const project = path.join(pc.gameDir, "godot");
    await pc.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, pc.context());
    await mkdir(path.join(project, "playtests"));
    await writeFile(path.join(project, "playtests", "jump.json"), JSON.stringify({ checks: [CHECK] }));
    const answer = (await pc.backend.tool?.(GodotTool.PlayScenario, {}, pc.context())) as Answer;
    assert.equal(answer.ok, true, JSON.stringify(answer));
    for (const file of asked.flat()) assert.ok(file.startsWith(path.join(project, ".godot", "genex-jobs")), file);
    assert.equal(asked.length, 1);
  });
});

/** What the launcher is handed, and what the test's copies say and log by their number. */
type Launched = {
  limit: number;
  ports: number[];
  copies: Array<{ args: string[]; away: number[]; waits: boolean }>;
  plans: Array<Plan & { dice: number; limit: number }>;
};
type Copies = {
  said?: (plan: Plan, at: number) => Line[] | null;
  logs?: string[];
  ended?: object | string | null;
};

/** The launcher played by the test: it reads its list and the first plans, and each copy says what `copies` gives. */
const launching = (project: () => string, copies: Copies, seen: Launched[] = []) => {
  const { said = (plan) => good(plan, 0), logs = [], ended = { port: 60085, stopped: [], never: [] } } = copies;
  return async (call: GodotCall) => {
    const folder = resPath(project(), playArg(call, "run"));
    assert.equal(path.resolve(String(call.args[call.args.indexOf("--path") + 1])), path.resolve(folder));
    const list = JSON.parse(await readFile(path.join(folder, "players.json"), "utf8"));
    const plans = [];
    for (const at of list.copies.keys()) {
      const plan = JSON.parse(await readFile(path.join(folder, String(at), "plan-0.json"), "utf8"));
      plans.push(plan);
      const lines = said({ ...plan, frame: 60 }, at);
      if (!lines) continue;
      const all = [{ type: "start", frame: 60, timesErrors: true }, ...lines];
      await writeFile(
        path.join(folder, String(at), "said-0.jsonl"),
        all.map((line) => JSON.stringify(line)).join("\n"),
      );
      await writeFile(path.join(folder, String(at), "log-0.txt"), logs[at] ?? "");
    }
    seen.push({ ...list, plans });
    if (ended !== null)
      await writeFile(path.join(folder, "ended.json"), typeof ended === "string" ? ended : JSON.stringify(ended));
    return "";
  };
};

describe("a scenario with players", () => {
  const score = { players: [HOST, { ...ANNA, checks: [CHECK] }] };
  /** The scenario on a Windows computer, or a Mac, whose Godot the test plays. */
  const play = async (file: object, copies: Copies = {}, seen: Launched[] = [], windows = true) => {
    const project = await tmpDir("godot-players-");
    await mkdir(path.join(project, "playtests"));
    await writeFile(path.join(project, "project.godot"), "config_version=5\n");
    await writeFile(path.join(project, "playtests", "meet.json"), JSON.stringify(file));
    const { run, jobs } = recordingRunner({
      [GodotJob.Players]: launching(() => project, copies, seen),
      [GodotJob.Scenario]: playing(() => project, good),
    });
    const signal = new AbortController().signal;
    const host = async () => assert.fail("the host is asked for nothing here");
    const context: PluginContext = { project: "meet", directory: project, signal, callId: 1, host };
    const version = { text: GODOT_472, major: 4, minor: 7, patch: 2, status: "stable", mono: false };
    const install: GodotInstall = { binary: "godot", app: null, version, supported: true };
    const base: GameTestsBase = {
      run,
      scripts: SCRIPTS,
      windows,
      now: Date.now,
      open: async () => ({
        project,
        install,
        job: { signal, host, game: project, project },
        storage: project,
      }),
      importProject: async () => undefined,
      check: async () => assert.fail("no check is asked for"),
      test: async () => assert.fail("no tests are asked for"),
    };
    const answer: Answer = await playScenarios(base, { name: "meet" }, context);
    assert.deepEqual(await readdir(path.join(project, ".godot", "genex-scenarios")).catch(() => []), []);
    const report = (): Promise<Answer> => testReport(base, { only: "scenarios" }, context);
    return { answer, jobs, report, only: (answer.plays as Answer[])[0] };
  };

  it("hands one job every copy's arguments, saves, luck and plan, with one limit over all", async () => {
    const seen: Launched[] = [];
    const steps = [{ ready: true }, { wait: 5 }, { restart: true, away: 2 }, { wait: 1 }];
    const { jobs, only } = await play({ dice: 7, players: [{ ...HOST, steps }, score.players[1]] }, {}, seen);
    assert.deepEqual(ran(jobs), [GodotJob.Players]);
    const [launched = assert.fail()] = seen;
    assert.deepEqual(launched.ports, [60080, 60089]);
    assert.deepEqual(launched.copies, [
      { args: HOST.args, away: [0, 2], waits: true },
      { args: ANNA.args, away: [0], waits: false },
    ]);
    assert.deepEqual(
      launched.plans.map(({ dice, last, steps: own }) => [dice, last, own.length]),
      [
        [7, false, 2],
        [8, true, 0],
      ],
    );
    assert.equal(new Set(launched.plans.map(({ saves }) => saves)).size, 2);
    const timeoutMs = jobs[0]?.call.timeoutMs ?? 0;
    assert.ok(launched.limit < 60 && timeoutMs > launched.limit * 1000 && timeoutMs < 90_000, String(timeoutMs));
    assert.equal(only?.result, "passed");
  });

  it("names the player in every line, and tells the worst copy first", async () => {
    const value = { ok: false, why: "value", node: "HUD/Score", property: "text", found: '"2"' };
    const { only } = await play(score, {
      said: (_plan, at) =>
        at === 0
          ? [{ type: "gate", gate: "steps", frame: 70 }]
          : [{ type: "check", index: 0, ...value, frame: 90 }, done(90)],
      logs: ["", "ERROR: the room broke\n   at: push_error (core/variant/variant_utility.cpp:1023)\n"],
    });
    assert.equal(only?.result, "closed");
    assert.deepEqual(only?.failures, [
      "host: The game closed itself after its last step: it called quit(), or it crashed.",
      'anna: 1.5s HUD/Score:text equals "3": FAILED: HUD/Score:text is "2"',
    ]);
    assert.match(String(only?.errors), /^anna: .*the room broke/);
  });

  it("tells a copy stopped at the limit, one never started, and a launcher that was stopped itself", async () => {
    const hung = await play(score, {
      said: (_plan, at) => (at === 0 ? [{ type: "begin", index: 0, frame: 70 }] : null),
      ended: { port: 60080, stopped: [0], never: [1] },
    });
    assert.equal(hung.only?.result, "hung");
    assert.match(
      String(hung.only?.failures),
      /^host: .*stopped answering.*anna: It was never started: host did not get far/,
    );
    for (const ended of [null, "{", "[]"]) {
      const lost = await play(score, { said: () => [], ended });
      assert.equal(lost.only?.result, "hung", String(ended));
    }
  });

  it("is named as not played, not as failed, with no free port and on a Mac", async () => {
    const busy = await play(score, { said: () => null, ended: { port: 0, stopped: [], never: [] } });
    assert.deepEqual([busy.answer.ok, busy.answer.plays], [false, []]);
    assert.match(String(busy.answer.notPlayed), /none of the ports 60080 to 60089/);
    const mac = await play(score, {}, [], false);
    assert.match(String(mac.answer.notPlayed), /only on Windows: on a Mac Genex runs Godot with no network/);
    assert.deepEqual(ran(mac.jobs), []);
    const report = await mac.report();
    assert.ok(!(report.findings as Answer[]).some(({ what }) => String(what).startsWith("meet")));
    assert.match(String(report.notTested), /meet at 1280x720: copies of a game can reach each other only on Windows/);
    assert.doesNotMatch(String(report.notTested), /no scenario has players/);
  });
});

/** A flat picture with `changed` of its first pixels in white. */
function picture(width: number, height: number, changed = 0): RgbImage {
  const rgb = new Uint8Array(width * height * 3).fill(60);
  rgb.fill(255, 0, changed * 3);
  return { width, height, rgb };
}

/** A capture that saves `now.picture` for every camera named. */
const taking = (now: { picture: RgbImage }, cameras: readonly string[]) => async (call: GodotCall) => {
  const lines: string[] = [];
  const [frame = "0"] = playArg(call, "shots").split(":");
  for (const [index, camera] of cameras.entries()) {
    const file = `${playArg(call, "out")}-${frame}-${index}.png`;
    await writeFile(file, encodePng(now.picture));
    lines.push(`GENEX_SHOT ${camera} ${frame} ${file}`);
  }
  return [...lines, "GENEX_PLAYED 60"].join("\n");
};

describe("compare-stills", () => {
  const view = { name: "title", tolerance: 1 };
  const game = async (more: object = {}) => {
    const now = { picture: picture(40, 25) };
    const answers = { [GodotJob.Capture]: taking(now, ["Wide", "Close"]) };
    const made = await gameWith({ visual: { views: [{ ...view, ...more }] } }, answers);
    const compare = async (args: Args = {}) => {
      const answer = await made.call(GodotTool.CompareStills, args);
      const [one = {}] = answer.views as Answer[];
      const { result, changedPercent, why } = one;
      return {
        ok: answer.ok,
        result,
        changedPercent,
        why,
        images: (answer.images as Answer[]).map(({ label }) => label),
      };
    };
    return { ...made, now, compare, baseline: path.join(made.project, "playtests", "visual", "title.png") };
  };

  it("writes a baseline only when asked, and keeps it through every comparison", async () => {
    const { compare, baseline, now } = await game();
    const first = await compare();
    assert.deepEqual([first.ok, first.result, first.images], [false, "no baseline", ["title now"]]);
    await assert.rejects(access(baseline));
    assert.equal((await compare({ keep: true })).result, "kept");
    const kept = await readFile(baseline);
    assert.deepEqual(await compare(), {
      ok: true,
      result: "same",
      changedPercent: 0,
      why: "the same",
      images: [],
    });
    now.picture = picture(40, 25, 100);
    const changed = await compare();
    assert.deepEqual([changed.result, changed.changedPercent, changed.ok], ["changed", 10, false]);
    assert.deepEqual(changed.images, ["title difference", "title now"]);
    assert.deepEqual(await readFile(baseline), kept);
  });

  it("goes by its tolerance and its masks, and calls another size a change", async () => {
    const masked = await game({ masks: [[0, 0, 1, 0.2]] });
    await masked.compare({ keep: true });
    masked.now.picture = picture(40, 25, 200);
    assert.equal((await masked.compare()).result, "same");
    masked.now.picture = picture(40, 25, 240);
    assert.equal((await masked.compare()).changedPercent, 5);
    masked.now.picture = picture(41, 25);
    assert.match(String((await masked.compare()).why), /baseline is 40x25 and the picture 41x25/);
    const loose = await game({ tolerance: 10 });
    await loose.compare({ keep: true });
    loose.now.picture = picture(40, 25, 100);
    assert.equal((await loose.compare()).result, "same");
  });

  it("names the cameras there are when the view's is not one, and refuses a hostile entry before Godot starts", async () => {
    const { compare } = await game({ camera: "Far" });
    assert.match(String((await compare()).why), /no genex_shot camera is called Far.*Wide, Close/);
    const table: Array<[object, RegExp]> = [
      [{ name: "../title" }, /name must be/],
      [{ masks: [[0, 0, 2, 1]] }, /shares of the picture/],
      [{ tolerance: 99 }, /0 to 50/],
      [{ scene: "/etc/passwd" }, /./],
      [{ size: "9x9" }, /160 to 3840/],
    ];
    for (const [more, why] of table) {
      const hostile = await game(more);
      await assert.rejects(hostile.compare({ keep: true }), why);
      assert.ok(!ran(hostile.jobs).includes(GodotJob.Capture));
    }
  });

  it("writes no baseline through a linked folder", async () => {
    const { project, compare } = await game();
    const outside = await tmpDir("godot-outside-");
    await symlink(outside, path.join(project, "playtests", "visual"), "junction");
    await assert.rejects(compare({ keep: true }));
    assert.deepEqual(await readdir(outside), []);
  });
});

describe("test-report", () => {
  const failing: Play = (plan) =>
    plan.checks.length === 0
      ? good(plan, 0)
      : [
          { type: "check", index: 0, ok: false, why: "no-node", node: "HUD/Score", property: "text", frame: 3 },
          done(3),
        ];
  const files = {
    shop: { priority: "P2", checks: [CHECK] },
    walk: { checks: [CHECK] },
    odd: "{",
    visual: { views: [{ name: "title" }] },
  };

  it("lists every part's findings worst first, with the call that repeats each, and what was not tested", async () => {
    const checkOutput = await godotOutput("check-parse-errors.log");
    const game = await gameWith(files, (project) => ({
      [GodotJob.Check]: checkOutput,
      [GodotJob.Scenario]: playing(project, failing),
      [GodotJob.Capture]: taking({ picture: picture(4, 4) }, ["Wide"]),
    }));
    const answer = await game.call(GodotTool.TestReport);
    const findings = answer.findings as Array<{ priority: string; what: string; repeat: string }>;
    const order = findings.map(({ priority }) => priority);
    assert.deepEqual(order, [...order].sort());
    const of = (what: string) => findings.find((one) => one.what.startsWith(what));
    assert.deepEqual(
      ["walk", "shop", "odd"].map((name) => [of(name)?.priority, of(name)?.repeat]),
      [
        ["P1", "godot__play-scenario name=walk size=1280x720"],
        ["P2", "godot__play-scenario name=shop size=1280x720"],
        ["P3", "godot__play-scenario name=odd"],
      ],
    );
    assert.ok(findings.some(({ priority, repeat }) => priority === "P1" && repeat === "godot__check"));
    const untested = (answer.notTested as string[]).join("\n");
    for (const said of [
      /neither GUT nor gdUnit4/,
      /No scenario covers menus, saves/,
      /title: it has no baseline/,
      /several players/,
    ])
      assert.match(untested, said);
    assert.equal(answer.file, "playtests/report.md");
    const file = await readFile(path.join(game.project, "playtests", "report.md"), "utf8");
    assert.match(file, /\*\*P2\*\* shop at 1280x720: .*there is no node HUD\/Score/);
    assert.match(file, /## Not tested/);
  });

  it("calls a main scene that does not start P0, and goes on with the other parts", async () => {
    const game = await gameWith({}, { [GodotJob.Scenario]: "" });
    const answer = await game.call(GodotTool.TestReport, { only: "scenarios,pictures" });
    const [first] = answer.findings as Array<{ priority: string; what: string }>;
    assert.equal(first?.priority, "P0");
    assert.match((answer.notTested as string[]).join("\n"), /check: left out[\s\S]*no scenarios[\s\S]*no pictures/);
    await assert.rejects(game.call(GodotTool.TestReport, { only: "check,secrets" }), /one or more of/);
  });

  it("knows which kinds of play, sizes and inputs no scenario has", async () => {
    const project = await tmpDir("godot-scenario-");
    await writeFile(path.join(project, "project.godot"), "config_version=5\n");
    const touch = await readScenario(project, "a", {
      covers: "menus",
      sizes: ["720x1280"],
      steps: [{ tap: "Start" }, { press: "pad_a" }],
      checks: [CHECK],
    });
    assert.deepEqual(uncovered([touch]), [
      "No scenario covers mechanics, saves, economy, progression, states, interface",
    ]);
  });
});
