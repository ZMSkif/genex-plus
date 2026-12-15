/**
 * The Godot plugin's playtests against a real Godot, on a small made-up game: scenarios that pass
 * and fail for each reason, a restart that reads the game's own saves, two window sizes, pictures
 * against a baseline, and the report. Each job goes through the product's Windows runner over a host
 * that starts it as a plain process. Machine-dependent, so skipped unless a Godot is named:
 * `STUDIO_GODOT_BIN=C:/Tools/Godot/godot.exe node --test tests/conformance/godot-playtests-live.test.ts`.
 */
import assert from "node:assert/strict";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { before, describe, it } from "node:test";
import { liveGame, writeFiles, writeNeutralGame } from "../helpers/godot-neutral-game.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
const SKIP = (process.platform !== "win32" || !GODOT) && "Windows with STUDIO_GODOT_BIN only";
const LIVE_TIMEOUT_MS = 5 * 60 * 1000;

/** From the title to a coin, the shop, a restart that keeps the purse, and the second level. */
const COIN_RUN = {
  about: "A coin pays for the shop, and the purse is still there after the game is closed and opened",
  covers: "saves",
  scene: "res://title.tscn",
  sizes: ["1280x720", "720x1280"],
  steps: [
    { click: "Start" },
    { until: { scene: "res://level.tscn" } },
    { remember: "/root/Purse", property: "coins", as: "before" },
    { press: "right", for: 1 },
    { until: { node: "Coin", exists: false }, within: 2 },
    { check: { node: "/root/Purse", property: "coins", equals: { remembered: "before", plus: 5 } } },
    { tap: "Screen/Buy" },
    { remember: "/root/Purse", property: "coins", as: "left" },
    { restart: true },
    { click: "Start" },
    { until: { scene: "res://level.tscn" } },
  ],
  checks: [
    { node: "/root/Purse", property: "coins", equals: { remembered: "left" } },
    { node: "/root/Purse", property: "coins", equals: 2 },
    { node: "/root/Purse", property: "starts", above: 1 },
    { node: "Screen/Coins", property: "text", equals: "2" },
  ],
};

/** The purse the person saved in the game themselves. */
const OWN_SAVE = "Godot/app_userdata/Coins/purse.cfg";
const OWN_PURSE = "[purse]\n\ncoins=99\nstarts=7\n";

type Play = {
  scenario: string;
  size: string;
  result: string;
  failures?: string[];
  errors?: string[];
  steps?: string[];
};
type Game = Awaited<ReturnType<typeof liveGame>>;

let game: Game;

/** One scenario written and played. */
async function play(name: string, scenario: object): Promise<Play> {
  await writeFiles(game.project, { [`playtests/${name}.json`]: JSON.stringify(scenario) });
  const answer = await game.call("play-scenario", { name });
  const [only] = answer.plays as Play[];
  return only ?? assert.fail(JSON.stringify(answer));
}

describe("playtests on a real Godot", { skip: SKIP, timeout: LIVE_TIMEOUT_MS }, () => {
  before(async () => {
    game = await liveGame(await tmpDir("godot-playtests-"), GODOT);
    await writeNeutralGame(game.project);
  });

  it("plays on a computer where no play ran before", async () => {
    const checks = [{ node: "/root/Purse", property: "starts", equals: 1 }];
    const first = { about: "A new player", covers: "saves", scene: "res://level.tscn", steps: [{ wait: 0.2 }], checks };
    const { result, errors } = await play("first", first);
    assert.deepEqual([result, errors ?? []], ["passed", []]);
  });

  it("plays a scenario at two sizes, over a restart that reads the game's own saves", async () => {
    await writeFiles(game.project, { "playtests/coin-run.json": JSON.stringify(COIN_RUN) });
    const other = `${Math.floor(Date.now() / 1000)}-another-play`;
    await writeFiles(game.userData, {
      [OWN_SAVE]: OWN_PURSE,
      "Genex/plays/1000-left-by-a-crash/deep/save.dat": "x",
      [`Genex/plays/${other}/save.dat`]: "x",
    });
    const answer = await game.call("play-scenario", { name: "coin-run" });
    assert.equal(answer.ok, true, JSON.stringify(answer, null, 2));
    assert.deepEqual(
      (answer.plays as Play[]).map(({ size, result }) => [size, result]),
      [
        ["1280x720", "passed"],
        ["720x1280", "passed"],
      ],
    );
    // Each play started from no saves: the person's own are as they were, and no play left its folder but the one just made by another.
    assert.equal(await readFile(path.join(game.userData, OWN_SAVE), "utf8"), OWN_PURSE);
    assert.deepEqual(await readdir(path.join(game.userData, "Genex", "plays")), [other]);
    assert.deepEqual(await readdir(path.join(game.project, ".godot", "genex-scenarios")), []);
  });

  it("names the node and the value found, for each way a step fails", async () => {
    const cases: Array<[name: string, steps: object[], said: RegExp]> = [
      ["gone", [{ click: "Nowhere" }], /there is no node Nowhere in the scene now/],
      ["hidden", [{ click: "Secret" }], /Secret is hidden/],
      ["disabled", [{ click: "Later" }], /Later is disabled/],
      ["far", [{ click: "Far" }], /Far is past the window's edge, at \d+, \d+/],
      [
        "late",
        [{ until: { node: "Start", property: "text", equals: "Go" }, within: 0.5 }],
        /until Start:text equals "Go": FAILED not within 0.5s: Start:text is "Start"/,
      ],
      ["property", [{ check: { node: "Start", property: "speed", above: 1 } }], /Start has no property speed/],
      [
        "number",
        [{ check: { node: "Start", property: "text", above: 1 } }],
        /Start:text is "Start", which is no number/,
      ],
      ["still", [{ check: { node: "Start", property: "text", changes: true } }], /Start:text is still "Start"/],
    ];
    for (const [name, steps, said] of cases) {
      const played = await play(name, { steps, checks: [{ node: "Start", exists: true }] });
      assert.equal(played.result, "failed", name);
      assert.match(played.failures?.join("\n") ?? "", said);
    }
  });

  it("tells a game that closes itself, one that hangs, one that does not start and one that prints errors apart", async () => {
    const steps = (name: string) => [{ wait: 0.5 }, { click: name }, { wait: 1 }];
    const checks = [{ node: "Start", exists: true }];
    const closed = await play("closes", { steps: steps("Quit"), checks });
    assert.equal(closed.result, "closed");
    assert.match(closed.failures?.join() ?? "", /closed itself during "(click Quit|wait 1s)"/);
    const hung = await play("hangs", { steps: steps("Hang"), checks });
    assert.equal(hung.result, "hung");
    assert.match(hung.failures?.join() ?? "", /stopped answering during "(click Hang|wait 1s)"/);
    await rm(path.join(game.project, "playtests", "hangs.json"));
    const errors = await play("errors", { steps: steps("Break"), checks });
    assert.equal(errors.result, "errors");
    assert.match(errors.errors?.join() ?? "", /^0\.\ds .*the title broke/);
    assert.equal((await play("allowed", { steps: steps("Break"), checks, allowErrors: true })).result, "passed");
    await writeFiles(game.project, { "broken.tscn": "[gd_scene format=3]\n\n[node" });
    assert.equal((await play("broken", { scene: "res://broken.tscn", checks })).result, "not started");
  });

  it("keeps a baseline only when asked, then tells an unchanged picture, a changed one and a masked one", async () => {
    const view = { name: "level", scene: "res://level.tscn", camera: "HeroCamera", seconds: 0.5, size: "640x360" };
    const views = (more: object = {}) => ({
      "playtests/visual.json": JSON.stringify({ views: [{ ...view, ...more }] }),
    });
    const result = async (args = {}) => {
      const {
        views: [one],
        images,
      } = (await game.call("compare-stills", args)) as {
        views: Array<{ result: string; changedPercent?: number }>;
        images: Array<{ label: string }>;
      };
      return { ...one, images: images.map(({ label }) => label) };
    };
    await writeFiles(game.project, views());
    assert.equal((await result()).result, "no baseline");
    assert.equal((await result({ keep: true })).result, "kept");
    assert.deepEqual(await result(), {
      view: "level",
      size: "640x360",
      result: "same",
      changedPercent: 0,
      why: "the same",
      images: [],
    });
    const scene = await readFile(path.join(game.project, "level.tscn"), "utf8");
    await writeFiles(game.project, { "level.tscn": scene.replace("offset_right = 310.0", "offset_right = 500.0") });
    const changed = await result();
    assert.equal(changed.result, "changed");
    assert.deepEqual(changed.images, ["level difference", "level now"]);
    await writeFiles(game.project, views({ masks: [[0.45, 0.5, 0.4, 0.2]] }));
    assert.equal((await result()).result, "same");
    await writeFiles(game.project, { ...views(), "level.tscn": scene });
  });

  it("puts everything into one report, in the answer and in the game", async () => {
    const answer = await game.call("test-report", { only: "check,scenarios,pictures" });
    const findings = answer.findings as Array<{ priority: string; what: string }>;
    const said = findings.map(({ priority, what }) => `${priority} ${what}`).join("\n");
    assert.match(said, /^P0 (broken|closes) at 1280x720/);
    assert.match(said, /P1 gone at 1280x720: .*no node Nowhere/);
    assert.match(said, /P2 errors at 1280x720: .*the title broke/);
    assert.match((answer.notTested as string[]).join("\n"), /tests: left out of this report/);
    const file = await readFile(path.join(game.project, String(answer.file)), "utf8");
    assert.match(file, /\*\*P0\*\*/);
  });
});
