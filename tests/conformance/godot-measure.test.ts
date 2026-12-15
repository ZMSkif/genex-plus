/**
 * The Godot plugin's `measure-performance`: a scene played in real time in a window off the screen,
 * its frames read from the lines Genex's meter prints. What Godot can't say is answered as unknown
 * with why, never 0; a run the computer disturbed is called unreliable; and each measurement is kept
 * in the project's cache folder, compared with the one before it and with a named baseline.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { type GodotCall, GodotJob } from "../../src/plugins/godot/godot-run.ts";
import { MEASURE_SCRIPT } from "../../src/plugins/godot/performance.ts";
import { HISTORY_FILE, HISTORY_FOLDER, MAX_RECORDS } from "../../src/plugins/godot/performance-history.ts";
import type { PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import { godotBackendFixture, playArg, SCRIPTS } from "../helpers/godot-fake-engine.ts";

const INFO = {
  godot: "4.7.2-stable (official)",
  debugBuild: true,
  gpu: "Test GPU 9000",
  renderer: "forward_plus",
  driver: "vulkan",
  cpu: "Test CPU",
  width: 1280,
  height: 720,
  refreshRate: 60,
  physicsRate: 60,
  viewports: 1,
  undone: [] as string[],
  started: { scene: "res://main.tscn", engineMs: 700, sceneMs: 40, firstFrameMs: 900 },
};

type Drawn = { frameUs: number; gpuUs?: number; drawCalls?: number; frames?: number; slow?: Array<[number, number]> };

/** One window as the meter prints it: frames of one length, and a few slower ones. */
function perfWindow({ frameUs, gpuUs = 1500, drawCalls = 120, frames = 100, slow = [] }: Drawn) {
  return {
    frame: [[frameUs, frames], ...slow],
    process: [[2000, frames]],
    physics: [[300, frames]],
    draw: [[1000, frames]],
    gpu: [[gpuUs, frames]],
    drawCalls: [[drawCalls, frames]],
    primitives: [[50_000, frames]],
    objects: [[80, frames]],
    videoMemory: 64 * 1024 * 1024,
    textureMemory: 32 * 1024 * 1024,
    staticMemory: 48 * 1024 * 1024,
    nodes: 40,
    orphans: 0,
  };
}

/** What the meter prints for a run of these windows. */
const printed = (windows: object[], info: object = INFO) =>
  [
    "Godot Engine v4.7.2.stable.official",
    ...windows.map((one) => `GENEX_PERF_WINDOW ${JSON.stringify(one)}`),
    `GENEX_PERF_INFO ${JSON.stringify(info)}`,
    `GENEX_PERF_DONE ${windows.length}`,
  ].join("\n");
const steady = (drawn: Drawn, info: object = INFO) =>
  printed(
    Array.from({ length: 5 }, () => perfWindow(drawn)),
    info,
  );

type Args = Record<string, PluginScalar>;
type Frame = { medianMs: number; p95Ms: number; p99Ms: number; worstMs: number; fps: number; longFrames: unknown };
type Compared = {
  verdict: string;
  noise: string;
  changes: Record<string, { was: number; now: number; verdict: string }>;
};
type Answer = {
  frame: Frame;
  gpuMs: unknown;
  draws: Record<string, unknown>;
  memoryMb: Record<string, unknown>;
  machine: Record<string, unknown>;
  reliability: { reliable: boolean; spreadPercent: number; why: string[] };
  budgets?: Array<{ budget: string; met: boolean | string }>;
  previous: Compared | string;
  baseline?: Compared | string;
  notes: string[];
  summary: string;
};

/** A game with a Godot project, whose next measurements print what `runs` holds, in order. */
async function measured(runs: string[], busy: number | null = 0.05) {
  const left = [...runs];
  const fixture = await godotBackendFixture({
    answers: { [GodotJob.Measure]: async () => left.shift() ?? "" },
    busy: async () => busy,
  });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "3d", name: "Valley" }, fixture.context());
  fixture.jobs.length = 0;
  const project = path.join(fixture.gameDir, "godot");
  const measure = async (args: Args = {}) =>
    (await fixture.backend.tool?.(GodotTool.MeasurePerformance, args, fixture.context())) as Answer;
  const history = async () =>
    JSON.parse(await readFile(path.join(project, ...HISTORY_FOLDER, HISTORY_FILE), "utf8")).records as Array<
      Record<string, unknown>
    >;
  return { ...fixture, project, measure, history };
}

const measureJob = (jobs: Array<{ call: GodotCall }>) => {
  const found = jobs.find((job) => job.call.job === GodotJob.Measure)?.call;
  assert.ok(found, "a measurement ran");
  return found;
};
const compared = (value: Compared | string | undefined): Compared => {
  assert.ok(value && typeof value !== "string", String(value));
  return value;
};

describe("measure-performance", () => {
  it("draws in a window off the screen, in real time, with vsync off and the warm-up apart", async () => {
    const game = await measured([steady({ frameUs: 5000 })]);
    await game.measure({ scene: "main.tscn", seconds: 10, warmup: 4, keys: "right 1.5, space", size: "1920x1080" });
    const call = measureJob(game.jobs);
    assert.equal(call.gpu, true);
    for (const flag of ["--disable-vsync", "--position", "--resolution", "1920x1080"])
      assert.ok(call.args.includes(flag), flag);
    assert.ok(!call.args.includes("--fixed-fps"), "frame rates don't exist at a fixed one");
    assert.ok(!call.args.includes("--headless"));
    assert.equal(playArg(call, "scene"), "res://main.tscn");
    assert.equal(playArg(call, "warmup"), "4");
    assert.equal(playArg(call, "seconds"), "10");
    assert.equal(playArg(call, "keys"), "right@0:90;space@90:6");
    assert.equal(playArg(call, "measure"), path.join(SCRIPTS, MEASURE_SCRIPT));
    assert.deepEqual(call.stagedInputs, [path.join(SCRIPTS, "genex_play.gd"), path.join(SCRIPTS, MEASURE_SCRIPT)]);
    assert.deepEqual(call.writes, [game.project]);
    assert.equal(game.jobs[0]?.call.job, GodotJob.Import, "the project is imported first");
  });

  it("answers frame times, the rates they come to and the machine they are of", async () => {
    const slow: Array<[number, number]> = [
      [9000, 8],
      [40_000, 2],
    ];
    const answer = await (await measured([steady({ frameUs: 5000, slow })])).measure();
    assert.equal(answer.frame.medianMs, 5);
    assert.equal(answer.frame.p95Ms, 9);
    assert.equal(answer.frame.p99Ms, 40);
    assert.equal(answer.frame.worstMs, 40);
    assert.equal(answer.frame.fps, 200);
    assert.deepEqual(answer.frame.longFrames, { count: 10, longerThanMs: 16.67, of: 550 });
    assert.equal(answer.gpuMs && (answer.gpuMs as { median: number }).median, 1.5);
    assert.deepEqual(answer.machine, {
      gpu: "Test GPU 9000",
      cpu: "Test CPU",
      renderer: "forward_plus",
      driver: "vulkan",
      size: "1280x720",
      godot: "4.7.2-stable (official)",
      build: "debug (the editor's own Godot, not an exported game)",
      sandboxed: true,
    });
    assert.equal(answer.memoryMb.video, 64);
    assert.match(answer.notes.join(" "), /this computer's numbers/);
    assert.match(answer.notes.join(" "), /phone/);
  });

  it("says unknown and why where Godot gives no number, never 0", async () => {
    const bare = { ...perfWindow({ frameUs: 5000, gpuUs: 0 }), videoMemory: null, staticMemory: null, orphans: null };
    const answer = await (
      await measured([printed(Array(5).fill(bare), { ...INFO, renderer: "gl_compatibility", driver: "opengl3" })], null)
    ).measure();
    assert.match(String(answer.gpuMs), /^unknown: .*gl_compatibility/);
    assert.match(String(answer.memoryMb.video), /^unknown: /);
    assert.match(String(answer.memoryMb.static), /^unknown: /);
    assert.doesNotMatch(JSON.stringify(answer.previous), /gpuMs/);
  });

  it("calls a run unreliable when its windows differ, the computer was busy or frames were few", async () => {
    const uneven = printed([5000, 5100, 9000, 5000, 5000].map((frameUs) => perfWindow({ frameUs })));
    const shaken = await (await measured([uneven])).measure();
    assert.equal(shaken.reliability.reliable, false);
    assert.equal(shaken.reliability.spreadPercent, 80);
    const busy = await (await measured([steady({ frameUs: 5000 })], 0.72)).measure();
    assert.equal(busy.reliability.reliable, false);
    assert.match(busy.reliability.why.join(" "), /72%/);
    const few = await (await measured([steady({ frameUs: 900_000, frames: 2 })])).measure();
    assert.equal(few.reliability.reliable, false);
    assert.equal((await (await measured([steady({ frameUs: 5000 })])).measure()).reliability.reliable, true);
  });

  it("notes the caps it took off and a pace something outside Godot sets", async () => {
    const capped = await (
      await measured([steady({ frameUs: 5000 }, { ...INFO, undone: ["fpsCap", "vsync", "<b>"] })])
    ).measure();
    assert.match(capped.notes.join(" "), /fpsCap, vsync/);
    assert.doesNotMatch(capped.notes.join(" "), /<b>/);
    const paced = await (await measured([steady({ frameUs: 16_670 })])).measure();
    assert.equal(paced.reliability.reliable, false);
    assert.match(paced.reliability.why.join(" "), /60 a second/);
  });

  it("compares with the one before: better, worse, or within a stated noise", async () => {
    const game = await measured([
      steady({ frameUs: 5000 }),
      steady({ frameUs: 5100 }),
      steady({ frameUs: 8000, drawCalls: 400 }),
      steady({ frameUs: 4000 }),
    ]);
    assert.match(String((await game.measure()).previous), /^none/);
    const same = compared((await game.measure()).previous);
    assert.equal(same.verdict, "within noise");
    assert.match(same.noise, /%/);
    const worse = compared((await game.measure()).previous);
    assert.equal(worse.verdict, "worse");
    assert.equal(worse.changes.drawCalls?.verdict, "worse");
    assert.deepEqual([worse.changes.medianMs?.was, worse.changes.medianMs?.now], [5.1, 8]);
    assert.equal(compared((await game.measure()).previous).verdict, "better");
    assert.equal((await game.history()).length, 4);
  });

  it("says it can't tell when another program slowed some windows, though their medians agree", async () => {
    const calm = perfWindow({ frameUs: 1280 });
    const slowed = perfWindow({ frameUs: 1280, slow: [[12_000, 30]] });
    const game = await measured([printed(Array(5).fill(calm)), printed([calm, slowed, slowed, calm, calm])]);
    await game.measure();
    const answer = await game.measure();
    assert.equal(answer.reliability.reliable, false);
    assert.match(answer.reliability.why.join(" "), /slowest frames/);
    assert.match(compared(answer.previous).verdict, /^can't tell/);
  });

  it("compares with a named baseline, only of the same test", async () => {
    const other = { ...INFO, renderer: "mobile" };
    const game = await measured([
      steady({ frameUs: 5000 }),
      steady({ frameUs: 9000 }),
      steady({ frameUs: 9000 }, other),
      steady({ frameUs: 9000 }),
    ]);
    await game.measure({ saveAs: "before lods" });
    assert.equal(compared((await game.measure({ compareWith: "before lods" })).baseline).verdict, "worse");
    const elsewhere = await game.measure({ compareWith: "before lods" });
    assert.match(String(elsewhere.baseline), /renderer/);
    assert.match(String(elsewhere.previous), /^none/);
    assert.match(String((await game.measure({ compareWith: "before lods", size: "720x1280" })).baseline), /size/);
    const jobs = game.jobs.length;
    await assert.rejects(game.measure({ compareWith: "nothing" }), /before lods/);
    assert.equal(game.jobs.length, jobs, "an unknown baseline is refused before Godot runs");
  });

  it("says which budgets are met, and which can't be told", async () => {
    const answer = await (await measured([steady({ frameUs: 14_000, drawCalls: 900, gpuUs: 3000 })])).measure({
      targetFps: 60,
      maxDrawCalls: 500,
      maxVideoMemoryMb: 100,
    });
    assert.deepEqual(
      answer.budgets?.map((budget) => budget.met),
      [true, false, true],
    );
    const unknown = printed(Array(5).fill({ ...perfWindow({ frameUs: 5000 }), videoMemory: null }));
    const blind = await (await measured([unknown])).measure({ maxVideoMemoryMb: 100 });
    assert.match(String(blind.budgets?.[0]?.met), /^unknown: /);
  });

  it("keeps the history small, named baselines apart, in Godot's own cache folder", async () => {
    const game = await measured([]);
    const folder = path.join(game.project, ...HISTORY_FOLDER);
    const run = steady({ frameUs: 5000 });
    const filled = await measured(Array(3).fill(run));
    await filled.measure({ saveAs: "first" });
    const [first] = await filled.history();
    const many = Array.from({ length: MAX_RECORDS + 20 }, (_, index) => ({
      ...first,
      baseline: null,
      medianMs: index,
    }));
    const file = path.join(filled.project, ...HISTORY_FOLDER, HISTORY_FILE);
    await writeFile(file, JSON.stringify({ version: 1, records: [first, ...many] }));
    await filled.measure();
    const kept = await filled.history();
    assert.equal(kept.length, MAX_RECORDS + 1);
    assert.equal(kept[0]?.baseline, "first");
    assert.equal(HISTORY_FOLDER[0], ".godot", "never in a commit: the folder Godot's own .gitignore names");
    assert.deepEqual(await readdir(folder).catch(() => []), []);
  });

  it("shows the plugin's page the newest measurement of each scene", async () => {
    const menu = { ...INFO, started: { ...INFO.started, scene: "res://ui/menu.tscn" } };
    const game = await measured(
      [steady({ frameUs: 5000 }), steady({ frameUs: 8000 }), steady({ frameUs: 2000 }, menu)],
      0.9,
    );
    const shown = async () => {
      const said = (await game.backend.action?.("status", {}, game.context())) as Record<"measurements", unknown[]>;
      assert.ok(said);
      return said.measurements as Array<Record<string, unknown>>;
    };
    assert.deepEqual(await shown(), []);
    for (let run = 0; run < 3; run++) await game.measure();
    const found = await shown();
    assert.deepEqual(
      found.map(({ scene, fps, medianMs, reliable }) => [scene, fps, medianMs, reliable]),
      [
        ["menu", 500, 2, false],
        ["main", 125, 8, false],
      ],
    );
  });

  it("reads a history someone broke as far as it can, and starts again from one it can't", async () => {
    const game = await measured(Array(3).fill(steady({ frameUs: 5000 })));
    await game.measure();
    const file = path.join(game.project, ...HISTORY_FOLDER, HISTORY_FILE);
    const [good] = await game.history();
    const bad = [null, 7, { ...good, medianMs: "fast" }, { ...good, baseline: { a: 1 } }, { ...good, at: 5 }];
    await writeFile(file, JSON.stringify({ version: 1, records: [...bad, good] }));
    assert.equal(compared((await game.measure()).previous).verdict, "within noise");
    assert.equal((await game.history()).length, 2);
    await writeFile(file, "{broken");
    assert.match(String((await game.measure()).previous), /^none/);
  });

  it("writes no history through a linked folder, and answers the numbers all the same", async () => {
    const game = await measured([steady({ frameUs: 5000 })]);
    const outside = path.join(game.root, "outside");
    await mkdir(outside, { recursive: true });
    const folder = path.join(game.project, ...HISTORY_FOLDER);
    await mkdir(path.dirname(folder), { recursive: true });
    await rm(folder, { recursive: true, force: true });
    await symlink(outside, folder, "junction");
    const answer = await game.measure();
    assert.equal(answer.frame.medianMs, 5);
    assert.match(answer.notes.join(" "), /not kept/);
    assert.deepEqual(await readdir(outside), []);
  });

  it("names the commit the game is at, from a plain repository, packed refs or a worktree", async () => {
    const hash = "0123456789abcdef0123456789abcdef01234567";
    const tables: Array<[string, (game: string) => Promise<void>, string | null]> = [
      [
        "a branch",
        async (game) => {
          await mkdir(path.join(game, ".git", "refs", "heads"), { recursive: true });
          await writeFile(path.join(game, ".git", "HEAD"), "ref: refs/heads/main\n");
          await writeFile(path.join(game, ".git", "refs", "heads", "main"), `${hash}\n`);
        },
        hash,
      ],
      [
        "packed refs",
        async (game) => {
          await mkdir(path.join(game, ".git"), { recursive: true });
          await writeFile(path.join(game, ".git", "HEAD"), "ref: refs/heads/main\n");
          await writeFile(path.join(game, ".git", "packed-refs"), `# pack-refs\n${hash} refs/heads/main\n`);
        },
        hash,
      ],
      [
        "a worktree",
        async (game) => {
          const main = path.join(path.dirname(game), "main", ".git");
          await mkdir(path.join(main, "worktrees", "game"), { recursive: true });
          await mkdir(path.join(main, "refs", "heads"), { recursive: true });
          await writeFile(path.join(main, "refs", "heads", "side"), `${hash}\n`);
          await writeFile(path.join(main, "worktrees", "game", "HEAD"), "ref: refs/heads/side\n");
          await writeFile(path.join(main, "worktrees", "game", "commondir"), "../..\n");
          await writeFile(path.join(game, ".git"), `gitdir: ${path.join(main, "worktrees", "game")}\n`);
        },
        hash,
      ],
      [
        "a HEAD that climbs",
        async (game) => {
          await mkdir(path.join(game, ".git"), { recursive: true });
          await writeFile(path.join(game, ".git", "HEAD"), "ref: ../../secret\n");
          await writeFile(path.join(path.dirname(game), "secret"), `${hash}\n`);
        },
        null,
      ],
      ["no git", async () => {}, null],
    ];
    for (const [what, make, commit] of tables) {
      const game = await measured([steady({ frameUs: 5000 })]);
      await make(game.gameDir);
      await game.measure();
      assert.equal((await game.history())[0]?.commit, commit, what);
    }
  });

  const refused: Array<[string, Args, RegExp]> = [
    ["a scene out of the project", { scene: "../../level.tscn" }, /isn't a scene of this project/],
    ["an absolute scene", { scene: "C:/Games/level.tscn" }, /isn't a scene of this project|has no scene/],
    ["a scene that isn't one", { scene: "player.gd" }, /isn't a scene of this project/],
    ["a scene that isn't there", { scene: "levels/none.tscn" }, /has no scene/],
    ["too few seconds", { seconds: 1 }, /seconds/],
    ["too many seconds", { seconds: 600 }, /seconds/],
    ["seconds that aren't a number", { seconds: "ten" }, /seconds/],
    ["a negative warm-up", { warmup: -1 }, /warmup/],
    ["keys past the end", { seconds: 5, warmup: 0, keys: "right 20" }, /keys/],
    ["a key Genex can't press", { keys: "f13 1" }, /isn't a key/],
    ["a size that isn't one", { size: "1280x720 --headless" }, /size/],
    ["a frame rate of nothing", { targetFps: 0 }, /targetFps/],
    ["a budget that isn't whole", { maxDrawCalls: 1.5 }, /maxDrawCalls/],
    ["a baseline named as a path", { saveAs: "../../evil" }, /saveAs/],
    ["a baseline to compare with named as a path", { compareWith: "a/b" }, /compareWith/],
  ];
  for (const [what, args, says] of refused)
    it(`refuses ${what} before Godot runs, writing nothing`, async () => {
      const game = await measured([steady({ frameUs: 5000 })]);
      await assert.rejects(game.measure(args), says);
      assert.equal(game.jobs.length, 0);
      await assert.rejects(game.history());
    });

  const failed: Array<[string, string, RegExp]> = [
    ["nothing", "", /no measurement/],
    ["a scene that doesn't load", "GENEX_NO_SCENE res://main.tscn", /res:\/\/main\.tscn/],
    ["no window", "GENEX_PERF_FAILED Godot has no window to draw in here", /no window/],
    ["lines that aren't the meter's", printed([{ frame: "fast" }, { frame: [["a", 1]] }]), /no measurement/],
    ["a machine without its name", printed([perfWindow({ frameUs: 5000 })], { gpu: 7 }), /no measurement/],
  ];
  for (const [what, output, says] of failed)
    it(`refuses a run that printed ${what}, keeping no record`, async () => {
      const game = await measured([output]);
      await assert.rejects(game.measure(), says);
      await assert.rejects(game.history());
    });

  it("measures what a game that ended itself played, and says so", async () => {
    const early = printed([perfWindow({ frameUs: 5000 }), perfWindow({ frameUs: 5000 })])
      .split("\n")
      .filter((line) => !line.startsWith("GENEX_PERF_DONE"))
      .join("\n");
    const answer = await (await measured([early])).measure();
    assert.equal(answer.reliability.reliable, false);
    assert.match(answer.reliability.why.join(" "), /2 of 5/);
  });
});
