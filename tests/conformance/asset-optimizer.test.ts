/**
 * Asset Optimizer on made-up models, through the tools an agent calls: what it tells of a model, what
 * a lighter copy keeps and how far it may drift, that the check finds each kind of damage, and that
 * a source and an earlier result are never written.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, symlink, writeFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { type Document, type JSONDocument, WebIO } from "@gltf-transform/core";
import { assetOptimizer, type OptimizeWork } from "../../src/plugins/asset-optimizer/backend.ts";
import { compare } from "../../src/plugins/asset-optimizer/check.ts";
import type { Validity } from "../../src/plugins/asset-optimizer/validator.ts";
import { analyzeRequest, runWork } from "../../src/plugins/asset-optimizer/worker-run.ts";
import { glb } from "../helpers/glb.ts";
import { type Answer, optimizerGame, type Row } from "../helpers/optimizer-game.ts";
import { gltfFiles, glbOf, testModel } from "../helpers/optimizer-models.ts";
import { tmpDir } from "../helpers/tmp.ts";

const arm = await glbOf(testModel());
const read = (bytes: Uint8Array): Promise<Document> => new WebIO().readBinary(new Uint8Array(bytes));
const only = (answer: Answer): Row => {
  assert.deepEqual(answer.refused, []);
  assert.equal(answer.models.length, 1);
  return answer.models[0] as Row;
};

/** What a person would miss: every node, look, bone, shape and animation by name. */
function namesIn(document: Document) {
  const root = document.getRoot();
  return {
    nodes: root.listNodes().map((node) => [node.getName(), node.getExtras(), node.getTranslation()]),
    bones: root.listSkins().map((skin) => skin.listJoints().map((joint) => joint.getName())),
    shapes: root
      .listMeshes()
      .flatMap((mesh) => mesh.listPrimitives().map((one) => [mesh.getName(), one.listTargets().length])),
    targets: root
      .listMeshes()
      .map((mesh) => mesh.getExtras())
      .filter(({ targetNames }) => targetNames),
    animations: root.listAnimations().map((clip) => [clip.getName(), clip.listChannels().length]),
  };
}

describe("analyze-model", () => {
  it("tells one model in full, against the profile's budget", async () => {
    const game = await optimizerGame({ "art/arm.glb": arm });
    const { models, advice, notes } = await game.tool("analyze-model", {
      path: "res://art/arm.glb",
      profile: "mobile-low",
    });
    const [model] = models;
    assert.equal(model.validator.errors, 0);
    assert.deepEqual([model.surfaces, model.bones, model.animations, model.animationKeys], [6, 3, 2, 183]);
    assert.deepEqual(
      model.animationsList.map(({ name, seconds, keys }: { name: string; seconds: number; keys: number }) => [
        name,
        seconds,
        keys,
      ]),
      [
        ["bend", 2, 122],
        ["smile", 2, 61],
      ],
    );
    assert.deepEqual(model.textures[0], { name: "skin", width: 64, height: 64, bytes: 158, kind: "image/png" });
    assert.ok(model.repeatedData.data.copies >= 8);
    assert.equal(model.repeatedData.pictures.copies, 2);
    assert.deepEqual(
      model.overBudget.map(({ what }: { what: string }) => what),
      ["surfaces"],
    );
    assert.match(advice.join(" "), /draw call/);
    assert.match(notes.join(" "), /starting points/);
    assert.equal(existsSync(game.path("asset-optimizer")), false, "a look writes nothing");
  });

  it("tells a folder in lines, with what it could not read, and holds nothing against no profile", async () => {
    const draco = glb({
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_draco_mesh_compression"],
      extensionsRequired: ["KHR_draco_mesh_compression"],
    });
    const game = await optimizerGame({
      "art/arm.glb": arm,
      "art/packed.glb": draco,
      "art/broken.glb": Buffer.from("no model"),
    });
    const answer = await game.tool("analyze-model", { path: "art" });
    assert.equal(answer.profile, null);
    assert.deepEqual(
      answer.models.map(({ file, overBudget }) => [file, overBudget]),
      [
        ["res://art/arm.glb", null],
        ["res://art/packed.glb", null],
      ],
    );
    assert.deepEqual(answer.models[1].godotCannotRead, ["KHR_draco_mesh_compression"]);
    assert.equal(answer.models[1].animationKeys, null, "unknown, not none");
    assert.deepEqual(
      answer.refused.map(({ file, refused }) => [file, refused]),
      [["res://art/broken.glb", "broken-file"]],
    );
    assert.match(answer.notes.join(" "), /No profile is chosen/);
  });

  it("finds a fault the validator lists behind thousands of harmless remarks", async () => {
    const document = testModel({ around: 48 });
    document.getRoot().listMeshes().at(-1)?.listPrimitives()[0]?.getAttribute("NORMAL")?.setElement(0, [5, 5, 5]);
    const game = await optimizerGame({ "arm.glb": await glbOf(document) });
    const [model] = (await game.tool("analyze-model", { path: "arm.glb" })).models;
    assert.ok(model.validator.errors > 0);
    assert.equal(model.validator.errorKinds[0].code, "ACCESSOR_VECTOR3_NON_UNIT");
  });
});

/** How far apart a plant's leaves are: so close beside the plant's size that the limit misses a lost one. */
const LEAF_STEP = 0.02;
const LEAF_SIDE = 0.016;

/** The test model with a plant: loose square leaves close together, and one far off that makes it large. */
function plant(leaves: number, corners: readonly number[]): Document {
  const document = testModel();
  const places = Array.from({ length: leaves }, (_, n) => {
    const [column, row] = n === leaves - 1 ? [1500, 1500] : [n % 20, Math.floor(n / 20)];
    const [x, y, z, side] = [column * LEAF_STEP, row * LEAF_STEP, (n % 3) * 0.005, LEAF_SIDE];
    return [x, y, z, x + side, y, z, x + side, y + side, z, x, y + side, z];
  }).flat();
  const indices = Array.from({ length: leaves }, (_, n) => corners.map((at) => at + n * 4)).flat();
  const buffer = document.getRoot().listBuffers()[0] ?? document.createBuffer();
  const primitive = document
    .createPrimitive()
    .setAttribute(
      "POSITION",
      document.createAccessor().setType("VEC3").setArray(new Float32Array(places)).setBuffer(buffer),
    )
    .setIndices(document.createAccessor().setArray(new Uint16Array(indices)).setBuffer(buffer))
    .setMaterial(document.getRoot().listMaterials()[0] ?? null);
  const node = document.createNode("Plant").setMesh(document.createMesh("PlantMesh").addPrimitive(primitive));
  document.getRoot().listScenes()[0]?.addChild(node);
  return document;
}

describe("optimize-models", () => {
  it("makes a lighter copy that keeps every name, bone, shape and animation", async () => {
    const game = await optimizerGame({ "art/arm.glb": arm });
    const source = await game.digest("art/arm.glb");
    const row = only(await game.tool("optimize-models", { path: "res://art/arm.glb", profile: "pc-high" }));
    assert.equal(row.use, "look-then-use");
    assert.equal(row.result, "asset-optimizer/results/art/arm-pc-high-v001.glb");
    assert.deepEqual(row.check.problems, []);
    assert.deepEqual(row.check.kept, ["nodes", "materials", "skins", "shapes", "animations"]);
    assert.ok((row.after.bytes ?? 0) < (row.before.bytes ?? 0) / 2);
    assert.ok((row.after.animationKeys ?? 0) < (row.before.animationKeys ?? 0) / 2);
    assert.equal(row.after.triangles, row.before.triangles);
    assert.equal(row.after.surfaces, 4, "the crates' surfaces are joined");
    assert.match(row.notes.join(" "), /surface_material_override/);
    assert.equal(row.validator.after.errors, 0);
    const result = await read(await game.read(row.result ?? ""));
    const [was, is] = [namesIn(await read(arm)), namesIn(result)];
    assert.deepEqual({ ...is, shapes: 0 }, { ...was, shapes: 0 });
    assert.deepEqual(result.getRoot().listExtensionsUsed(), [], "plain glTF");
    assert.equal(await game.digest("art/arm.glb"), source, "the source is as it was");
  });

  it("takes no shape, key or surface away for the archive copy", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const row = only(await game.tool("optimize-models", { path: "arm.glb", profile: "master" }));
    for (const what of ["triangles", "surfaces", "animationKeys", "bones"])
      assert.equal(row.after[what], row.before[what], what);
    assert.ok(row.check.shape.error < 1e-6);
    assert.equal(row.check.motion?.move, 0);
    const [material] = (await read(await game.read(row.result ?? "")))
      .getRoot()
      .listMaterials()
      .filter((one) => one.getName() === "Leftover");
    assert.equal(material, undefined, "what nothing shows is gone");
  });

  it("makes a model over its budget simpler within the limit, and says when the limit stopped it", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const half = only(await game.tool("optimize-models", { path: "arm.glb", profile: "mobile-medium", ratio: 0.5 }));
    assert.equal(half.use, "look-then-use");
    assert.ok((half.after.triangles ?? 0) < (half.before.triangles ?? 0) * 0.56);
    assert.ok(half.check.shape.error > 0 && half.check.shape.error <= 0.01);
    const few = only(await game.tool("optimize-models", { path: "arm.glb", profile: "mobile-medium", triangles: 20 }));
    assert.ok((few.after.triangles ?? 0) > 20);
    assert.ok(few.check.passed);
    assert.deepEqual(few.overBudget.map(({ what }) => what).sort(), ["surfaces", "triangles"]);
    assert.match(few.notes.join(" "), /above the asked triangle count/);
  });

  const LEAVES = 400;
  const leafSides: Array<[string, number[]]> = [
    ["one side", [0, 1, 2, 0, 2, 3]],
    ["two sides", [0, 1, 2, 0, 2, 3, 0, 2, 1, 0, 3, 2]],
  ];
  for (const [sides, corners] of leafSides)
    it(`loses no leaf of a plant whose leaves have ${sides}, though a missing one is within the limit`, async () => {
      const game = await optimizerGame({ "plant.glb": await glbOf(plant(LEAVES, corners)) });
      const row = only(await game.tool("optimize-models", { path: "plant.glb", profile: "mobile-medium", ratio: 0.5 }));
      assert.equal(row.check.passed, true, row.check.problems?.join(" "));
      const made = (await read(await game.read(row.result ?? ""))).getRoot().listMeshes();
      const primitive = made.find((mesh) => mesh.getName() === "PlantMesh")?.listPrimitives()[0];
      const places = primitive?.getAttribute("POSITION");
      const leaves = Array.from(primitive?.getIndices()?.getArray() ?? [], (at) => {
        const [x = 0, y = 0] = places?.getElement(at, []) ?? [];
        return `${Math.floor(x / LEAF_STEP + 0.01)},${Math.floor(y / LEAF_STEP + 0.01)}`;
      });
      assert.equal(new Set(leaves).size, LEAVES);
    });

  it("keeps a result that failed its check, marked, and touches neither the source nor an earlier result", async () => {
    let fails = false;
    // The real work, whose check finds something: no step here is known to fail one.
    const work: OptimizeWork = async (request, allowance) => {
      const done = await runWork(request, allowance);
      return fails ? { ...done, check: { ...done.check, passed: false, problems: ["The shape is too far."] } } : done;
    };
    const game = await optimizerGame({ "arm.glb": arm }, () => assetOptimizer(work));
    const source = await game.digest("arm.glb");
    const optimized = async () => {
      const answer = await game.tool("optimize-models", { path: "arm.glb", profile: "pc-high" });
      return { row: only(answer), next: Object.keys(answer.next ?? {}) };
    };
    const good = (await optimized()).row.result ?? "";
    const earlier = await game.digest(good);
    fails = true;
    const { row, next } = await optimized();
    assert.deepEqual([row.use, row.result], ["not-to-use", "asset-optimizer/results/arm-pc-high-v002-not-to-use.glb"]);
    assert.deepEqual(next, ["not-to-use"]);
    assert.ok((await game.read(row.result ?? "")).length > 0, "the failed file stays, to be looked at");
    const record = JSON.parse((await game.read((row.result ?? "").replace(".glb", ".json"))).toString());
    assert.deepEqual([record.use, record.check.problems], ["not-to-use", ["The shape is too far."]]);
    assert.deepEqual([await game.digest("arm.glb"), await game.digest(good)], [source, earlier]);
    const { last } = await game.action("overview", {});
    assert.equal(last[0].use, "not-to-use", "the page says so too");
    fails = false;
    assert.match((await optimized()).row.result ?? "", /v003\.glb$/, "a failed one's number is taken");
  });

  it("numbers results, writes over none, and keeps Godot and git out of them", async () => {
    const game = await optimizerGame({ "art/arm.glb": arm });
    const first = only(await game.tool("optimize-models", { path: "art", profile: "master" })).result ?? "";
    const digest = await game.digest(first);
    assert.match(
      only(await game.tool("optimize-models", { path: "art", profile: "master" })).result ?? "",
      /v002\.glb$/,
    );
    assert.equal(await game.digest(first), digest);
    assert.deepEqual((await readdir(game.path("asset-optimizer"))).sort(), [".gdignore", "profiles.json", "results"]);
    assert.equal((await game.read("asset-optimizer/results/.gitignore")).toString(), "*\n");
    const record = JSON.parse((await game.read(first.replace(".glb", ".json"))).toString());
    assert.equal(record.sourceSha256, await game.digest("art/arm.glb"));
    assert.equal(record.check.passed, true);
    const all = await game.tool("analyze-model", {});
    assert.deepEqual(
      all.models.map(({ file }) => file),
      ["res://art/arm.glb"],
      "a result is no model of the game",
    );
    await assert.rejects(
      game.tool("optimize-models", { path: first, profile: "master" }),
      /a result in asset-optimizer/,
    );
  });

  it("keeps no file when there is nothing to gain", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const { result } = only(await game.tool("optimize-models", { path: "arm.glb", profile: "pc-high" }));
    await writeFile(game.path("light.glb"), await game.read(result ?? ""));
    const again = only(await game.tool("optimize-models", { path: "light.glb", profile: "pc-high" }));
    assert.deepEqual([again.use, again.result], ["keep-source", null]);
  });

  it("leaves a picture that is a file of its own where it is, and names it the same way", async () => {
    const files = await gltfFiles(testModel({ pictureFile: "skin.png" }), "arm");
    const game = await optimizerGame(
      Object.fromEntries(Object.entries(files).map(([name, bytes]) => [`art/${name}`, bytes])),
    );
    const row = only(await game.tool("optimize-models", { path: "art/arm.gltf", profile: "pc-high" }));
    assert.equal(row.use, "look-then-use");
    assert.match(row.notes.join(" "), /only in its source's folder/);
    const bytes = await game.read(row.result ?? "");
    const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString()) as JSONDocument["json"];
    assert.deepEqual(
      json.images?.map(({ uri, bufferView }) => [uri, bufferView]),
      [["skin.png", undefined]],
    );
    // Beside its source it is a whole model again.
    await writeFile(game.path("art/light.glb"), bytes);
    const [light] = (await game.tool("analyze-model", { path: "art/light.glb" })).models;
    assert.deepEqual([light.validator.errors, light.textures[0].width], [0, 64]);
  });

  it("gives nameless shapes no names: Godot's own names for them would change", async () => {
    const document = testModel();
    const [ball] = document
      .getRoot()
      .listMeshes()
      .filter((mesh) => mesh.getName() === "BallMesh");
    const files = await gltfFiles(document, "arm");
    const json = JSON.parse((files["arm.gltf"] ?? Buffer.alloc(0)).toString()) as JSONDocument["json"];
    for (const mesh of json.meshes ?? []) if (mesh.name === ball?.getName()) delete mesh.extras;
    const game = await optimizerGame({ ...files, "arm.gltf": Buffer.from(JSON.stringify(json)) });
    const row = only(await game.tool("optimize-models", { path: "arm.gltf", profile: "pc-high" }));
    assert.equal(row.check.passed, true, row.check.problems?.join(" "));
    const bytes = await game.read(row.result ?? "");
    const made = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString()) as JSONDocument["json"];
    assert.equal(made.meshes?.find(({ name }) => name === "BallMesh")?.extras, undefined);
  });

  it("leaves a model with a slanted node alone, and takes a plain matrix", async () => {
    const files = await gltfFiles(testModel(), "arm");
    const withMatrix = (matrix: number[]) => {
      const json = JSON.parse((files["arm.gltf"] ?? Buffer.alloc(0)).toString()) as JSONDocument["json"];
      const crate = json.nodes?.find(({ name }) => name === "CrateA");
      if (crate) Object.assign(crate, { matrix, translation: undefined });
      return Buffer.from(JSON.stringify(json));
    };
    const plain = withMatrix([0, 2, 0, 0, -2, 0, 0, 0, 0, 0, 2, 0, 4, 0, 0, 1]);
    const slanted = withMatrix([1, 0, 0, 0, 0.5, 1, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1]);
    const game = await optimizerGame({ ...files, "arm.gltf": plain, "slanted.gltf": slanted });
    const answer = await game.tool("optimize-models", { path: "res://", profile: "pc-high" });
    assert.deepEqual(
      answer.models.map(({ file, use }) => [file, use]),
      [["res://arm.gltf", "look-then-use"]],
    );
    assert.deepEqual(
      answer.refused.map(({ file, refused }) => [file, refused]),
      [["res://slanted.gltf", "would-lose-data"]],
    );
  });

  it("joins still neighbours only when asked, and leaves their nodes", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const row = only(
      await game.tool("optimize-models", { path: "arm.glb", profile: "pc-high", join: "still-neighbours" }),
    );
    assert.equal(row.check.passed, true, row.check.problems?.join(" "));
    assert.equal(row.after.surfaces, 3);
    const root = (await read(await game.read(row.result ?? ""))).getRoot();
    const crates = root.listNodes().filter((node) => node.getName().startsWith("Crate"));
    assert.deepEqual(
      crates.map((node) => node.getMesh() !== null),
      [true, false],
    );
  });

  it("keeps the skeleton of a file of movements alone", async () => {
    const document = testModel();
    for (const name of ["Arm", "Face", "CrateA", "CrateB"])
      document
        .getRoot()
        .listNodes()
        .find((node) => node.getName() === name)
        ?.setMesh(null)
        .setSkin(null);
    const game = await optimizerGame({ "moves.glb": await glbOf(document) });
    const row = only(await game.tool("optimize-models", { path: "moves.glb", profile: "pc-high" }));
    assert.equal(row.use, "look-then-use");
    const skins = (await read(await game.read(row.result ?? ""))).getRoot().listSkins();
    assert.equal(skins[0]?.listJoints().length, 3);
  });

  it("works through a folder and answers for each model, the refused ones too", async () => {
    const quantized = glb({ asset: { version: "2.0" }, extensionsUsed: ["KHR_mesh_quantization"] });
    const away = glb({ asset: { version: "2.0" }, images: [{ uri: "http://example.com/a.png" }] });
    const game = await optimizerGame({ "a/arm.glb": arm, "b/arm.glb": arm, "b/q.glb": quantized, "b/away.glb": away });
    const answer = await game.tool("optimize-models", { path: "a, b", profile: "pc-high" });
    assert.deepEqual(answer.models.map(({ result }) => result).sort(), [
      "asset-optimizer/results/a/arm-pc-high-v001.glb",
      "asset-optimizer/results/b/arm-pc-high-v001.glb",
    ]);
    const why = Object.fromEntries(answer.refused.map(({ file, refused }) => [file, refused]));
    assert.deepEqual(why, { "res://b/q.glb": "godot-cannot-read", "res://b/away.glb": "unusable-file" });
  });

  const wrong: Array<[string, Record<string, unknown>, RegExp]> = [
    ["no profile", { path: "arm.glb" }, /No quality profile is chosen/],
    ["an unknown profile", { path: "arm.glb", profile: "toaster" }, /"toaster" is no profile/],
    ["a ratio of nothing", { path: "arm.glb", profile: "web", ratio: 0 }, /ratio is/],
    ["a ratio in words", { path: "arm.glb", profile: "web", ratio: "half" }, /ratio is/],
    ["half a triangle", { path: "arm.glb", profile: "web", triangles: 0.5 }, /triangles is/],
    ["both at once", { path: "arm.glb", profile: "web", triangles: 5, ratio: 0.5 }, /not both/],
    ["an unknown join", { path: "arm.glb", profile: "web", join: "all" }, /join is one of/],
    ["a path out of the project", { path: "../arm.glb", profile: "web" }, /no path in this project/],
  ];
  for (const [name, args, why] of wrong)
    it(`refuses ${name} and writes nothing`, async () => {
      const game = await optimizerGame({ "arm.glb": arm });
      await assert.rejects(game.tool("optimize-models", args), why);
      assert.equal(existsSync(game.path("asset-optimizer")), false);
    });

  it("writes nothing through a link where its folder belongs", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const elsewhere = await tmpDir("optimizer-elsewhere");
    await symlink(elsewhere, game.path("asset-optimizer"), "junction");
    await assert.rejects(game.tool("optimize-models", { path: "arm.glb", profile: "pc-high" }));
    assert.deepEqual(await readdir(elsewhere), []);
  });

  it("refuses a budget file that says nonsense, and leaves it", async () => {
    const game = await optimizerGame({
      "arm.glb": arm,
      "asset-optimizer/profiles.json": Buffer.from('{"use":"toaster"}'),
    });
    await assert.rejects(
      game.tool("optimize-models", { path: "arm.glb" }),
      /profiles.json can't be used: use is one of/,
    );
    assert.equal((await game.read("asset-optimizer/profiles.json")).toString(), '{"use":"toaster"}');
  });
});

describe("the check of a result", () => {
  const validity: Validity = { errors: 0, warnings: 0, errorKinds: [], warningKinds: [] };
  const limits = { shape: 0.01, motion: 0.001 };
  const versionOf = async (document: Document) => {
    const { json } = await new WebIO().writeJSON(document, { basename: "model" });
    return { document, json, validity };
  };
  const named = <T extends { getName(): string }>(list: T[], name: string): T =>
    list.find((one) => one.getName() === name) ?? assert.fail(`no ${name}`);
  const damage: Array<[string, (document: Document) => unknown, RegExp]> = [
    ["a renamed socket", (d) => named(d.getRoot().listNodes(), "Muzzle").setName("Node"), /nodes/],
    ["lost extras", (d) => named(d.getRoot().listNodes(), "Muzzle").setExtras({}), /nodes/],
    ["a node gone", (d) => named(d.getRoot().listNodes(), "Muzzle").dispose(), /nodes/],
    ["a moved node", (d) => named(d.getRoot().listNodes(), "CrateB").setTranslation([9, 9, 9]), /nodes/],
    ["another colour", (d) => named(d.getRoot().listMaterials(), "Wood").setBaseColorFactor([1, 0, 0, 1]), /materials/],
    ["another picture", (d) => named(d.getRoot().listTextures(), "skin").setImage(new Uint8Array(4)), /materials/],
    [
      "a lost bone",
      (d) => {
        const [skin] = d.getRoot().listSkins();
        const [bone] = skin?.listJoints() ?? [];
        if (bone) skin?.removeJoint(bone);
      },
      /skeleton/,
    ],
    [
      "bones bound elsewhere",
      (d) => d.getRoot().listSkins()[0]?.getInverseBindMatrices()?.setElement(0, Array(16).fill(1)),
      /skeleton/,
    ],
    [
      "a lost shape",
      (d) => {
        const [one] = named(d.getRoot().listMeshes(), "BallMesh").listPrimitives();
        const [target] = one?.listTargets() ?? [];
        if (target) one?.removeTarget(target);
      },
      /shapes/,
    ],
    ["a renamed animation", (d) => named(d.getRoot().listAnimations(), "bend").setName("bend2"), /animations/],
    ["a lost animation", (d) => named(d.getRoot().listAnimations(), "bend").dispose(), /animations/],
    [
      "an animation that drifts",
      (d) => named(d.getRoot().listAnimations(), "bend").listSamplers()[0]?.getOutput()?.setElement(40, [0, 0, 1, 0]),
      /"bend" drifts/,
    ],
    [
      "a shape's weight that drifts",
      (d) => named(d.getRoot().listAnimations(), "smile").listSamplers()[0]?.getOutput()?.setElement(40, [9]),
      /"smile" drifts/,
    ],
    [
      "a dent",
      (d) =>
        named(d.getRoot().listMeshes(), "BallMesh")
          .listPrimitives()[0]
          ?.getAttribute("POSITION")
          ?.setElement(700, [0, 0, 0]),
      /shape is/,
    ],
    [
      "a dent in one shape only",
      (d) =>
        named(d.getRoot().listMeshes(), "BallMesh")
          .listPrimitives()[0]
          ?.listTargets()[1]
          ?.getAttribute("POSITION")
          ?.setElement(700, [2, 0, 0]),
      /shape is/,
    ],
    [
      "a place that is no number",
      (d) =>
        named(d.getRoot().listMeshes(), "BallMesh")
          .listPrimitives()[0]
          ?.getAttribute("POSITION")
          ?.setElement(700, [Number.NaN, 0, 0]),
      /shape|size/,
    ],
  ];
  const done = { partsMoved: false, isSimplified: true };
  for (const [name, hurt, why] of damage)
    it(`finds ${name}`, async () => {
      const after = testModel();
      hurt(after);
      const check = await compare(await versionOf(testModel()), await versionOf(after), limits, done);
      assert.equal(check.passed, false);
      assert.match(check.problems.join(" "), why);
    });
  it("finds an error of the validator and an extension that the source does not have", async () => {
    const after = await versionOf(testModel());
    const kind = { code: "ACCESSOR_INVALID_FLOAT", times: 1, first: "" };
    after.validity = { ...validity, errors: 1, errorKinds: [kind] };
    after.json.extensionsUsed = ["KHR_mesh_quantization"];
    const check = await compare(await versionOf(testModel()), after, limits, done);
    assert.match(check.problems.join(" "), /ACCESSOR_INVALID_FLOAT.*KHR_mesh_quantization/s);
  });
  it("passes a model that is the same", async () => {
    const check = await compare(await versionOf(testModel()), await versionOf(testModel()), limits, done);
    assert.deepEqual([check.passed, check.problems], [true, []]);
    assert.match(check.notChecked.join(" "), /need an eye/);
  });
});

describe("the work on one model", () => {
  it("stops a model that takes too long, and the call goes on", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const request = analyzeRequest(game.directory, "arm.glb");
    await assert.rejects(runWork(request, { by: Date.now() + 60_000, perModel: 1 }), { code: "too-slow" });
    await assert.rejects(runWork(request, { by: Date.now() - 1 }), { code: "too-slow" });
    const analysis = await runWork(request, { by: Date.now() + 60_000 });
    assert.equal(analysis.measures.bones, 3);
  });
  it("ends when the call is cancelled, and keeps nothing", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    const stop = new AbortController();
    const call = game.tool("optimize-models", { path: "arm.glb", profile: "pc-high" }, stop.signal);
    setTimeout(() => stop.abort(), 50);
    await assert.rejects(call, { name: "AbortError" });
    assert.equal(existsSync(game.path("asset-optimizer/results")), false);
  });
});

describe("the page", () => {
  it("shows the heavy models for the chosen quality, and the last results", async () => {
    const game = await optimizerGame({ "art/arm.glb": arm, "art/broken.glb": Buffer.from("no model") });
    const first = await game.action("overview", {});
    assert.equal(first.use, null);
    assert.equal(first.profiles.length, 9);
    assert.deepEqual([first.scan.found, first.scan.notRead, first.scan.over], [2, 1, 0]);
    assert.equal(existsSync(game.path("asset-optimizer")), false, "opening the page writes nothing");
    const chosen = await game.action("choose-profile", { profile: "mobile-low" });
    assert.equal(chosen.use, "mobile-low");
    assert.deepEqual(
      chosen.scan.models[0].over.map(({ what }: { what: string }) => what),
      ["surfaces"],
    );
    await game.tool("optimize-models", { path: "art/arm.glb" });
    await game.tool("optimize-models", { path: "art/arm.glb" });
    const { last } = await game.action("overview", {});
    assert.equal(last.length, 1, "one line for a model and a quality, the newest");
    assert.deepEqual(
      [last[0].file, last[0].use, last[0].profile],
      ["res://art/arm.glb", "look-then-use", "mobile-low"],
    );
    assert.match(last[0].result, /v002/);
  });
  it("keeps the numbers somebody changed when another quality is chosen", async () => {
    const game = await optimizerGame({ "arm.glb": arm });
    await game.action("choose-profile", { profile: "web" });
    const file = "asset-optimizer/profiles.json";
    const own = JSON.parse((await game.read(file)).toString());
    own.profiles.web.budget.triangles = 777;
    await game.write(file, JSON.stringify(own));
    const { profiles } = await game.action("choose-profile", { profile: "pc-low" });
    assert.equal(profiles.find(({ id }: { id: string }) => id === "web").budget.triangles, 777);
    await assert.rejects(game.action("choose-profile", { profile: "toaster" }), /A profile is one of/);
  });
});
