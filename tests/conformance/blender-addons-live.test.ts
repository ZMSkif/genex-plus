// run-script with Blender add-ons, for real: the built plugin runs a game's script in the process sandbox with
// the Blender installed on this computer, and the add-ons come as copies, from the person's own Blender folder
// (only read) or from an archive in the plugin's storage. Opt-in, Windows with Blender 5.3 and the add-ons named
// below installed from the official site: STUDIO_BLENDER_TESTS=1 and STUDIO_BLENDER_ADDONS=1. It starts 6
// windowless Blenders, one after another. After it passes, an add-on it names may read `background` in the
// plugin's addons.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { blenderUserFolder, installedVersion, officialAddons } from "../../src/plugins/blender-production/addons.ts";
import { type LiveProduction, liveProduction, type ToolAnswer } from "../helpers/blender-production.ts";
import { zipFolder } from "../helpers/stored-zip.ts";

const isLive =
  process.platform === "win32" && process.env.STUDIO_BLENDER_TESTS === "1" && process.env.STUDIO_BLENDER_ADDONS === "1";
const PERSONS = officialAddons(blenderUserFolder("5.3.0", homedir(), "win32") ?? "");
const FIGURE = "assets/figure.blend";
const SCRIPT = "assets/src/step.py";

const UNWRAP = `
body = bpy.data.objects["SM_Body"]
while body.data.uv_layers:
    body.data.uv_layers.remove(body.data.uv_layers[0])
bpy.ops.object.select_all(action="DESELECT")
body.select_set(True)
bpy.context.view_layer.objects.active = body
done = bpy.ops.uv_fixer.auto_seams_unwrap()
points = [tuple(item.uv) for layer in body.data.uv_layers for item in layer.data]
result = {"done": sorted(done), "layers": len(body.data.uv_layers), "distinct": len({(round(u, 4), round(v, 4)) for u, v in points})}
`;
const LODS = `
body = bpy.data.objects["SM_Body_high"]
bpy.ops.object.select_all(action="DESELECT")
body.hide_set(False)
body.select_set(True)
bpy.ops.lodgen.add_selected()
bpy.context.scene.lodgen_props.iterations = 3
done = bpy.ops.lodgen.generate_lods()
result = {"done": sorted(done), "faces": [len(bpy.data.objects[f"SM_Body_high_LOD{n}"].data.polygons) for n in range(3)]}
`;
const PHYSICS = `
import os
body = bpy.data.objects["COL_Body"]
body.hide_set(False)
body.omi_physics_props.is_collision = True
bpy.ops.object.select_all(action="DESELECT")
body.select_set(True)
bpy.ops.export_scene.gltf(filepath=os.path.join(OUTPUT, "body.glb"), export_format="GLB", use_selection=True)
result = {"exported": True}
`;
const WHEEL = `
import PIL
result = {"pillow": PIL.__version__, "extensions": bpy.utils.user_resource("EXTENSIONS"), "config": bpy.utils.user_resource("CONFIG")}
`;

/** Every name under the folder with its size and time: what a run may not change. */
async function listing(folder: string) {
  const names = (await readdir(folder, { recursive: true })).sort();
  return Promise.all(
    names.map(async (name) => {
      const { size, mtimeMs } = await stat(path.join(folder, name));
      return [name, size, mtimeMs];
    }),
  );
}

/** What the script put in `result`. */
const said = (answer: ToolAnswer) => (answer.result?.answer ?? {}) as Record<string, unknown>;

describe("a script with add-ons in a Blender job", {
  skip: !isLive && "Windows with STUDIO_BLENDER_TESTS=1 and STUDIO_BLENDER_ADDONS=1 only",
}, () => {
  let live: LiveProduction;

  /** Write the script into the game and run it on the figure with the add-ons. */
  async function run(script: string, addons: string[]) {
    await mkdir(path.dirname(path.join(live.game, SCRIPT)), { recursive: true });
    await writeFile(path.join(live.game, SCRIPT), script);
    return live.runScript({ script: SCRIPT, file: FIGURE, addons: addons.join(", ") });
  }

  before(async () => {
    live = await liveProduction();
  });

  after(async () => {
    const keep = process.env.STUDIO_BLENDER_KEEP;
    if (keep && live) await cp(live.game, keep, { recursive: true, force: true });
    await live?.dispose();
  });

  it("unwraps a mesh with Zeeks Auto UV Unwrap, and draws the scene afterwards", async () => {
    const answer = await run(UNWRAP, ["zeeks_auto_uv_unwrap"]);
    assert.equal(said(answer).layers, 1);
    assert.ok(Number(said(answer).distinct) > 8, JSON.stringify(answer.result));
    assert.ok(live.made(answer, "-review.png"), JSON.stringify(answer.notes));
    assert.ok(live.made(answer, ".blend"));
  });

  it("makes lighter copies with LODGen, which the same script can't do without it", async () => {
    const answer = await run(LODS, ["lod_gen"]);
    const [first = 0, second = 0, third = 0] = said(answer).faces as number[];
    assert.ok(first > second && second > third && third > 0, JSON.stringify(answer.result));
    await assert.rejects(run(LODS, []), { code: "tool-failed" });
  });

  it("exports a collision body for Godot with OMI Physics Body", async () => {
    const answer = await run(PHYSICS, ["omi_physics_body_gltf_extension"]);
    const glb = await readFile(path.join(live.game, live.made(answer, "/body.glb")));
    const json = glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8");
    assert.match(json, /"OMI_physics_body"/);
    assert.match(json, /"OMI_physics_shape"/);
  });

  it("unpacks Genex's own copy, gives the add-on its packages, and leaves the person's Blender alone", async () => {
    const id = "sprite_sheet_maker";
    const zip = await zipFolder(path.join(PERSONS, id));
    const copy = {
      version: await installedVersion(PERSONS, id),
      sha256: createHash("sha256").update(zip).digest("hex"),
      bytes: zip.length,
      at: new Date().toISOString(),
    };
    await mkdir(path.join(live.storage, "addons"), { recursive: true });
    await writeFile(path.join(live.storage, "addons", `${id}.zip`), zip);
    await writeFile(path.join(live.storage, "addons/copies.json"), JSON.stringify({ [id]: copy }));
    const person = [path.join(PERSONS, id), path.join(PERSONS, "../.local"), path.join(PERSONS, "../.cache")];
    const before = await Promise.all(person.map(listing));
    const answer = await run(WHEEL, [id]);
    assert.match(String(said(answer).pillow), /^\d+\./);
    for (const kind of ["extensions", "config"])
      assert.ok(!String(said(answer)[kind]).includes("Blender Foundation"), String(said(answer)[kind]));
    assert.deepEqual(await Promise.all(person.map(listing)), before);
  });
});
