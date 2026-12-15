/**
 * Asset Optimizer's results in a real Godot: a made-up model and its lighter copies are imported side
 * by side, headless, and Godot itself is asked what it made of each: materials, bones, animations,
 * shapes, sizes. Machine-dependent, so skipped unless a Godot is named:
 * `STUDIO_GODOT_BIN=C:/Tools/Godot/godot.exe node --test tests/conformance/asset-optimizer-live.test.ts`.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { before, describe, it } from "node:test";
import { promisify } from "node:util";
import { GODOT_READS } from "../../src/plugins/asset-optimizer/extensions.ts";
import { MINUTE_MS } from "../../src/shared/duration.ts";
import { optimizerGame } from "../helpers/optimizer-game.ts";
import { glbOf, testModel } from "../helpers/optimizer-models.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
const SKIP = !GODOT && "STUDIO_GODOT_BIN only";
const LIVE_TIMEOUT_MS = 4 * MINUTE_MS;
const run = promisify(execFile);

/** What Godot makes of one model. */
interface Seen {
  nodes: string[];
  materials: string[];
  bones: string[];
  shapes: string[];
  surfaces: number;
  triangles: number;
  size: number[];
  animations: Record<string, { seconds: number; tracks: string[]; keys: number }>;
  /** The hand bone's place and the first shape's weight in the middle of their animations. */
  hand: number[];
  wide: number;
}

/** Asks Godot about each imported model, one JSON line each, and which extensions it reads. */
const PROBE = `extends SceneTree
func _init():
	print("EXT " + JSON.stringify(GLTFDocument.get_supported_gltf_extensions()))
	for file in DirAccess.get_files_at("res://art"):
		if file.ends_with(".glb"):
			print("SEEN " + JSON.stringify([file, look(load("res://art/" + file).instantiate())]))
	quit()

func look(root: Node) -> Dictionary:
	get_root().add_child(root)
	var seen := {"nodes": [], "materials": [], "bones": [], "shapes": [], "surfaces": 0, "triangles": 0, "size": [], "animations": {}, "hand": [], "wide": -1.0}
	var box := AABB()
	for node in root.find_children("*", "", true, false):
		seen.nodes.append(str(root.get_path_to(node)))
		if node is Skeleton3D:
			for bone in node.get_bone_count():
				seen.bones.append(node.get_bone_name(bone))
		if node is MeshInstance3D:
			box = box.merge(node.transform * node.get_aabb())
			for shape in node.mesh.get_blend_shape_count():
				seen.shapes.append(str(node.mesh.get_blend_shape_name(shape)))
			for surface in node.mesh.get_surface_count():
				seen.surfaces += 1
				seen.triangles += node.mesh.surface_get_array_index_len(surface) / 3
				var look: BaseMaterial3D = node.mesh.surface_get_material(surface)
				var what := "%s %s %.3f %.3f %s" % [look.resource_name, look.albedo_color.to_html(), look.roughness, look.metallic, look.albedo_texture != null]
				if not what in seen.materials:
					seen.materials.append(what)
	seen.size = [box.size.x, box.size.y, box.size.z]
	var player: AnimationPlayer = root.find_children("*", "AnimationPlayer", true, false)[0]
	for clip in player.get_animation_list():
		var animation := player.get_animation(clip)
		var tracks := []
		var keys := 0
		for track in animation.get_track_count():
			tracks.append(str(animation.track_get_path(track)))
			keys += animation.track_get_key_count(track)
		tracks.sort()
		seen.animations[clip] = {"seconds": animation.length, "tracks": tracks, "keys": keys}
	var skeleton: Skeleton3D = root.find_children("*", "Skeleton3D", true, false)[0]
	player.play("bend")
	player.seek(1.0, true)
	var hand := skeleton.get_bone_global_pose(skeleton.find_bone("Hand")).origin
	seen.hand = [hand.x, hand.y, hand.z]
	player.play("smile")
	player.seek(1.0, true)
	for node in root.find_children("*", "MeshInstance3D", true, false):
		if node.mesh.get_blend_shape_count() > 0:
			seen.wide = node.get_blend_shape_value(0)
	return seen
`;

const near = (a: readonly number[], b: readonly number[], by: number, what: string) => {
  for (const [n, value] of a.entries())
    assert.ok(Math.abs(value - (b[n] ?? Number.NaN)) <= by, `${what}: ${a} and ${b}`);
};

describe("optimized models in a real Godot", { skip: SKIP, timeout: LIVE_TIMEOUT_MS }, () => {
  let extensions: string[] = [];
  let said = "";
  const seen = new Map<string, Seen>();
  const of = (name: string) => seen.get(`${name}.glb`) ?? assert.fail(`Godot did not import ${name}: ${said}`);

  before(async () => {
    const game = await optimizerGame({ "art/source.glb": await glbOf(testModel({ around: 32 })) });
    for (const [name, args] of Object.entries({
      master: { profile: "master" },
      high: { profile: "pc-high" },
      half: { profile: "mobile-medium", ratio: 0.5 },
    })) {
      const { models } = await game.tool("optimize-models", { path: "res://art/source.glb", ...args });
      assert.equal(models[0].use, "look-then-use");
      await game.write(`art/${name}.glb`, await readFile(game.path(models[0].result)));
    }
    await game.write("probe.gd", PROBE);
    // Godot keeps its editor's settings and a project's saves in the person's profile: here it gets a home of its own.
    const home = await tmpDir("optimizer-godot-home");
    const env = { ...process.env, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local") };
    for (const folder of [env.APPDATA, env.LOCALAPPDATA]) await mkdir(folder, { recursive: true });
    const godot = async (...args: string[]) => {
      const { stdout, stderr } = await run(GODOT, ["--headless", "--path", game.directory, ...args], {
        env,
        timeout: MINUTE_MS,
      });
      return `${stdout}\n${stderr}`;
    };
    said = `${await godot("--import")}\n${await godot("-s", "probe.gd")}`;
    for (const line of said.split(/\r?\n/)) {
      if (line.startsWith("EXT ")) extensions = JSON.parse(line.slice(4));
      if (line.startsWith("SEEN ")) seen.set(...(JSON.parse(line.slice(5)) as [string, Seen]));
    }
  });

  it("imports the source and every copy without an error, and nothing from the results' folder", () => {
    assert.deepEqual([...seen.keys()].sort(), ["half.glb", "high.glb", "master.glb", "source.glb"]);
    assert.doesNotMatch(said, /ERROR|asset-optimizer/);
  });

  it("reads exactly the extensions the plugin counts on", () => {
    assert.deepEqual([...GODOT_READS].sort(), [...extensions].sort());
  });

  for (const name of ["master", "high", "half"])
    it(`finds everything of the source in ${name}`, () => {
      const [was, is] = [of("source"), of(name)];
      for (const part of ["nodes", "materials", "bones", "shapes"] as const)
        assert.deepEqual(is[part], was[part], part);
      near(is.size, was.size, 0.02, "size");
      assert.deepEqual(Object.keys(is.animations), Object.keys(was.animations));
      for (const [clip, { seconds, tracks }] of Object.entries(was.animations)) {
        assert.deepEqual(is.animations[clip]?.tracks, tracks, clip);
        near([is.animations[clip]?.seconds ?? 0], [seconds], 0.001, clip);
      }
      near(is.hand, was.hand, 0.002, "the hand in the middle of the bend");
      near([is.wide], [was.wide], 0.002, "the first shape in the middle of the smile");
    });

  it("draws fewer surfaces and triangles where the profile says so", (t) => {
    const told = [...seen].map(([name, { surfaces, triangles, animations }]) => ({
      name,
      surfaces,
      triangles,
      keys: Object.values(animations).reduce((sum, { keys }) => sum + keys, 0),
    }));
    t.diagnostic(JSON.stringify(told));
    assert.ok(of("high").surfaces < of("source").surfaces);
    assert.ok(of("half").triangles < of("source").triangles * 0.6);
  });

  it("samples animations anew at its own rate: fewer keys in the file are no fewer in the game", () => {
    const keys = ({ animations }: Seen) => Object.values(animations).reduce((sum, clip) => sum + clip.keys, 0);
    near([keys(of("high"))], [keys(of("source"))], keys(of("source")) * 0.1, "keys after import");
  });
});
