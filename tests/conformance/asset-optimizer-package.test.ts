/**
 * Asset Optimizer as it ships: the built package with its worker beside its backend works on a model
 * on its own, carries the licence of every package in its bundle, and no image library came with it.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import { getPixels, savePixels } from "../../scripts/no-pixels/index.js";
import type { Activate } from "../../src/plugin-sdk/index.d.ts";
import { optimizerGame } from "../helpers/optimizer-game.ts";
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
