/**
 * Asset Optimizer as it ships: the built package with its worker beside its backend works on a model
 * on its own, carries the licence of every package in its bundle, and no image library came with it.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import { getPixels, savePixels } from "../../scripts/no-pixels/index.js";
import type { Activate } from "../../src/plugin-sdk/index.d.ts";
import { MINUTE_MS } from "../../src/shared/duration.ts";
import { PluginSourceKind } from "../../src/shared/plugins.ts";
import { type CoreLite, coreLite } from "../helpers/core-lite.ts";
import { type Answer, optimizerGame } from "../helpers/optimizer-game.ts";
import { glbOf, testModel } from "../helpers/optimizer-models.ts";
import { tmpDir } from "../helpers/tmp.ts";

describe("the built Asset Optimizer", () => {
  let built = "";
  before(async () => {
    const resources = path.join(await tmpDir("optimizer-build"), "resources");
    await mkdir(resources, { recursive: true });
    await buildPlugins(process.cwd(), resources, { dependencies: false });
    built = path.join(resources, "plugins/asset-optimizer");
  });

  it("optimizes a model from the package alone", async () => {
    const { activate } = (await import(pathToFileURL(path.join(built, "backend.mjs")).href)) as { activate: Activate };
    const game = await optimizerGame({ "arm.glb": await glbOf(testModel()) }, activate);
    const { models, refused } = await game.tool("optimize-models", {
      path: "arm.glb",
      profile: "mobile-low",
      ratio: 0.6,
    });
    assert.deepEqual(refused, []);
    assert.equal(models[0].use, "look-then-use", JSON.stringify(models[0].check));
    assert.equal(models[0].validator.after.errors, 0, "the bundled validator read the result");
  });

  it("has a validator that finds a fault", async () => {
    const { activate } = (await import(pathToFileURL(path.join(built, "backend.mjs")).href)) as { activate: Activate };
    const broken = testModel();
    const [primitive] = broken.getRoot().listMeshes().at(-1)?.listPrimitives() ?? [];
    primitive?.getAttribute("NORMAL")?.setElement(0, [5, 5, 5]);
    const game = await optimizerGame({ "broken.glb": await glbOf(broken) }, activate);
    const { models } = await game.tool("analyze-model", { path: "broken.glb" });
    assert.ok(models[0].validator.errors > 0);
  });

  it("ships the licence of every package in its bundle", async () => {
    const licences = await readdir(path.join(built, "licenses"));
    for (const name of [
      "@gltf-transform_core",
      "@gltf-transform_extensions",
      "@gltf-transform_functions",
      "gltf-validator",
      "meshoptimizer",
      "property-graph",
    ])
      assert.ok(licences.includes(name), `${name} in ${licences.join(", ")}`);
    const validator = await readdir(path.join(built, "licenses/gltf-validator"));
    assert.deepEqual(validator.sort(), ["LICENSE", "NOTICES"]);
  });

  it("keeps the model library out of the backend, which every game's calls load", async () => {
    const [backend, worker] = await Promise.all(
      ["backend.mjs", "worker.mjs"].map((file) => readFile(path.join(built, file), "utf8")),
    );
    assert.ok((backend ?? "").length < 250_000, `${backend?.length}`);
    assert.ok((worker ?? "").length > (backend ?? "").length);
    assert.doesNotMatch(worker ?? "", /new Function\(/, "the bundle compiles no code from text");
  });

  it("brings no image library: pictures are left to Godot's import", async () => {
    const lock = JSON.parse(await readFile("package-lock.json", "utf8")) as { packages: Record<string, unknown> };
    const native = Object.keys(lock.packages).filter((name) => /node_modules\/(sharp|@img\/)/.test(name));
    assert.deepEqual(native, []);
    for (const refuse of [getPixels, savePixels]) await assert.rejects(refuse(), /no pixels/);
  });
});

describe("Asset Optimizer in Genex", () => {
  let lite: CoreLite;
  before(async () => {
    lite = await coreLite();
  });
  after(async () => {
    // A core that never started leaves its plugins' processes running when it closes.
    lite.core.plugins.cancel();
    await lite.close();
  });

  const ID = "asset-optimizer";
  const HOST_TIMEOUT_MS = 2 * MINUTE_MS;

  it("is there and on from the start, and works from the copy a reinstall makes", {
    timeout: HOST_TIMEOUT_MS,
  }, async () => {
    const { plugins } = lite.core;
    const entry = plugins.list().find((plugin) => plugin.manifest.id === ID);
    assert.deepEqual([entry?.source, entry?.enabled], [PluginSourceKind.Bundled, true]);
    const directory = path.join(lite.gamesRoot, "model-game");
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, "project.godot"), "config_version=5\n");
    await writeFile(path.join(directory, "arm.glb"), await glbOf(testModel()));
    const binding = { project: "model-game", directory };
    const optimize = async () => {
      const call = plugins.tool(`${ID}__optimize-models`, { path: "res://arm.glb", profile: "pc-high" }, binding);
      return ((await call) as Answer).models[0];
    };
    assert.equal((await optimize()).result, "asset-optimizer/results/arm-pc-high-v001.glb");
    await plugins.remove(ID);
    await plugins.restore(ID);
    assert.equal((await optimize()).result, "asset-optimizer/results/arm-pc-high-v002.glb");
    const { last } = (await plugins.action(ID, "overview", {}, binding)) as {
      last: Array<{ file: string; result: string }>;
    };
    assert.deepEqual(
      last.map(({ file, result }) => [file, path.basename(result)]),
      [["res://arm.glb", "arm-pc-high-v002.glb"]],
    );
  });
});
