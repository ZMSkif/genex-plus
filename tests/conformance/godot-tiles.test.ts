/**
 * The Godot plugin's `tiles`: a level's TileMapLayer or GridMap read, or painted and saved, by
 * Genex's tile script in a headless Godot. The call names a scene inside the game's Godot project
 * only, its operations are checked before any job, and the operations file Godot reads is gone
 * once the job ends.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import type { GodotCall } from "../../src/plugins/godot/godot-run.ts";
import { GodotJob } from "../../src/plugins/godot/godot-run.ts";
import { MAX_TILE_CELLS, TILES_SCRIPT, tilesAnswer } from "../../src/plugins/godot/tiles.ts";
import type { PluginObjectArgument, PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import { godotBackendFixture, playArg, SCRIPTS } from "../helpers/godot-fake-engine.ts";

const LAYER = '{"kind":"TileMapLayer","sources":[{"source":0,"tiles":[[0,0]]}],"used":3,"bounds":[0,0,2,0]}';

/** What the fake Godot saw of the operations file while its job ran. */
type Seen = { ops: string | null };

/** A game with a Godot project holding `levels/level.tscn`; Godot answers a tiles job with `answer`. */
async function withLevel(answer = `GENEX_TILES ${LAYER}`) {
  const seen: Seen = { ops: null };
  const tiles = async (call: GodotCall) => {
    const ops = playArg(call, "ops");
    if (ops) seen.ops = await readFile(path.join(call.cwd, ops.slice("res://".length)), "utf8");
    return answer;
  };
  const fixture = await godotBackendFixture({ answers: { [GodotJob.Tiles]: tiles } });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, fixture.context());
  const project = path.join(fixture.gameDir, "godot");
  await mkdir(path.join(project, "levels"), { recursive: true });
  await writeFile(path.join(project, "levels", "level.tscn"), "[gd_scene format=4]\n");
  await writeFile(path.join(project, "levels", "notes.txt"), "not a scene");
  fixture.jobs.length = 0;
  return { ...fixture, project, seen };
}

type Level = Awaited<ReturnType<typeof withLevel>>;

type Args = Record<string, PluginScalar | PluginObjectArgument>;

/** The tool as the host hands it its arguments, an object one included (API 3). */
const tiles = (level: Level, args: Args) =>
  level.backend.tool?.(GodotTool.Tiles, args, level.context()) as Promise<Record<string, unknown>>;

/** The operations files still in the project's cache folder. */
const leftOps = (level: Level) => readdir(path.join(level.project, ".godot", "genex-tiles")).catch(() => []);

describe("tiles", () => {
  it("reads a layer in one headless job that writes no operations", async () => {
    const level = await withLevel();
    const answer = await tiles(level, { scene: "res://levels/level.tscn", node: "Ground" });
    assert.equal(answer.kind, "TileMapLayer");
    assert.equal(answer.used, 3);
    assert.equal(level.jobs.length, 1);
    const call = level.jobs[0]?.call;
    assert.ok(call);
    assert.equal(call.job, GodotJob.Tiles);
    assert.deepEqual(call.args.slice(0, 5), [
      "--headless",
      "--path",
      level.project,
      "-s",
      path.join(SCRIPTS, TILES_SCRIPT),
    ]);
    assert.equal(playArg(call, "scene"), "res://levels/level.tscn");
    assert.equal(playArg(call, "node"), "Ground");
    assert.equal(playArg(call, "ops"), "");
    assert.deepEqual(call.writes, [level.project]);
    assert.equal(level.seen.ops, null);
  });

  it("hands Godot the checked operations for a TileMapLayer and removes them after", async () => {
    const level = await withLevel();
    const paint = {
      clear: true,
      set: [{ rect: [0, 0, 9, 0], source: 0, atlas: [1, 0] }],
      erase: [{ cells: [[5, 0]] }],
    };
    await tiles(level, { scene: "levels/level.tscn", node: "World/Ground", paint });
    const call = level.jobs[0]?.call;
    assert.ok(call);
    assert.equal(playArg(call, "kind"), "2d");
    assert.deepEqual(JSON.parse(level.seen.ops ?? "null"), {
      clear: true,
      set: [{ rect: [0, 0, 9, 0], source: 0, atlas: [1, 0], alt: 0 }],
      erase: [{ cells: [[5, 0]] }],
    });
    assert.deepEqual(await leftOps(level), []);
  });

  it("takes a GridMap's cubes and its paint as JSON text", async () => {
    const level = await withLevel();
    const paint = JSON.stringify({
      set: [
        { box: [0, 0, 0, 2, 0, 1], item: 3 },
        { cells: [[0, 1, 0]], item: 0 },
      ],
    });
    await tiles(level, { scene: "levels/level.tscn", node: "Grid", paint: JSON.parse(paint) });
    const call = level.jobs[0]?.call;
    assert.ok(call);
    assert.equal(playArg(call, "kind"), "3d");
    assert.deepEqual(JSON.parse(level.seen.ops ?? "null").set, [
      { box: [0, 0, 0, 2, 0, 1], item: 3, orientation: 0 },
      { cells: [[0, 1, 0]], item: 0, orientation: 0 },
    ]);
  });

  it("removes the operations when Godot refuses them, and says why", async () => {
    const level = await withLevel("GENEX_TILES_FAILED source 0 has no tile at (5, 5)");
    const paint = { set: [{ cells: [[0, 0]], source: 0, atlas: [5, 5] }] };
    await assert.rejects(tiles(level, { scene: "levels/level.tscn", paint }), /source 0 has no tile at \(5, 5\)/);
    assert.deepEqual(await leftOps(level), []);
  });

  const refused: Array<[string, Args, RegExp]> = [
    ["no scene named", {}, /Name the level/],
    ["a scene that is not there", { scene: "levels/none.tscn" }, /There is no scene res:\/\/levels\/none.tscn/],
    ["a file that is not a scene", { scene: "levels/notes.txt" }, /\.tscn or \.scn path inside/],
    ["a path up out of the project", { scene: "../../level.tscn" }, /inside the Godot project/],
    ["an absolute path", { scene: "C:/Games/level.tscn" }, /inside the Godot project/],
    ["a dot folder", { scene: ".godot/level.tscn" }, /inside the Godot project/],
    ["a node path that climbs", { scene: "levels/level.tscn", node: "../Other" }, /node is the layer's path/],
    ["paint that is not an object", { scene: "levels/level.tscn", paint: "fill it" }, /paint is an object/],
    ["an unknown paint field", { scene: "levels/level.tscn", paint: { fill: true } }, /paint has no field fill/],
    [
      "flat and grid fields in one call",
      {
        scene: "levels/level.tscn",
        paint: {
          set: [
            { cells: [[0, 0]], source: 0, atlas: [0, 0] },
            { box: [0, 0, 0, 1, 1, 1], item: 0 },
          ],
        },
      },
      /one kind of node/,
    ],
    [
      "a cell of the wrong size",
      { scene: "levels/level.tscn", paint: { set: [{ cells: [[0, 0, 0, 0]], item: 0 }] } },
      /needs cells/,
    ],
    ["a fractional cell", { scene: "levels/level.tscn", paint: { erase: [{ cells: [[0.5, 0]] }] } }, /whole number/],
    [
      "a set with no tile",
      { scene: "levels/level.tscn", paint: { set: [{ cells: [[0, 0]] }] } },
      /needs source and atlas/,
    ],
    [
      "a tile field on an erase",
      { scene: "levels/level.tscn", paint: { erase: [{ cells: [[0, 0]], source: 0 }] } },
      /has no field source/,
    ],
    [
      "an orientation past 23",
      { scene: "levels/level.tscn", paint: { set: [{ cells: [[0, 0, 0]], item: 0, orientation: 24 }] } },
      /orientation/,
    ],
    [
      "more cells than one call paints",
      { scene: "levels/level.tscn", paint: { set: [{ rect: [0, 0, 999, 999], source: 0, atlas: [0, 0] }] } },
      new RegExp(`at most ${MAX_TILE_CELLS} cells`),
    ],
  ];
  for (const [what, args, says] of refused)
    it(`refuses ${what} before any job, writing nothing`, async () => {
      const level = await withLevel();
      await assert.rejects(tiles(level, args), says);
      assert.equal(level.jobs.length, 0);
      assert.deepEqual(await leftOps(level), []);
    });

  it("reads the script's answer, its refusal and a timeout", () => {
    assert.deepEqual(tilesAnswer(`noise\nGENEX_TILES ${LAYER}\n`, false).bounds, [0, 0, 2, 0]);
    assert.throws(() => tilesAnswer("GENEX_TILES_FAILED Old is a TileMap", false), /Old is a TileMap/);
    assert.throws(() => tilesAnswer("GENEX_TILES {broken}", false), /could not be read/);
    assert.throws(() => tilesAnswer("", true), /in time/);
    assert.throws(() => tilesAnswer("", false), /stopped before it said anything/);
  });
});
