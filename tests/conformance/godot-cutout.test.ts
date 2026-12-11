/**
 * The Godot plugin's `cut-background`: a sprite's flat background made clear by Genex's cut script
 * in a headless Godot. The call names files inside the game's Godot project only, never replaces
 * the picture it cuts, and runs one sandboxed job that writes only in the project.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { CUTOUT_SCRIPT, cutoutAnswer } from "../../src/plugins/godot/cutout.ts";
import { GodotJob } from "../../src/plugins/godot/godot-run.ts";
import type { PluginScalar } from "../../src/shared/plugins.ts";
import { godotBackendFixture, PNG_BYTES, playArg, SCRIPTS } from "../helpers/godot-fake-engine.ts";

type Fixture = Awaited<ReturnType<typeof godotBackendFixture>> & { project: string };

/** A game with a Godot project holding `art/hero.png`, its jobs cleared; Godot answers a cut with `cut`. */
async function withPicture(cut = "GENEX_CUTOUT_DONE 64 48 1200"): Promise<Fixture> {
  const fixture = await godotBackendFixture({ answers: { [GodotJob.Cutout]: cut } });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, fixture.context());
  const project = path.join(fixture.gameDir, "godot");
  await mkdir(path.join(project, "art"), { recursive: true });
  await writeFile(path.join(project, "art", "hero.png"), PNG_BYTES);
  await writeFile(path.join(project, "art", "notes.txt"), "not a picture");
  fixture.jobs.length = 0;
  return { ...fixture, project };
}

const cut = (fixture: Fixture, args: Record<string, PluginScalar>) =>
  fixture.backend.tool?.(GodotTool.CutBackground, args, fixture.context()) as Promise<Record<string, unknown>>;

describe("cut-background", () => {
  it("cuts a picture into <name>-cut.png beside it, in one headless job that writes only in the project", async () => {
    const fixture = await withPicture();
    const answer = await cut(fixture, { image: "res://art/hero.png" });
    assert.equal(answer.file, "res://art/hero-cut.png");
    assert.deepEqual([answer.width, answer.height], [64, 48]);
    assert.equal(fixture.jobs.length, 1);
    const call = fixture.jobs[0]?.call;
    assert.ok(call);
    assert.equal(call.job, GodotJob.Cutout);
    assert.deepEqual(call.args.slice(0, 5), [
      "--headless",
      "--path",
      fixture.project,
      "-s",
      path.join(SCRIPTS, CUTOUT_SCRIPT),
    ]);
    assert.equal(playArg(call, "from"), "res://art/hero.png");
    assert.equal(playArg(call, "to"), "res://art/hero-cut.png");
    assert.equal(playArg(call, "tolerance"), "10");
    assert.deepEqual(call.writes, [fixture.project]);
    assert.equal(call.gpu, false);
  });

  it("passes the agent's tolerance, trim and holes-too choices, and its own out", async () => {
    const fixture = await withPicture();
    await cut(fixture, {
      image: "art/hero.png",
      out: "art/hero_clear.png",
      tolerance: 25,
      trim: true,
      everywhere: true,
    });
    const call = fixture.jobs[0]?.call;
    assert.ok(call);
    assert.equal(playArg(call, "to"), "res://art/hero_clear.png");
    assert.equal(playArg(call, "tolerance"), "25");
    assert.equal(playArg(call, "trim"), "1");
    assert.equal(playArg(call, "everywhere"), "1");
  });

  const refused: Array<[string, Record<string, PluginScalar>, RegExp]> = [
    ["no picture named", {}, /Name the picture/],
    ["a picture that is not there", { image: "art/none.png" }, /There is no picture res:\/\/art\/none.png/],
    ["a file that is not a picture", { image: "art/notes.txt" }, /not a PNG, JPEG or WebP/],
    ["a path up out of the project", { image: "../../secret.png" }, /inside the Godot project/],
    ["an absolute path", { image: "C:/Windows/win.png" }, /inside the Godot project/],
    ["a rooted path", { image: "/etc/hero.png" }, /inside the Godot project/],
    ["Godot's own cache folder", { image: ".godot/imported/x.png" }, /inside the Godot project/],
    ["an out that leaves the project", { image: "art/hero.png", out: "../hero.png" }, /inside the Godot project/],
    ["an out in a dot folder", { image: "art/hero.png", out: ".git/hero.png" }, /inside the Godot project/],
    ["an out that is not a PNG", { image: "art/hero.png", out: "art/hero.jpg" }, /must name a .png/],
    ["an out that is the picture", { image: "art/hero.png", out: "res://art/HERO.png" }, /must differ from image/],
    ["an out in a folder not there", { image: "art/hero.png", out: "gone/hero.png" }, /no folder res:\/\/gone/],
    ["a tolerance out of range", { image: "art/hero.png", tolerance: 90 }, /tolerance is a number from 1 to 60/],
    ["a tolerance that is not a number", { image: "art/hero.png", tolerance: "10" }, /tolerance is a number/],
  ];
  for (const [what, args, words] of refused)
    it(`refuses ${what}, and runs nothing`, async () => {
      const fixture = await withPicture();
      const before = await readdir(path.join(fixture.project, "art"));
      await assert.rejects(cut(fixture, args), words);
      assert.equal(fixture.jobs.length, 0);
      assert.deepEqual(await readdir(path.join(fixture.project, "art")), before);
    });

  it("refuses a picture reached through a link out of the project", {
    skip: process.platform === "win32" && "making a link needs a privilege this Windows user may lack",
  }, async () => {
    const fixture = await withPicture();
    const outside = path.join(fixture.gameDir, "elsewhere.png");
    await writeFile(outside, PNG_BYTES);
    await symlink(outside, path.join(fixture.project, "art", "linked.png"));
    await assert.rejects(cut(fixture, { image: "art/linked.png" }), /inside the Godot project/);
    assert.equal(fixture.jobs.length, 0);
  });

  it("says why Godot didn't cut, in its words", async () => {
    const fixture = await withPicture("GENEX_CUTOUT_FAILED no flat background: the picture's edge has no one colour");
    await assert.rejects(cut(fixture, { image: "art/hero.png" }), /didn't cut the background: no flat background/);
  });
});

describe("the cut script's answer", () => {
  it("reads the cut's size and cleared pixels, else why not, else a time-out", () => {
    assert.deepEqual(cutoutAnswer("noise\nGENEX_CUTOUT_DONE 313 300 185155\n", false), {
      width: 313,
      height: 300,
      cleared: 185155,
    });
    assert.throws(() => cutoutAnswer("GENEX_CUTOUT_FAILED already transparent: x", false), /already transparent/);
    assert.throws(() => cutoutAnswer("", true), /in time/);
    assert.throws(() => cutoutAnswer("", false), /stopped before it said anything/);
  });
});
