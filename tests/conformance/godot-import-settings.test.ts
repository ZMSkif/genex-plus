/**
 * The Godot plugin's `apply-import-settings`: chosen settings of named files' `.import` changed and
 * the files imported again by the plugin's own import job, with the sizes before and after and one
 * call that puts the old values back. Only settings on the list, only `.import` files, only the
 * lines named; a file that changed since the audit is refused, and so is one changed since when the
 * settings are put back.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { GodotJob, type GodotResult } from "../../src/plugins/godot/godot-run.ts";
import { UNDO_FOLDER } from "../../src/plugins/godot/import-settings.ts";
import type { PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import { ctex, ImageFormat, importText, put, putTexture, wav } from "../helpers/godot-assets.ts";
import { editorStandIn, godotBackendFixture } from "../helpers/godot-fake-engine.ts";

type Change = { stamp: string; set: Record<string, unknown> };
type Applied = {
  files: Array<{
    file: string;
    was: Record<string, unknown>;
    now: Record<string, unknown>;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    stamp: string;
  }>;
  undo?: string;
  left?: Array<{ file: string; why: string }>;
  notes: string[];
  summary: string;
};

const CRATE = "res://art/crate.png";
const IMPORTED = ".godot/imported/crate.png-0123456789abcdef0123456789abcdef.ctex";

/** What a Godot that imports does here: the crate's imported file, by its `compress/mode`. */
async function reimport(project: string): Promise<void> {
  const text = await readFile(path.join(project, "art/crate.png.import"), "utf8");
  const packed = text.includes("compress/mode=2");
  await put(project, { [IMPORTED]: ctex(1024, 1024, packed ? ImageFormat.Dxt5 : ImageFormat.Rgba8, packed) });
}

/** A project with a crate of 1024 pixels kept lossless, a fake Godot that imports it, and the tools. */
async function fixtureWith(
  imports: (project: string) => Promise<Partial<GodotResult>> = async (project) => {
    await reimport(project);
    return {};
  },
) {
  let project = "";
  const fixture = await godotBackendFixture({
    answers: {
      [GodotJob.Import]: async () => (project ? imports(project) : ""),
    },
  });
  const run = async (tool: string, args: Record<string, PluginScalar>) =>
    fixture.backend.tool?.(tool, args, fixture.context());
  await run(GodotTool.NewGame, { template: "3d", name: "Valley" });
  project = path.join(fixture.gameDir, "godot");
  await putTexture(project, "art/crate.png", { width: 1024, uid: "uid://crate" });
  fixture.jobs.length = 0;
  const stamp = async (file = CRATE) => {
    const audit = (await run(GodotTool.AuditAssets, { path: file })) as Record<
      "textures" | "models" | "sounds",
      { worst: Array<{ stamp: string }> }
    >;
    return [audit.textures, audit.models, audit.sounds].flatMap((list) => list.worst)[0]?.stamp ?? "";
  };
  const apply = async (changes: Record<string, Change>) =>
    (await run(GodotTool.ApplyImportSettings, { changes: changes as unknown as PluginScalar })) as Applied;
  const restore = async (undo: string) => (await run(GodotTool.ApplyImportSettings, { restore: undo })) as Applied;
  const importOf = (file: string) => readFile(path.join(project, `${file}.import`), "utf8");
  return { ...fixture, project, run, stamp, apply, restore, importOf };
}

const undos = (project: string) => readdir(path.join(project, ...UNDO_FOLDER)).catch(() => [] as string[]);

describe("apply-import-settings", () => {
  it("changes only the named lines, imports again and answers the sizes before and after", async () => {
    const game = await fixtureWith();
    const file = path.join(game.project, "art/crate.png.import");
    const windows = (await game.importOf("art/crate.png")).replaceAll("\n", "\r\n");
    await writeFile(file, windows);
    const picture = await readFile(path.join(game.project, "art/crate.png"));
    const answer = await game.apply({
      [CRATE]: { stamp: await game.stamp(), set: { "compress/mode": 2, "mipmaps/generate": true } },
    });
    const [crate] = answer.files;
    assert.deepEqual(crate?.was, { "compress/mode": 0, "mipmaps/generate": false });
    assert.deepEqual(crate?.now, { "compress/mode": 2, "mipmaps/generate": true });
    assert.equal(crate?.before.desktopMb, 4);
    assert.equal(crate?.after.desktopMb, 1.33);
    assert.equal(
      await game.importOf("art/crate.png"),
      windows.replace("compress/mode=0", "compress/mode=2").replace("mipmaps/generate=false", "mipmaps/generate=true"),
    );
    assert.deepEqual(await readFile(path.join(game.project, "art/crate.png")), picture, "the picture is never touched");
    assert.deepEqual(
      game.jobs.map((job) => job.call.job),
      [GodotJob.Import],
    );
  });

  it("puts the old values back in one call, and not over what changed since", async () => {
    const game = await fixtureWith();
    const original = await game.importOf("art/crate.png");
    const set = { "compress/mode": 2, "compress/lossy_quality": 1 };
    const applied = await game.apply({ [CRATE]: { stamp: await game.stamp(), set } });
    assert.match(await game.importOf("art/crate.png"), /^compress\/lossy_quality=1\.0$/m);
    const back = await game.restore(String(applied.undo));
    assert.equal(await game.importOf("art/crate.png"), original);
    assert.equal(back.files[0]?.after.desktopMb, 4);
    await assert.rejects(game.restore(String(applied.undo)), /undo/);

    const again = await game.apply({ [CRATE]: { stamp: await game.stamp(), set } });
    const file = path.join(game.project, "art/crate.png.import");
    const theirs = (await readFile(file, "utf8")).replace("compress/mode=2", "compress/mode=1");
    await writeFile(file, theirs);
    const left = await game.restore(String(again.undo));
    assert.deepEqual(left.files, []);
    assert.match(left.left?.[0]?.why ?? "", /compress\/mode/);
    assert.equal(await readFile(file, "utf8"), theirs);
  });

  it("refuses a file that changed since the audit, its picture or its settings, before anything is written", async () => {
    const game = await fixtureWith();
    const set = { "compress/mode": 2 };
    const stamp = await game.stamp();
    await writeFile(path.join(game.project, "art/crate.png"), "another picture");
    await assert.rejects(game.apply({ [CRATE]: { stamp, set } }), /changed since/);
    const fresh = await game.stamp();
    const file = path.join(game.project, "art/crate.png.import");
    await writeFile(file, (await readFile(file, "utf8")).replace("mipmaps/limit=-1", "mipmaps/limit=3"));
    const before = await game.importOf("art/crate.png");
    await assert.rejects(game.apply({ [CRATE]: { stamp: fresh, set } }), /audit-assets/);
    assert.equal(await game.importOf("art/crate.png"), before);
    assert.equal(game.jobs.length, 0);
  });

  it("puts the settings back itself when Godot can't import with them", async () => {
    const failed = async (project: string) => {
      const file = path.join(project, "art/crate.png.import");
      const text = await readFile(file, "utf8");
      if (text.includes("compress/mode=2")) await writeFile(file, text.replace("[deps]", "valid=false\n\n[deps]"));
      return {};
    };
    const slow = async () => ({ timedOut: true });
    for (const [imports, says] of [
      [failed, /couldn't import res:\/\/art\/crate\.png/],
      [slow, /in time/],
    ] as const) {
      const game = await fixtureWith(imports);
      const original = await game.importOf("art/crate.png");
      const stamp = await game.stamp();
      await assert.rejects(game.apply({ [CRATE]: { stamp, set: { "compress/mode": 2 } } }), says);
      assert.equal((await game.importOf("art/crate.png")).replace("valid=false\n\n", ""), original);
      assert.deepEqual(await undos(game.project), []);
    }
  });

  it("changes a sound's settings too, and says when nothing would change", async () => {
    const game = await fixtureWith();
    await put(game.project, {
      "step.wav": wav(0.2, 2, true),
      "step.wav.import": importText({
        importer: "wav",
        source: "res://step.wav",
        params: ["force/mono=false", "compress/mode=2"],
      }),
    });
    const stamp = await game.stamp("res://step.wav");
    await game.apply({ "step.wav": { stamp, set: { "force/mono": true } } });
    assert.match(await game.importOf("step.wav"), /^force\/mono=true$/m);
    const now = await game.stamp("res://step.wav");
    await assert.rejects(game.apply({ "step.wav": { stamp: now, set: { "force/mono": true } } }), /already/);
  });

  const hostile: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a setting that isn't on the list", { "roughness/src_normal": "res://x.png" }, /can't be changed/],
    ["the importer itself", { importer: "keep" }, /can't be changed/],
    ["a script run on import", { "import_script/path": "res://evil.gd" }, /can't be changed/],
    ["an object's own words", { __proto__x: 1, constructor: 1 }, /can't be changed/],
    ["another importer's setting", { "force/mono": true }, /can't be changed/],
    ["a number past its range", { "compress/mode": 5 }, /from 0 to 4/],
    ["a fraction for a whole number", { "process/size_limit": 10.5 }, /whole number/],
    ["a text with a line of its own", { "compress/mode": "2\nimporter=keep" }, /from 0 to 4/],
    ["a number for a switch", { "mipmaps/generate": 1 }, /true or false/],
    ["nothing to set", {}, /set/],
  ];
  for (const [what, set, says] of hostile)
    it(`refuses ${what}, writing nothing`, async () => {
      const game = await fixtureWith();
      const before = await game.importOf("art/crate.png");
      const stamp = await game.stamp();
      await assert.rejects(game.apply({ [CRATE]: { stamp, set } }), says);
      assert.equal(await game.importOf("art/crate.png"), before);
      assert.equal(game.jobs.length, 0);
      assert.deepEqual(await undos(game.project), []);
    });

  const badFiles: Array<[string, string]> = [
    ["a path that climbs", "res://../outside/secret.png"],
    ["an absolute path", "C:/Windows/win.ini"],
    ["Godot's cache", "res://.godot/imported/x.ctex"],
    ["the .import itself", "res://art/crate.png.import"],
    ["a script", "res://player.gd"],
    ["a file that isn't there", "res://none.png"],
    ["a file through a linked folder", "res://linked/secret.png"],
  ];
  for (const [what, file] of badFiles)
    it(`refuses ${what}, writing nothing there`, async () => {
      const game = await fixtureWith();
      const outside = path.join(game.root, "outside");
      await mkdir(outside, { recursive: true });
      await putTexture(outside, "secret.png", { width: 64 });
      const before = await readFile(path.join(outside, "secret.png.import"), "utf8");
      await symlink(outside, path.join(game.project, "linked"), "junction");
      await assert.rejects(game.apply({ [file]: { stamp: "0".repeat(16), set: { "compress/mode": 2 } } }));
      assert.equal(await readFile(path.join(outside, "secret.png.import"), "utf8"), before);
      assert.equal(game.jobs.length, 0);
    });

  it("refuses a whole call when one of its files is refused", async () => {
    const game = await fixtureWith();
    const before = await game.importOf("art/crate.png");
    const good = { stamp: await game.stamp(), set: { "compress/mode": 2 } };
    await assert.rejects(game.apply({ [CRATE]: good, "res://none.png": good }), /none\.png/);
    assert.equal(await game.importOf("art/crate.png"), before);
  });

  it("refuses calls of the wrong shape", async () => {
    const game = await fixtureWith();
    const call = (args: Record<string, PluginScalar>) => game.run(GodotTool.ApplyImportSettings, args);
    const shapes: Array<[Record<string, unknown>, RegExp]> = [
      [{}, /changes/],
      [{ changes: {} }, /changes/],
      [{ changes: "[]" }, /changes/],
      [{ changes: { [CRATE]: 5 } }, /stamp/],
      [{ changes: { [CRATE]: { set: { "compress/mode": 2 } } } }, /stamp/],
      [{ changes: { [CRATE]: {} }, restore: "a" }, /one of/],
      [{ restore: "../../evil" }, /undo/],
      [{ restore: "20260101-000000-000" }, /undo/],
    ];
    for (const [args, says] of shapes)
      await assert.rejects(call(args as Record<string, PluginScalar>), says, JSON.stringify(args));
    assert.equal(game.jobs.length, 0);
  });

  it("checks a kept undo as any other input: a planted one changes nothing it shouldn't", async () => {
    const game = await fixtureWith();
    const before = await game.importOf("art/crate.png");
    const undo = "20260101-000000-000";
    const plant = (files: unknown) =>
      put(game.project, { [`${UNDO_FOLDER.join("/")}/${undo}.json`]: JSON.stringify({ version: 1, files }) });
    for (const files of [
      "all",
      [{ file: "../../outside/secret.png", was: { "compress/mode": 1 }, now: { "compress/mode": 0 } }],
      [{ file: "art/crate.png", was: { importer: "keep" }, now: {} }],
      [{ file: "art/crate.png", was: { "compress/mode": "1\nevil=1" }, now: { "compress/mode": 0 } }],
    ]) {
      await plant(files);
      await assert.rejects(game.restore(undo), /undo/);
      assert.equal(await game.importOf("art/crate.png"), before);
    }
  });

  it("never asks an open editor to reload, which would drop unsaved scenes, and says it is open", async () => {
    const game = await fixtureWith();
    const set = { "compress/mode": 2 };
    const closed = await game.apply({ [CRATE]: { stamp: await game.stamp(), set } });
    assert.doesNotMatch(closed.notes.join(" "), /editor/);
    const editor = await editorStandIn(game.editor, game.project, () => ({ ok: true }));
    const open = await game.restore(String(closed.undo));
    assert.match(open.notes.join(" "), /editor/);
    assert.deepEqual(editor.asked, []);
  });

  it("says when Godot made no new file", async () => {
    const game = await fixtureWith(async () => ({}));
    const { notes } = await game.apply({ [CRATE]: { stamp: await game.stamp(), set: { "compress/mode": 2 } } });
    assert.match(notes.join(" "), /no new file for res:\/\/art\/crate\.png/);
  });
});
