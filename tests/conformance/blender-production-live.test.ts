// Blender Production for real: the built package runs its tools in the process sandbox with the Blender
// installed on this computer, on a neutral figure made by the same route, up to a .glb for Godot that is
// loaded back and compared. Opt-in (`STUDIO_BLENDER_TESTS=1`, Windows with Blender 5.2 or newer): each
// job starts a Blender, in a user folder of its own. `STUDIO_BLENDER_KEEP` names a folder to keep the game in.
import assert from "node:assert/strict";
import { cp, readFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { type LiveProduction, liveProduction } from "../helpers/blender-production.ts";

const isLive = process.platform === "win32" && process.env.STUDIO_BLENDER_TESTS === "1";
const FIGURE = "assets/figure.blend";
const PNG_SIGNATURE = "89504e47";

describe("Blender Production in the installed Blender", {
  skip: !isLive && "Windows with STUDIO_BLENDER_TESTS=1 only",
}, () => {
  let live: LiveProduction;

  before(async () => {
    live = await liveProduction();
  });

  after(async () => {
    const keep = process.env.STUDIO_BLENDER_KEEP;
    if (keep && live) await cp(live.game, keep, { recursive: true, force: true });
    await live?.dispose();
  });

  it("measures a model and judges it, making no file", async () => {
    const answer = await live.run({
      tool: "skills/qa_check",
      file: FIGURE,
      arguments: { objects: ["SM_Body", "SM_Shirt"] },
    });
    assert.equal(typeof answer.pass, "boolean");
    assert.deepEqual(Object.keys(answer.result?.objects ?? {}).sort(), ["SM_Body", "SM_Shirt"]);
    assert.deepEqual(answer.files, []);
  });

  it("answers review pictures and delivers them", async () => {
    const answer = await live.run({
      tool: "skills/review_shots",
      file: FIGURE,
      arguments: { objects: ["SM_Body"], res: 256, views: ["front", "left"] },
    });
    assert.ok(answer.images.length > 0);
    const sheet = await readFile(path.join(live.game, live.made(answer, ".png")));
    assert.equal(sheet.subarray(0, 4).toString("hex"), PNG_SIGNATURE);
  });

  it("exports a rigged, animated model for Godot and finds it whole after loading it back", async () => {
    const exported = await live.run({
      tool: "skills/export_asset",
      file: FIGURE,
      name: "figure",
      arguments: { objects: ["SM_Body", "SM_Shirt", "Rig"], preset: "godot" },
    });
    const glb = live.made(exported, ".glb");
    const checked = await live.run({
      tool: "skills/check_export",
      arguments: { file: glb, require: ["uv", "materials", "skin", "animation"], tolerance: 0.02 },
    });
    assert.equal(checked.pass, true, JSON.stringify(checked.result));
    const back = await live.run({
      tool: "image-to-3d/roundtrip",
      arguments: { file: glb, "expect-height": 1.5, res: 256 },
    });
    assert.equal(back.pass, true, JSON.stringify(back.reports));
  });

  it("gives every version a number of its own and leaves the earlier files alone", async () => {
    const pack = () =>
      live.run({ tool: "skills/uv_pack", file: FIGURE, name: "packed", arguments: { objects: ["SM_Body"] } });
    const first = await pack();
    const bytes = await readFile(path.join(live.game, live.made(first, ".blend")));
    const second = await pack();
    assert.deepEqual([first.version, second.version], ["packed-v001", "packed-v002"]);
    assert.deepEqual(await readFile(path.join(live.game, live.made(first, ".blend"))), bytes);
  });

  it("never runs a script stored in the .blend, whichever tool opens it", async () => {
    const everything = { tool: "skills/env_report", arguments: { limit: 50 } };
    const listed = await live.run({ ...everything, file: "assets/script.blend" });
    assert.match(JSON.stringify(listed.result), /SM_Body/);
    assert.doesNotMatch(JSON.stringify(listed), /SCRIPT_RAN/);
    const opened = await live.run({ tool: "image-to-3d/validate", file: "assets/script.blend" });
    assert.match(JSON.stringify(opened.reports), /SM_Body/);
    assert.doesNotMatch(JSON.stringify(opened), /SCRIPT_RAN/);
  });

  it("does not call a check passed when the collection it reads is not there", async () => {
    const answer = await live.run({
      tool: "image-to-3d/validate",
      file: FIGURE,
      arguments: { collections: "NOT_HERE" },
    });
    assert.equal(answer.pass, false);
    assert.match(answer.notes.join(" "), /NOT_HERE/);
  });
});
