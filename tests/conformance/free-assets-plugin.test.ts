/**
 * The bundled Free assets plugin's backend: search matches every word and puts the most downloaded
 * first, Add takes files only from Poly Haven's download host under plain names, delivers them
 * with a LICENSE.txt into one folder per asset and resolution, answers a second Add from what is
 * already there, and refuses a hostile id or resolution before any request. Nothing here reaches
 * the network: a fake library answers.
 */
import assert from "node:assert/strict";
import { cp, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { browseAction, library, searchTool } from "../../src/plugins/free-assets/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const API = "https://api.polyhaven.com";
const DL = "https://dl.polyhaven.org/file/ph-assets";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

const MODELS = {
  wooden_crate_01: {
    name: "Wooden Crate 01",
    type: 2,
    tags: ["box", "wood"],
    download_count: 50,
    authors: { Ann: "All" },
  },
  wooden_crate_02: { name: "Wooden Crate 02", type: 2, tags: ["wood"], download_count: 900, authors: { Bo: "All" } },
  metal_barrel: { name: "Metal Barrel", type: 2, tags: ["metal"], download_count: 5000, authors: {} },
};
const TEXTURES = {
  rock_wall: { name: "Rock Wall", type: 1, categories: ["rock"], download_count: 70, authors: { Cy: "All" } },
};
const HDRIS = {
  sunset_sky: { name: "Sunset Sky", type: 0, tags: ["sky"], download_count: 10, authors: { Di: "All" } },
};

/** Poly Haven's files answer for the crate: a glTF naming a buffer, a texture, one off-host and one climbing out. */
const CRATE_FILES = {
  gltf: {
    "1k": {
      gltf: {
        url: `${DL}/Models/gltf/1k/wooden_crate_01/wooden_crate_01_1k.gltf`,
        include: {
          "wooden_crate_01.bin": { url: `${DL}/Models/gltf/wooden_crate_01.bin` },
          "textures/wooden_crate_01_diff_1k.jpg": { url: `${DL}/Models/jpg/1k/wooden_crate_01_diff_1k.jpg` },
          "evil.bin": { url: "https://evil.example/evil.bin" },
        },
      },
    },
  },
};

type Seen = string[];

/** A fake Poly Haven: lists, info, files, pictures and downloads, recording every address asked. */
function fakeLibrary(files: unknown = CRATE_FILES) {
  const seen: Seen = [];
  const answer = (url: string): Response => {
    const json = (value: unknown) => new Response(JSON.stringify(value));
    if (url === `${API}/assets?t=models`) return json(MODELS);
    if (url === `${API}/assets?t=textures`) return json(TEXTURES);
    if (url === `${API}/assets?t=hdris`) return json(HDRIS);
    if (url.startsWith(`${API}/info/`)) {
      const id = decodeURIComponent(url.slice(`${API}/info/`.length));
      const entry = { ...MODELS, ...TEXTURES, ...HDRIS }[id];
      return entry ? json(entry) : new Response("null", { status: 404 });
    }
    if (url.startsWith(`${API}/files/`)) return json(files);
    if (url.startsWith("https://cdn.polyhaven.com/")) return new Response(PNG);
    if (url.startsWith(DL)) return new Response(`bytes of ${url.split("/").pop()}`);
    return new Response("no", { status: 404 });
  };
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    return answer(url);
  };
  return { lib: library(fetchImpl as typeof fetch), seen };
}

/** A plugin call's context over a temporary game: delivery copies into assets/free-assets/<job>/ as the host does. */
async function context() {
  const root = await tmpDir("studio-free-assets-");
  const storage = path.join(root, "storage");
  const game = path.join(root, "game");
  await mkdir(storage, { recursive: true });
  await mkdir(game, { recursive: true });
  const jobs = new Map<string, unknown>();
  const delivered: string[] = [];
  const host = async (method: string, args: Record<string, unknown> = {}) => {
    if (method === "storage.root") return storage;
    if (method === "jobs.read") return jobs.get(String(args.id)) ?? null;
    if (method === "jobs.write") return jobs.set(String(args.id), args.value) && true;
    if (method === "project.read") return readFile(path.join(game, String(args.path)), "utf8");
    if (method === "assets.deliver") {
      const target = path.join(game, "assets", "free-assets", String(args.jobId));
      await cp(String(args.output), target, { recursive: true });
      delivered.push(String(args.jobId));
      const names = await readdir(target, { recursive: true, withFileTypes: true });
      return names
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(game, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
    }
    throw new Error(`unexpected ${method}`);
  };
  return { ctx: { host }, game, storage, delivered };
}

describe("free assets plugin", () => {
  it("finds the assets every word matches, the most downloaded first, of one kind or all", async () => {
    const { lib } = fakeLibrary();
    const crates = await searchTool(lib, { query: "wooden CRATE" });
    assert.deepEqual(
      crates.assets.map((a: { id: string }) => a.id),
      ["wooden_crate_02", "wooden_crate_01"],
    );
    assert.equal(crates.assets[0].license, "CC0");
    assert.equal(crates.assets[0].page, "https://polyhaven.com/a/wooden_crate_02");
    const all = await searchTool(lib, { query: "" });
    assert.deepEqual(
      all.assets.map((a: { id: string }) => a.id),
      ["metal_barrel", "wooden_crate_02", "rock_wall", "wooden_crate_01", "sunset_sky"],
    );
    const textures = await searchTool(lib, { query: "", kind: "texture" });
    assert.deepEqual(
      textures.assets.map((a: { id: string }) => a.id),
      ["rock_wall"],
    );
  });

  it("keeps each list for a while instead of asking the library on every search", async () => {
    const { lib, seen } = fakeLibrary();
    await searchTool(lib, { query: "crate", kind: "model" });
    await searchTool(lib, { query: "barrel", kind: "model" });
    assert.equal(seen.filter((url) => url === `${API}/assets?t=models`).length, 1);
  });

  it("hands the panel a page of matches with their pictures as data URLs", async () => {
    const { lib, seen } = fakeLibrary();
    const page = await browseAction(lib, { query: "crate" });
    assert.equal(page.total, 2);
    assert.equal(page.assets[0].thumb, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.ok(seen.some((url) => url.startsWith("https://cdn.polyhaven.com/asset_img/thumbs/wooden_crate_02.png")));
  });

  it("brings a model in with its parts from the download host and a licence naming its author", async () => {
    const { lib, seen } = fakeLibrary();
    const { ctx, game, storage } = await context();
    const added = await lib.add(ctx, "wooden_crate_01", undefined);
    assert.equal(added.resolution, "1k");
    assert.equal(added.alreadyThere, false);
    assert.match(added.main, /^assets\/free-assets\/[0-9a-f-]{36}\/wooden_crate_01_1k\.gltf$/);
    const folder = path.join(game, path.dirname(added.main));
    assert.deepEqual((await readdir(folder, { recursive: true })).sort(), [
      "LICENSE.txt",
      "textures",
      path.join("textures", "wooden_crate_01_diff_1k.jpg"),
      "wooden_crate_01.bin",
      "wooden_crate_01_1k.gltf",
    ]);
    const license = await readFile(path.join(folder, "LICENSE.txt"), "utf8");
    assert.match(license, /Author: Ann/);
    assert.match(license, /CC0 1\.0 Universal/);
    assert.ok(!seen.some((url) => url.includes("evil.example")), "an off-host file is never fetched");
    assert.deepEqual(await readdir(path.join(storage, "staging")), [], "nothing stays in the plugin's storage");
  });

  it("answers a second Add from the files already in the game, and downloads again once they are gone", async () => {
    const { lib, seen } = fakeLibrary();
    const { ctx, game, delivered } = await context();
    const first = await lib.add(ctx, "wooden_crate_01", "1k");
    const downloads = () => seen.filter((url) => url.startsWith(DL)).length;
    const before = downloads();
    const again = await lib.add(ctx, "wooden_crate_01", "1k");
    assert.equal(again.alreadyThere, true);
    assert.equal(again.main, first.main);
    assert.equal(downloads(), before);
    await rm(path.join(game, "assets"), { recursive: true, force: true });
    const third = await lib.add(ctx, "wooden_crate_01", "1k");
    assert.equal(third.alreadyThere, false);
    assert.equal(delivered[0], delivered[1], "the same asset and resolution land in the same folder");
    const other = await lib.add(ctx, "wooden_crate_01", "2k").catch((error: Error) => error);
    assert.ok(other instanceof Error, "the fake lists no 2k files, so 2k is refused");
  });

  it("refuses a listed file whose name would climb out of the asset's folder", async () => {
    const files = structuredClone(CRATE_FILES);
    Object.assign(files.gltf["1k"].gltf.include, { "../../outside.bin": { url: `${DL}/x.bin` } });
    const { lib } = fakeLibrary(files);
    const { ctx, game, delivered } = await context();
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: "refused" });
    assert.deepEqual(delivered, []);
    assert.deepEqual(await readdir(game), []);
  });

  const hostile: Array<[string, unknown, unknown, string]> = [
    ["a climbing id", "../etc", undefined, "bad-id"],
    ["an id with a slash", "a/b", undefined, "bad-id"],
    ["an id with a query", "crate?x=1", undefined, "bad-id"],
    ["an empty id", "", undefined, "bad-id"],
    ["an id that is not text", 42, undefined, "bad-id"],
    ["an unknown resolution", "wooden_crate_01", "8k", "bad-resolution"],
    ["a resolution that is a path", "wooden_crate_01", "../1k", "bad-resolution"],
  ];
  for (const [name, id, resolution, code] of hostile) {
    it(`refuses ${name} before asking the library or touching the game`, async () => {
      const { lib, seen } = fakeLibrary();
      const { ctx, game, delivered } = await context();
      await assert.rejects(() => lib.add(ctx, id, resolution), { code });
      assert.deepEqual(seen, []);
      assert.deepEqual(delivered, []);
      assert.deepEqual(await readdir(game), []);
    });
  }

  it("refuses an unknown kind in a search", async () => {
    const { lib, seen } = fakeLibrary();
    await assert.rejects(() => searchTool(lib, { query: "x", kind: "character" }), { code: "bad-kind" });
    assert.deepEqual(seen, []);
  });
});
