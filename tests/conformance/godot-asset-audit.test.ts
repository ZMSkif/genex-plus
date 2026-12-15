/**
 * The Godot plugin's `audit-assets`: a project's imported textures, models and sounds read without
 * changing a byte, the costly ones named with the settings that help, and the files nothing seems to
 * use. Video memory is counted from the files Godot imported; what can't be told says so.
 */
import assert from "node:assert/strict";
import { appendFile, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import zlib from "node:zlib";
import { Finding } from "../../src/plugins/godot/asset-audit.ts";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import type { PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import { ctex, glb, ImageFormat, importText, put, putTexture, textureParams, wav } from "../helpers/godot-assets.ts";
import { godotBackendFixture } from "../helpers/godot-fake-engine.ts";

type Entry = {
  file: string;
  size?: string;
  use?: string;
  desktopMb?: number | string;
  mobileMb?: number | string;
  findings: string[];
  suggest?: { set: Record<string, unknown>; desktopMbAtMost?: number };
  stamp: string;
  [key: string]: unknown;
};
type Audit = {
  textureFormats: { desktop: string; mobile: string };
  totals: Record<string, Record<string, unknown>>;
  textures: { worst: Entry[]; more: number };
  savings: { desktopMb: number; worst: Entry[]; more: number };
  models: { worst: Entry[]; more: number };
  sounds: { worst: Entry[]; more: number };
  folders: Array<{ folder: string; videoMb: number }>;
  findings: Record<string, { count: number; meaning: string }>;
  noReference: { files: string[]; count: number; maybeByName: number; because: unknown; note: string };
  notes: string[];
};

/** A game with a Godot project to fill, and its audit. */
async function audited(fill: (project: string, root: string) => Promise<void>) {
  const fixture = await godotBackendFixture();
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "3d", name: "Valley" }, fixture.context());
  fixture.jobs.length = 0;
  const project = path.join(fixture.gameDir, "godot");
  await fill(project, fixture.root);
  const audit = async (args: Record<string, PluginScalar> = {}) =>
    (await fixture.backend.tool?.(GodotTool.AuditAssets, args, fixture.context())) as Audit;
  return { ...fixture, project, audit };
}

/** Every file below a folder with its bytes and time, to show nothing changed. */
async function everything(folder: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(folder, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    found[file] = `${(await stat(file)).mtimeMs} ${(await readFile(file)).toString("base64")}`;
  }
  return found;
}

const entry = (list: { worst: Entry[] }, file: string): Entry => {
  const found = list.worst.find((one) => one.file === file);
  assert.ok(found, `${file} among ${list.worst.map((one) => one.file)}`);
  return found;
};
/** A text scene whose StandardMaterial3D uses one texture. */
const litScene = (texture: string) =>
  [
    "[gd_scene format=3]",
    `[ext_resource type="Texture2D" path="${texture}" id="1_a"]`,
    '[sub_resource type="StandardMaterial3D" id="m"]',
    'albedo_texture = ExtResource("1_a")',
    '[node name="Crate" type="MeshInstance3D"]',
  ].join("\n");

describe("audit-assets", () => {
  it("counts a texture's video memory from the file Godot imported, mipmaps and all", async () => {
    const { audit, jobs } = await audited(async (project) => {
      await putTexture(project, "art/raw.png", { width: 1024 });
      await putTexture(project, "art/packed.png", { width: 1024, format: ImageFormat.Dxt5, mipmaps: true });
      await putTexture(project, "art/opaque.png", { width: 256, format: ImageFormat.Rgb8 });
    });
    const answer = await audit();
    assert.equal(entry(answer.textures, "res://art/raw.png").desktopMb, 4);
    assert.equal(entry(answer.textures, "res://art/packed.png").desktopMb, 1.33);
    assert.equal(entry(answer.textures, "res://art/opaque.png").desktopMb, 0.25, "a card keeps RGB as RGBA");
    assert.equal(answer.totals.textures?.desktopMb, 5.58);
    assert.deepEqual(answer.folders[0], { folder: "res://art", files: 3, videoMb: 5.58, importedMb: 0 });
    assert.equal(jobs.length, 0, "reading needs no Godot");
  });

  it("names a 3D texture kept lossless or without mipmaps, with the settings that help", async () => {
    const { audit } = await audited(async (project) => {
      await putTexture(project, "art/crate.png", { width: 2048, uid: "uid://crate" });
      await putTexture(project, "ui/logo.png", { width: 512 });
      await put(project, { "crate.tscn": litScene("res://art/crate.png"), "ui.gd": 'preload("res://ui/logo.png")' });
    });
    const answer = await audit();
    const crate = entry(answer.textures, "res://art/crate.png");
    assert.equal(crate.use, "3d");
    assert.deepEqual(crate.findings, [Finding.Uncompressed3d, Finding.NoMipmaps3d, Finding.Large]);
    assert.deepEqual(crate.suggest?.set, { "compress/mode": 2, "mipmaps/generate": true, "process/size_limit": 1024 });
    assert.deepEqual(
      entry(answer.textures, "res://ui/logo.png").findings,
      [],
      "a flat picture is right to stay lossless",
    );
    assert.equal(answer.findings[Finding.Uncompressed3d]?.count, 1);
    assert.equal(crate.suggest?.desktopMbAtMost, 1.33);
    assert.deepEqual([answer.savings.desktopMb, answer.savings.worst.map((one) => one.file)], [14.67, [crate.file]]);
    assert.match(answer.findings[Finding.Uncompressed3d]?.meaning ?? "", /VRAM/);
  });

  it("finds 3D use by uid, a spatial shader, a sprite in space, and a picture taken out of a model", async () => {
    const { audit } = await audited(async (project) => {
      for (const name of ["by_uid", "shader", "sprite", "flat"])
        await putTexture(project, `art/${name}.png`, { width: 256, uid: `uid://${name}` });
      await putTexture(project, "art/rock_bark.png", {
        width: 256,
        remap: ["generator_parameters={", '"md5": "x"', "}"],
      });
      await put(project, {
        "a.tscn": litScene("res://moved/away.png").replace("path=", 'uid="uid://by_uid" path='),
        "rim.gdshader": "shader_type spatial;",
        "wave.gdshader": "shader_type canvas_item;",
        "b.tscn": [
          '[ext_resource type="Shader" path="res://rim.gdshader" id="s"]',
          '[ext_resource type="Texture2D" path="res://art/shader.png" id="t"]',
          '[ext_resource type="Texture2D" path="res://art/sprite.png" id="u"]',
          '[sub_resource type="ShaderMaterial" id="m"]',
          'shader = ExtResource("s")',
          'shader_parameter/skin = ExtResource("t")',
          '[node name="Mark" type="Sprite3D"]',
          'texture = ExtResource("u")',
        ].join("\n"),
        "c.tscn": [
          '[ext_resource type="Shader" path="res://wave.gdshader" id="s"]',
          '[ext_resource type="Texture2D" path="res://art/flat.png" id="t"]',
          '[sub_resource type="ShaderMaterial" id="m"]',
          'shader = ExtResource("s")',
          'shader_parameter/skin = ExtResource("t")',
        ].join("\n"),
      });
    });
    const { textures } = await audit();
    for (const name of ["by_uid", "shader", "sprite", "rock_bark"])
      assert.equal(entry(textures, `res://art/${name}.png`).use, "3d", name);
    assert.notEqual(entry(textures, "res://art/flat.png").use, "3d");
  });

  it("says which compressed formats the project makes, and unknown where a phone gets none", async () => {
    const desktop = ".godot/imported/wall.png-0123456789abcdef0123456789abcdef.s3tc.ctex";
    const phone = desktop.replace("s3tc", "etc2");
    const wall = (paths: Record<string, string>) => ({
      "wall.png": "picture",
      "wall.png.import": importText({
        importer: "texture",
        source: "res://wall.png",
        paths,
        params: textureParams({ "compress/mode": "2" }),
      }),
      [desktop]: ctex(512, 512, ImageFormat.Dxt5),
      [phone]: ctex(512, 512, ImageFormat.Etc2Rgba8),
    });
    const setting = "textures/vram_compression/import_etc2_astc=true";
    const off = await (
      await audited(async (project) => {
        await put(project, wall({ ".s3tc": `res://${desktop}` }));
        const file = path.join(project, "project.godot");
        await writeFile(file, (await readFile(file, "utf8")).replace(setting, ""));
      })
    ).audit();
    assert.match(off.textureFormats.desktop, /S3TC/);
    assert.match(off.textureFormats.mobile, /import_etc2_astc/);
    assert.match(String(entry(off.textures, "res://wall.png").mobileMb), /^unknown: /);
    const on = await (
      await audited(async (project) => {
        await put(project, wall({ ".s3tc": `res://${desktop}`, ".etc2": `res://${phone}` }));
        await appendFile(path.join(project, "project.godot"), `\n[rendering]\n\n${setting}\n`);
      })
    ).audit();
    assert.equal(entry(on.textures, "res://wall.png").mobileMb, 0.25);
    assert.match(on.textureFormats.mobile, /ETC2/);
  });

  it("counts a model's points, triangles and surfaces, its missing LODs, and the glTF Godot can't read", async () => {
    const model = (file: string, lods: boolean, body: Buffer) => ({
      [file]: body,
      [`${file}.import`]: importText({
        importer: "scene",
        source: `res://${file}`,
        params: [`meshes/generate_lods=${lods}`, "_subresources={", '"x": "meshes/generate_lods=true"', "}"],
      }),
    });
    const { audit } = await audited((project) =>
      put(project, {
        ...model("statue.glb", false, glb({ vertices: 60_000, triangles: 90_000, surfaces: 2 })),
        ...model("stone.glb", true, glb({ vertices: 100, triangles: 50 })),
        ...model("packed.glb", true, glb({ vertices: 10, triangles: 5, required: ["KHR_draco_mesh_compression"] })),
        ...model("broken.glb", true, Buffer.from("not a model")),
      }),
    );
    const answer = await audit();
    const statue = entry(answer.models, "res://statue.glb");
    assert.deepEqual([statue.vertices, statue.triangles, statue.surfaces], [120_000, 180_000, 2]);
    assert.deepEqual(statue.findings, [Finding.HeavyModel, Finding.NoLods]);
    assert.deepEqual(statue.suggest?.set, { "meshes/generate_lods": true });
    assert.deepEqual(entry(answer.models, "res://packed.glb").findings, [Finding.UnreadableGltf]);
    assert.match(answer.findings[Finding.UnreadableGltf]?.meaning ?? "", /Draco/);
    assert.match(String(entry(answer.models, "res://broken.glb").vertices), /^unknown: /);
    assert.deepEqual(entry(answer.models, "res://stone.glb").findings, []);
  });

  it("names WAV sounds that are long, or stereo with one sound in both channels", async () => {
    const sound = (file: string, body: Buffer, mode = "0") => ({
      [file]: body,
      [`${file}.import`]: importText({
        importer: "wav",
        source: `res://${file}`,
        params: ["force/mono=false", `compress/mode=${mode}`],
      }),
    });
    const { audit } = await audited((project) =>
      put(project, {
        ...sound("music.wav", wav(20, 2)),
        ...sound("step.wav", wav(0.5, 2, true), "2"),
        ...sound("bell.wav", wav(0.5, 2), "2"),
        ...sound("odd.wav", Buffer.from("RIFFxxxx")),
      }),
    );
    const answer = await audit();
    assert.deepEqual(entry(answer.sounds, "res://music.wav").findings, [Finding.LongWav, Finding.UncompressedWav]);
    assert.equal(entry(answer.sounds, "res://music.wav").seconds, 20);
    assert.deepEqual(entry(answer.sounds, "res://step.wav").findings, [Finding.SameChannels]);
    assert.deepEqual(entry(answer.sounds, "res://step.wav").suggest?.set, { "force/mono": true });
    assert.deepEqual(entry(answer.sounds, "res://bell.wav").findings, []);
    assert.match(String(entry(answer.sounds, "res://odd.wav").seconds), /^unknown: /);
  });

  it("lists files no reference was found to, apart from those a script may load by name", async () => {
    /** A binary resource as Godot saves a compressed one. */
    const text = Buffer.from(`RSRC\0\0res://art/in_binary.png\0`);
    const block = zlib.zstdCompressSync(text);
    const head = Buffer.alloc(20);
    head.write("RSCC", 0, "latin1");
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(4096, 8);
    head.writeUInt32LE(text.length, 12);
    head.writeUInt32LE(block.length, 16);
    const { audit } = await audited(async (project) => {
      const names = ["in_scene", "in_script", "in_binary", "by_uid", "spaced name", "skin_01", "foe", "lost"];
      for (const name of names)
        await putTexture(project, `art/${name}.png`, { width: 64, uid: `uid://${name.replace(" ", "")}` });
      await put(project, {
        "a.tscn": '[ext_resource type="Texture2D" path="res://art/in_scene.png" id="1"]',
        "b.gd": [
          'const A = preload("res://art/in_script.png")',
          'var b = load("uid://by_uid")',
          'var c = load("res://art/spaced name.png")',
          'var d = load("res://art/skin_%02d.png" % n)',
          "# res://art/ is where the pictures are",
          'var e = load(folder + "/" + "foe" + ".png")',
        ].join("\n"),
        "c.res": Buffer.concat([head, block]),
      });
    });
    const { noReference } = await audit();
    assert.deepEqual(noReference.files, ["res://art/lost.png"]);
    assert.equal(noReference.maybeByName, 2);
    assert.deepEqual(noReference.because, [
      { mentioned: "the file's own name", in: "a script or data file", files: 1 },
      { mentioned: "res://art/skin_", in: "res://b.gd", files: 1 },
    ]);
    assert.match(noReference.note, /no reference found/i);
    assert.match(noReference.note, /load\(\)/);
  });

  it("looks at one folder or file when the call names it, and keeps its lists short", async () => {
    const { audit } = await audited(async (project) => {
      for (let index = 0; index < 5; index++) await putTexture(project, `a/t${index}.png`, { width: 64 * (index + 1) });
      await putTexture(project, "b/one.png", { width: 64 });
    });
    const answer = await audit({ path: "res://a", top: 2 });
    assert.deepEqual(
      answer.textures.worst.map((one) => one.file),
      ["res://a/t4.png", "res://a/t3.png"],
    );
    assert.equal(answer.textures.more, 3);
    assert.equal((await audit({ path: "b/one.png" })).textures.worst.length, 1);
  });

  it("says what isn't imported yet instead of guessing its size", async () => {
    const { audit } = await audited(async (project) => {
      await put(project, {
        "new.png": "picture",
        "new.png.import": importText({
          importer: "texture",
          source: "res://new.png",
          paths: { "": "res://.godot/imported/new.ctex" },
          params: textureParams(),
        }),
      });
    });
    const answer = await audit();
    assert.match(String(entry(answer.textures, "res://new.png").desktopMb), /^unknown: .*godot__check/);
    assert.equal(answer.totals.textures?.notImported, 1);
  });

  it("changes nothing in the project", async () => {
    const { audit, project } = await audited(async (folder) => {
      await putTexture(folder, "art/crate.png", { width: 2048 });
      await put(folder, { "step.wav": wav(0.1, 1), "crate.tscn": litScene("res://art/crate.png") });
    });
    const before = await everything(project);
    await audit();
    assert.deepEqual(await everything(project), before);
  });

  const hostile: Array<[string, string]> = [
    ["a path that climbs", "../../"],
    ["an absolute path", "C:/Windows"],
    ["a POSIX root", "/etc"],
    ["Godot's own cache", "res://.godot"],
    ["a folder that isn't there", "res://none"],
    ["a stream of a file", "res://a.png:hidden"],
  ];
  for (const [what, where] of hostile)
    it(`refuses ${what}`, async () => {
      const { audit } = await audited(async () => {});
      await assert.rejects(audit({ path: where }), /path/);
    });

  it("reads nothing through a linked folder, a lying .import or a folder Godot ignores", async () => {
    const { audit, root } = await audited(async (project, top) => {
      const outside = path.join(top, "outside");
      await mkdir(outside, { recursive: true });
      await putTexture(outside, "secret.png", { width: 4096 });
      await symlink(outside, path.join(project, "linked"), "junction");
      await putTexture(project, "kept/notes.png", { width: 4096 });
      await put(project, {
        "kept/.gdignore": "",
        "lies.png": "picture",
        "lies.png.import": importText({
          importer: "texture",
          source: "res://lies.png",
          paths: { "": "res://.godot/imported/../../../../outside/.godot/imported/secret.png.ctex" },
          params: textureParams(),
        }),
      });
    });
    const answer = await audit();
    assert.deepEqual(
      answer.textures.worst.map((one) => one.file).filter((file) => file !== "res://icon.svg"),
      ["res://lies.png"],
    );
    assert.match(String(entry(answer.textures, "res://lies.png").desktopMb), /^unknown: /);
    assert.ok(!JSON.stringify(answer).includes(root), "no path of this computer");
  });
});
