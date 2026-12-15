/**
 * What Asset Optimizer refuses before anything works on it: model files whose container, lists,
 * counts or node tree are wrong, extensions a rewrite or Godot can't take, files outside the project,
 * and a game's budget file with values that say nothing. Every model here is hostile or broken.
 */
import assert from "node:assert/strict";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { checkExtensions, unreadByGodot } from "../../src/plugins/asset-optimizer/extensions.ts";
import { checkedDocument, type GltfJson, modelParts } from "../../src/plugins/asset-optimizer/gltf-file.ts";
import { loadModel } from "../../src/plugins/asset-optimizer/gltf-io.ts";
import { findModels, placeOf, readModelBytes, readNamed } from "../../src/plugins/asset-optimizer/model-files.ts";
import {
  budgetFor,
  defaultProfiles,
  DEFAULT_PROFILES,
  PROFILE_IDS,
  profilesText,
  readProfiles,
} from "../../src/plugins/asset-optimizer/profiles.ts";
import { glb } from "../helpers/glb.ts";
import { tmpDir } from "../helpers/tmp.ts";

const asset = { version: "2.0" };
const json = (parts: object) => ({ asset, ...parts }) as unknown as GltfJson;

describe("a model file's container", () => {
  const good = glb({ asset });
  const changed = (at: number, value: number) => {
    const bytes = Buffer.from(good);
    bytes.writeUInt32LE(value, at);
    return bytes;
  };
  const refused: Array<[string, Buffer, RegExp]> = [
    ["an empty file", Buffer.alloc(0), /not a GLB/],
    ["a few bytes", Buffer.from("glTF"), /not a GLB/],
    ["another magic", changed(0, 1), /not a GLB/],
    ["glTF 1", changed(4, 1), /not a GLB/],
    ["a piece longer than the file", changed(12, 0xffffffff), /cut short/],
    ["binary data before the JSON", changed(16, 0x004e4942), /not a GLB/],
    ["JSON that is none", glbOfText("{"), /JSON can't be read/],
    ["JSON that is no text", glbOfText("\xff\xfe"), /JSON can't be read/],
  ];
  for (const [name, bytes, why] of refused)
    it(`refuses ${name}`, () => assert.throws(() => modelParts(new Uint8Array(bytes), true), why));
  it("takes a plain one apart", () => {
    assert.deepEqual(modelParts(new Uint8Array(good), true), { json: { asset }, bin: null });
  });
});

/** A GLB whose JSON piece holds `text` byte for byte. */
function glbOfText(text: string): Buffer {
  const bytes = glb({ asset, pad: "x".repeat(64) });
  const length = bytes.readUInt32LE(12);
  bytes.fill(0x20, 20, 20 + length);
  bytes.write(text, 20, "latin1");
  return bytes;
}

describe("a model's JSON", () => {
  const chain = (length: number) => Array.from({ length }, (_, n) => (n + 1 < length ? { children: [n + 1] } : {}));
  const refused: Array<[string, unknown, RegExp]> = [
    ["null", null, /JSON can't be read/],
    ["a list", [], /JSON can't be read/],
    ["no version", { asset: {} }, /not glTF 2.0/],
    ["glTF 1", { asset: { version: "1.0" } }, /not glTF 2.0/],
    ["nodes that are no list", json({ nodes: { length: 3 } } as object), /"nodes" is no list/],
    ["a node that is null", json({ nodes: [null] } as object), /"nodes" is no list/],
    ["more images than there can be", json({ images: Array(1025).fill({}) } as object), /1025 images/],
    ["an accessor of billions", json({ accessors: [{ count: 4e9, type: "VEC3" }] } as object), /150 million numbers/],
    [
      "accessors of billions together",
      json({ accessors: Array(60).fill({ count: 1e6, type: "VEC3" }) } as object),
      /150 million/,
    ],
    ["a count below nothing", json({ accessors: [{ count: -1, type: "VEC3" }] } as object), /accessor 0/],
    ["a broken count", json({ accessors: [{ count: 1.5, type: "SCALAR" }] } as object), /accessor 0/],
    ["an unknown type", json({ accessors: [{ count: 1, type: "constructor" }] } as object), /accessor 0/],
    ["a node below itself", json({ nodes: [{ children: [0] }] }), /below itself/],
    ["two nodes below each other", json({ nodes: [{ children: [1] }, { children: [0] }] }), /below itself/],
    ["a node below two others", json({ nodes: [{ children: [2] }, { children: [2] }, {}] }), /below itself/],
    ["a chain of a thousand nodes", json({ nodes: chain(1000) }), /more than 512 deep/],
  ];
  for (const [name, value, why] of refused)
    it(`refuses ${name}`, () => assert.throws(() => checkedDocument(value), why));
  it("takes a deep tree within the limit", () => {
    assert.ok(checkedDocument(json({ nodes: chain(500) })));
  });
});

describe("a model's extensions", () => {
  const refused: Array<[string, object, RegExp]> = [
    ["Draco", { extensionsUsed: ["KHR_draco_mesh_compression"] }, /KHR_draco_mesh_compression, which Godot can't read/],
    ["meshopt", { extensionsRequired: ["EXT_meshopt_compression"] }, /EXT_meshopt_compression, which Godot can't read/],
    ["quantized numbers", { extensionsUsed: ["KHR_mesh_quantization"] }, /KHR_mesh_quantization/],
    [
      "one Godot refuses when required",
      { extensionsRequired: ["KHR_materials_variants"] },
      /requires KHR_materials_variants/,
    ],
    [
      "physics a rewrite would drop",
      { extensionsUsed: ["OMI_collider"] },
      /OMI_collider, which a rewrite here would lose/,
    ],
    ["one nobody knows", { extensionsUsed: ["ACME_secret"] }, /ACME_secret, which a rewrite here would lose/],
  ];
  for (const [name, parts, why] of refused)
    it(`leaves a model with ${name} alone`, () => assert.throws(() => checkExtensions(json(parts)), why));
  for (const name of ["KHR_texture_transform", "KHR_materials_unlit", "EXT_texture_webp", "KHR_texture_basisu"])
    it(`takes ${name}, required too`, () =>
      checkExtensions(json({ extensionsUsed: [name], extensionsRequired: [name] })));
  it("names what Godot can't read for a look", () => {
    const found = unreadByGodot(json({ extensionsUsed: ["KHR_draco_mesh_compression", "KHR_materials_clearcoat"] }));
    assert.deepEqual(found, ["KHR_draco_mesh_compression"]);
  });
});

/** A Godot project in a game's folder, with a secret beside it. */
async function project() {
  const outside = await tmpDir("optimizer-outside");
  await writeFile(path.join(outside, "secret.bin"), "secret");
  await writeFile(path.join(outside, "stolen.glb"), glb({ asset }));
  const game = await tmpDir("optimizer-game");
  await mkdir(path.join(game, "art/textures"), { recursive: true });
  await writeFile(path.join(game, "project.godot"), "config_version=5\n");
  await writeFile(path.join(game, "art/skin.png"), "png");
  await writeFile(path.join(game, "art/hero.glb"), glb({ asset }));
  await writeFile(path.join(game, "art/notes.txt"), "text");
  // A directory junction needs no special right on Windows; elsewhere it is a plain link.
  await symlink(outside, path.join(game, "art/linked"), "junction");
  return { game, outside };
}

describe("the files a model names", () => {
  const refused = [
    "http://example.com/skin.png",
    "HTTPS://example.com/skin.png",
    "//server/share/skin.png",
    "file:///C:/Windows/win.ini",
    "C:/Windows/win.ini",
    "/etc/passwd",
    "\\\\server\\share\\skin.png",
    "..\\skin.png",
    "../../secret.bin",
    "..%2f..%2fsecret.bin",
    "%2e%2e/%2e%2e/secret.bin",
    "%zz",
    "skin.png%00.bin",
    "skin.png:stream",
    "nul.png",
    "linked/secret.bin",
    "textures",
    "missing.png",
    "notes.txt",
    "hero.glb",
    ".hidden.png",
    "",
  ];
  for (const uri of refused)
    it(`reads nothing for ${JSON.stringify(uri)}`, async () => {
      const { game } = await project();
      await assert.rejects(readNamed(game, "art/hero.glb", uri, 1000), { code: "unusable-file" });
    });
  it("reads a picture beside the model, by an encoded or a roundabout name", async () => {
    const { game } = await project();
    for (const uri of ["skin.png", "./skin.png", "textures/../skin.png", "ski%6E.png"])
      assert.equal(Buffer.from(await readNamed(game, "art/hero.glb", uri, 1000)).toString(), "png");
  });
  it("refuses a file over the limit", async () => {
    const { game } = await project();
    await assert.rejects(readNamed(game, "art/hero.glb", "skin.png", 2), { code: "unusable-file" });
  });
  it("refuses a model whose buffer is elsewhere, and asks nobody for it", async (t) => {
    const { game } = await project();
    const asked = t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("asked the network")));
    for (const uri of ["http://example.com/a.bin", "../../secret.bin"]) {
      const bytes = new Uint8Array(glb(json({ buffers: [{ byteLength: 1, uri }] })));
      await assert.rejects(loadModel(game, "art/hero.glb", bytes), { code: "unusable-file" });
    }
    assert.equal(asked.mock.callCount(), 0);
  });
});

describe("the models a call names", () => {
  const refused: Array<[string, RegExp]> = [
    ["../art/hero.glb", /no path in this project/],
    ["res://../hero.glb", /no path in this project/],
    ["C:/models/hero.glb", /no path in this project/],
    ["/art/hero.glb", /no path in this project/],
    ["art\\hero.glb", /no path in this project/],
    ["res://art/linked/stolen.glb", /goes through a link/],
    ["res://art/gone.glb", /no res:\/\/art\/gone.glb/],
    ["res://art/notes.txt", /no .glb or .gltf/],
  ];
  for (const [asked, why] of refused)
    it(`refuses ${JSON.stringify(asked)}`, async () => {
      const place = await placeOf((await project()).game);
      await assert.rejects(findModels(place, asked), why);
    });
  it("finds models by file, folder and both, each once, and follows no link", async () => {
    const place = await placeOf((await project()).game);
    for (const asked of ["", "res://", "art", "res://art/", "./art/hero.glb", "res://art/hero.glb, art"])
      assert.deepEqual(
        (await findModels(place, asked)).map(({ file }) => file),
        ["art/hero.glb"],
        asked,
      );
  });
  it("reads no model through a link", async () => {
    const { game } = await project();
    await assert.rejects(readModelBytes(game, "art/linked/stolen.glb"), /link/);
  });
  it("works in the Godot project inside a game's folder, and says when there is none", async () => {
    const game = await tmpDir("optimizer-nested");
    await assert.rejects(placeOf(game), /project/i);
    await assert.rejects(placeOf(undefined), /game's chat/);
    await mkdir(path.join(game, "godot/art"), { recursive: true });
    await writeFile(path.join(game, "godot/project.godot"), "config_version=5\n");
    await writeFile(path.join(game, "godot/art/hero.glb"), glb({ asset }));
    const place = await placeOf(game);
    for (const asked of ["res://art/hero.glb", "godot/art/hero.glb", "art"])
      assert.deepEqual(
        (await findModels(place, asked)).map(({ file }) => file),
        ["art/hero.glb"],
        asked,
      );
  });
});

describe("a game's budgets", () => {
  it("has a reason for every profile and reads back what it writes", () => {
    for (const id of PROFILE_IDS) assert.ok(DEFAULT_PROFILES[id].why.length > 20, id);
    const game = {
      ...defaultProfiles(),
      use: "web" as const,
      models: new Map([["art/boss.glb", { triangles: 40_000 }]]),
    };
    assert.deepEqual(readProfiles(JSON.parse(profilesText(game))), game);
  });
  it("lets the file say only what differs, and one model have its own", () => {
    const game = readProfiles({
      use: "mobile-low",
      profiles: { "mobile-low": { budget: { triangles: 100 } } },
      models: { "res://art": { bones: 5 }, "res://art/boss.glb": { triangles: null } },
    });
    assert.equal(game.profiles["mobile-low"].budget.surfaces, DEFAULT_PROFILES["mobile-low"].budget.surfaces);
    assert.deepEqual(budgetFor(game, "mobile-low", "art/boss.glb"), {
      ...DEFAULT_PROFILES["mobile-low"].budget,
      triangles: null,
      bones: 5,
    });
    assert.equal(budgetFor(game, "mobile-low", "artwork/boss.glb").triangles, 100);
  });
  const refused: Array<[string, unknown, RegExp]> = [
    ["a list", [], /profiles.json must be an object/],
    ["a key nobody knows", { profile: "web" }, /has no "profile"/],
    ["a profile nobody knows", { use: "toaster" }, /use is one of/],
    ["a profile named like an object's own", { profiles: { __proto__x: {} } }, /is not a profile/],
    [
      "triangles in words",
      { profiles: { web: { budget: { triangles: "many" } } } },
      /web.budget.triangles is a number/,
    ],
    ["no triangles", { profiles: { web: { budget: { triangles: 0 } } } }, /web.budget.triangles is a number/],
    ["half a bone", { models: { "a.glb": { bones: 1.5 } } }, /bones is a number/],
    ["a limit that allows anything", { profiles: { web: { limits: { shape: 5 } } } }, /web.limits.shape is a number/],
    ["a step in words", { profiles: { web: { steps: { simplify: "yes" } } } }, /web.steps.simplify is true or false/],
    ["a join nobody knows", { profiles: { web: { steps: { join: "all" } } } }, /web.steps.join is one of/],
  ];
  for (const [name, value, why] of refused) it(`refuses ${name}`, () => assert.throws(() => readProfiles(value), why));
});

describe("where a model says its numbers are", () => {
  const data = (bytes: number) => `data:application/octet-stream;base64,${Buffer.alloc(bytes, 1).toString("base64")}`;
  /** One triangle whose 36 bytes lie in the file as a data URI. */
  const triangle = (change: { buffer?: object; view?: object; accessor?: object; more?: object } = {}) =>
    json({
      buffers: [{ byteLength: 36, uri: data(36), ...change.buffer }],
      bufferViews: [{ buffer: 0, byteLength: 36, ...change.view }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", ...change.accessor }],
      ...change.more,
    } as object);
  const load = async (model: GltfJson) => loadModel((await project()).game, "art/hero.glb", new Uint8Array(glb(model)));
  const sparse = (indices: object, values: object) => ({
    accessor: {
      sparse: {
        count: 2,
        indices: { bufferView: 0, componentType: 5123, ...indices },
        values: { bufferView: 0, ...values },
      },
    },
  });
  const refused: Array<[string, GltfJson]> = [
    ["a data URI shorter than its buffer", triangle({ buffer: { uri: data(3) } })],
    ["a data URI that is no base64", triangle({ buffer: { uri: "data:application/octet-stream,%%%" } })],
    ["a data URI with nothing in it", triangle({ buffer: { uri: "data:" } })],
    ["a file shorter than its buffer", triangle({ buffer: { uri: "skin.png" } })],
    ["a buffer without any bytes", triangle({ buffer: { uri: undefined } })],
    ["a buffer of a broken length", triangle({ buffer: { byteLength: -1 } })],
    ["a view past its buffer", triangle({ view: { byteOffset: 4 } })],
    ["a view of a buffer that is not there", triangle({ view: { buffer: 7 } })],
    ["a view that begins before its buffer", triangle({ view: { byteOffset: -4 } })],
    ["more numbers than the view holds", triangle({ accessor: { count: 4 } })],
    ["numbers that begin too late", triangle({ accessor: { byteOffset: 4 } })],
    ["a step that leads out of the view", triangle({ view: { byteStride: 16 } })],
    ["numbers of an unknown kind", triangle({ accessor: { componentType: 1 } })],
    ["a view that is not there", triangle({ accessor: { bufferView: 9 } })],
    ["changed numbers past the view", triangle(sparse({}, { byteOffset: 20 }))],
    ["places of changed numbers past the view", triangle(sparse({ byteOffset: 34 }, {}))],
    ["a picture past the buffer", triangle({ more: { images: [{ bufferView: 3 }] } })],
  ];
  for (const [name, model] of refused)
    it(`refuses ${name}`, async () => {
      await assert.rejects(load(model), { code: "broken-file" });
    });
  it("takes numbers that are there, changed ones and a picture in the file too", async () => {
    for (const model of [
      triangle(),
      triangle({ view: { byteStride: 12 } }),
      triangle({ accessor: { count: 2, byteOffset: 12 } }),
      triangle(sparse({}, { byteOffset: 12 })),
      triangle({ accessor: { bufferView: undefined } }),
      triangle({ more: { images: [{ bufferView: 0 }, { uri: data(3) }] } }),
    ])
      assert.ok(await load(model));
  });
});
