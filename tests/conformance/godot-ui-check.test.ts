/**
 * The Godot screenshot at a chosen window size, and what the play script found wrong with the UI at
 * the stills' moment: a control past the screen's edge, two text or button controls on top of each
 * other. Godot itself never starts: a recording runner answers the play script's lines.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { uiIssues } from "../../src/plugins/godot/godot-output.ts";
import { type GodotCall, GodotJob } from "../../src/plugins/godot/godot-run.ts";
import { capturing, godotBackendFixture } from "../helpers/godot-fake-engine.ts";

type Answer = Record<string, unknown>;
const UI_LINES = ["GENEX_UI_OUT Main/HUD/Score 1200 10 200 40", "GENEX_UI_OVERLAP Main/HUD/Title Main/HUD/Start"].join(
  "\n",
);

async function withProject(capture: (call: GodotCall) => Promise<string>) {
  const fixture = await godotBackendFixture({ answers: { [GodotJob.Capture]: capture } });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, fixture.context());
  fixture.jobs.length = 0;
  const shoot = async (args: Record<string, string | number>) =>
    (await fixture.backend.tool?.(GodotTool.Screenshot, args, fixture.context())) as Answer;
  return { ...fixture, project: path.join(fixture.gameDir, "godot"), shoot };
}
const resolutionOf = (call: GodotCall | undefined) => call?.args[(call?.args.indexOf("--resolution") ?? -2) + 1];

describe("the Godot screenshot's size and UI check", () => {
  it("draws at the size asked for, 1280x720 when none is, and names UI past the edge or overlapping", async () => {
    const shots = capturing(["HeroCamera"]);
    const game = await withProject(async (call) => `${await shots(call)}\n${UI_LINES}\n`);
    const portrait = await game.shoot({ size: "720x1280" });
    assert.equal(resolutionOf(game.jobs.find((job) => job.call.job === GodotJob.Capture)?.call), "720x1280");
    assert.deepEqual(portrait.ui, {
      size: "720x1280",
      offscreen: ["Main/HUD/Score at 1200,10 size 200x40"],
      overlapping: ["Main/HUD/Title and Main/HUD/Start"],
    });
    game.jobs.length = 0;
    await game.shoot({});
    assert.equal(resolutionOf(game.jobs.find((job) => job.call.job === GodotJob.Capture)?.call), "1280x720");
  });

  it("says nothing of the UI when the play script found nothing wrong", async () => {
    const game = await withProject(capturing(["HeroCamera"]));
    const answer = await game.shoot({ size: "2560x1080" });
    assert.equal(answer.ui, undefined);
  });

  it("refuses a size that is not two whole numbers in range, starting nothing", async () => {
    const game = await withProject(capturing(["HeroCamera"]));
    for (const size of ["huge", "100x100", "1280", "1280x720x3", "0x720", "9000x720", "1280 x 720;rm", "-1280x720"]) {
      await assert.rejects(game.shoot({ size }), /size/i, size);
    }
    assert.equal(game.jobs.length, 0);
  });

  it("reads the play script's UI lines, at most twenty of each", () => {
    const many = Array.from({ length: 30 }, (_, n) => `GENEX_UI_OUT A/B${n} -5 0 10 10`).join("\n");
    assert.equal(uiIssues(many).offscreen.length, 20);
    assert.deepEqual(uiIssues("noise\nGENEX_SHOT x 1 f.png"), { offscreen: [], overlapping: [] });
  });
});
