// The person's add-ons at work in a job, for real: copies of the named ones run in the process sandbox with
// the Blender installed on this computer, in a Blender user folder made for the job. Opt-in, Windows with
// Blender 5.3: STUDIO_BLENDER_TESTS=1, and STUDIO_BLENDER_ADDONS naming the folder the add-ons are in
// (…/Blender/5.3/extensions/blender_org), which is only read. It starts 6 windowless Blenders, one after
// another. After it passes, an add-on it names may read `background` in the plugin's addons.ts.
import assert from "node:assert/strict";
import { copyFile, cp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import { packAddons } from "../../src/plugins/blender-production/addons.ts";
import type { PluginManifest, PluginNativeJob, PluginNativeResult } from "../../src/shared/plugins.ts";
import { validateManifest } from "../../src/substrate/plugins/manifest.ts";
import { PluginNativeServices } from "../../src/substrate/plugins/native.ts";
import { ProcessSandbox } from "../../src/substrate/spawn.ts";
import { tmpDir } from "../helpers/tmp.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const ID = "blender-production";
const ADDONS = process.env.STUDIO_BLENDER_ADDONS ?? "";
const isLive = process.platform === "win32" && process.env.STUDIO_BLENDER_TESTS === "1" && ADDONS !== "";
const FIGURE = "assets/figure.blend";
const SCRIPT = "assets/src/step.py";
const PACK = "assets/addons.pack";
const CHUNKS = 8;
const CHUNK_CHARS = 1024;

/** What the script tool answers through the wrapper. */
interface Answer {
  result: { ok: boolean; error?: string; answer?: Record<string, unknown> } | null;
  files: Array<{ slot: string; name: string }>;
}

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

/** The plugin's manifest with one more job, which makes the neutral figure. */
function withNeutralJob(manifest: PluginManifest): PluginManifest {
  const first = manifest.nativeJobs?.[0] ?? assert.fail("the plugin declares no job");
  const at = first.args.findIndex((arg) => typeof arg === "object" && arg.name === "wrapper.py");
  const args: PluginNativeJob["args"] = [
    ...first.args.slice(0, at),
    { source: "package", name: "neutral.py" },
    "--",
    { source: "output", name: "figure.blend" },
  ];
  const job = { ...first, id: "neutral", args, values: {}, outputs: ["figure.blend", "script.blend"] };
  return { ...manifest, nativeJobs: [...(manifest.nativeJobs ?? []), job] };
}

describe("the person's add-ons in a Blender job", {
  skip: !isLive && "Windows with STUDIO_BLENDER_TESTS=1 and STUDIO_BLENDER_ADDONS only",
}, () => {
  let root = "";
  let game = "";
  let sandbox: ProcessSandbox;
  let native: (
    job: string,
    inputs: Record<string, string>,
    values: Record<string, string>,
  ) => Promise<PluginNativeResult>;

  /** Run the script on the figure with the add-ons, as the plugin's own jobs run a tool. */
  async function run(script: string, addons: string[]) {
    await writeFile(path.join(game, SCRIPT), script);
    const pack = path.join(root, "packs", `${addons.join("-") || "none"}.pack`);
    await packAddons(new Map(addons.map((id) => [id, { folder: ADDONS }])), pack);
    await copyFile(pack, path.join(game, PACK));
    const request = {
      tool: "genex/run-script",
      script: "tools/run_script.py",
      argv: [
        { flag: "--script=", in: SCRIPT },
        `--label=${SCRIPT}`,
        { flag: "--out=", out: "made/" },
        ...(addons.length ? [{ flag: "--pack=", in: PACK }, "--addons", ...addons] : []),
        { flag: "--save=", out: "step.blend" },
      ],
      open: FIGURE,
      sort: false,
      inputs: [FIGURE, SCRIPT, PACK],
      collections: [],
      echo: {},
    };
    const packed = Buffer.from(JSON.stringify(request)).toString("base64url");
    assert.ok(packed.length <= CHUNKS * CHUNK_CHARS);
    const values = Object.fromEntries(
      Array.from({ length: CHUNKS }, (_, i) => [
        `request${i + 1}`,
        packed.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) || "=",
      ]),
    );
    const job = await native("files-4", { input1: FIGURE, input2: SCRIPT, input3: PACK, input4: SCRIPT }, values);
    assert.equal(job.state, "completed", job.stderr || job.stdout);
    const answer = JSON.parse(await readFile(path.join(job.output, "result.json"), "utf8")) as Answer;
    const made = async (name: string) => {
      const slot = answer.files.find((file) => file.name === name)?.slot ?? assert.fail(`no ${name}`);
      return readFile(path.join(job.output, slot));
    };
    return { ...answer, made };
  }

  before(async () => {
    root = await tmpDir("baddons-");
    const folder = (name: string) => path.join(root, name);
    game = folder("game");
    for (const dir of [folder("storage"), folder("work"), folder("runtimes"), path.join(game, "assets/src")])
      await mkdir(dir, { recursive: true });
    await buildPlugins(ROOT, folder("resources"), { dependencies: false });
    const pkg = path.join(folder("resources"), "plugins", ID);
    await cp(path.join(ROOT, "tests/fixtures", ID, "neutral.py"), path.join(pkg, "neutral.py"));
    const manifest = withNeutralJob(
      validateManifest(JSON.parse(await readFile(path.join(pkg, "plugin.json"), "utf8"))),
    );
    sandbox = await ProcessSandbox.create({
      writableRoots: [game, folder("work")],
      scratchDir: folder("scratch"),
      secretPaths: [],
      readableRoots: [folder("runtimes")],
    });
    const services = new PluginNativeServices(root, [], {
      settings: async () => ({}),
      windows: { sandbox: () => sandbox, work: folder("work"), runtimes: folder("runtimes") },
    });
    const binding = { project: "neutral", directory: game };
    const invocation = { method: "tool", name: "run-tool", signal: new AbortController().signal } as const;
    native = (job, inputs, values) =>
      services.call(
        manifest,
        pkg,
        folder("storage"),
        "native.run",
        { job, inputs, values },
        binding,
        invocation,
        () => {},
      ) as Promise<PluginNativeResult>;
    const figure = await native("neutral", {}, {});
    assert.equal(figure.state, "completed", figure.stderr || figure.stdout);
    await copyFile(path.join(figure.output, "figure.blend"), path.join(game, FIGURE));
  });

  after(() => sandbox?.dispose());

  it("unwraps a mesh with Zeeks Auto UV Unwrap", async () => {
    const { result } = await run(UNWRAP, ["zeeks_auto_uv_unwrap"]);
    assert.equal(result?.ok, true, result?.error);
    assert.equal(result?.answer?.layers, 1);
    assert.ok(Number(result?.answer?.distinct) > 8, JSON.stringify(result?.answer));
  });

  it("makes lighter copies with LODGen, which the same script can't do without it", async () => {
    const { result } = await run(LODS, ["lod_gen"]);
    assert.equal(result?.ok, true, result?.error);
    const [first = 0, second = 0, third = 0] = (result?.answer?.faces ?? []) as number[];
    assert.ok(first > second && second > third && third > 0, JSON.stringify(result?.answer));
    const without = await run(LODS, []);
    assert.equal(without.result?.ok, false);
  });

  it("exports a collision body for Godot with OMI Physics Body", async () => {
    const { result, made } = await run(PHYSICS, ["omi_physics_body_gltf_extension"]);
    assert.equal(result?.ok, true, result?.error);
    const glb = await made("made/body.glb");
    const json = glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8");
    assert.match(json, /"OMI_physics_body"/);
    assert.match(json, /"OMI_physics_shape"/);
  });

  it("gives an add-on the packages it brought, in the job's own folder, and leaves the person's alone", async () => {
    const person = [ADDONS, path.join(ADDONS, "..", ".local")];
    const before = await Promise.all(person.map(listing));
    const { result } = await run(WHEEL, ["sprite_sheet_maker"]);
    assert.equal(result?.ok, true, result?.error);
    assert.match(String(result?.answer?.pillow), /^\d+\./);
    for (const kind of ["extensions", "config"])
      assert.ok(!String(result?.answer?.[kind]).includes("Blender Foundation"), String(result?.answer?.[kind]));
    assert.deepEqual(await Promise.all(person.map(listing)), before);
  });
});
