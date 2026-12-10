/**
 * Free assets: Poly Haven's lists searched by words and kind, and one asset brought into a game
 * with its licence, only from the library's download host, under plain relative names.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { freeAssets, type FreeAssets } from "../../src/main/core/free-assets.ts";
import { createIpcHandle, type IpcResult, type IpcSender } from "../../src/main/ipc-handle.ts";
import { registerAssetLibraryIpc } from "../../src/main/ipc/asset-library.ts";
import type { AssetLibraryIpcDeps } from "../../src/main/ipc/asset-library.ts";
import { FreeKind, isFreeId } from "../../src/shared/free-assets.ts";
import { tmpDir } from "../helpers/tmp.ts";

const DL = "https://dl.polyhaven.org/file/ph-assets";

const LISTS: Record<string, unknown> = {
  "https://api.polyhaven.com/assets?t=models": {
    wooden_crate: {
      name: "Wooden Crate",
      type: 2,
      tags: ["box", "wood"],
      categories: ["props"],
      authors: { "A B": "All" },
      download_count: 50,
    },
    barrel: { name: "Barrel", type: 2, tags: ["wood"], categories: ["props"], authors: {}, download_count: 90 },
  },
  "https://api.polyhaven.com/assets?t=textures": {
    rock_wall: {
      name: "Rock Wall",
      type: 1,
      tags: ["stone"],
      categories: ["rock"],
      authors: { C: "All" },
      download_count: 70,
    },
  },
  "https://api.polyhaven.com/assets?t=hdris": {
    sunset_sky: {
      name: "Sunset Sky",
      type: 0,
      tags: ["sky", "outdoor"],
      categories: ["skies"],
      authors: { D: "All" },
      download_count: 10,
    },
  },
};

/** A fake Poly Haven: lists, info and file trees as JSON, files as bytes; every URL asked is kept. */
function library(extra: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const answers: Record<string, unknown> = { ...LISTS, ...extra };
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    asked.push(url);
    if (!(url in answers)) return new Response("missing", { status: 404 });
    const value = answers[url];
    return new Response(
      value instanceof Uint8Array ? new Blob([value as Uint8Array<ArrayBuffer>]) : JSON.stringify(value),
      { status: 200 },
    );
  }) as typeof fetch;
  return { asked, fetchImpl };
}

const crate = (include: Record<string, { url: string }>) => ({
  "https://api.polyhaven.com/info/wooden_crate": {
    name: "Wooden Crate",
    type: 2,
    authors: { "A B": "All" },
  },
  "https://api.polyhaven.com/files/wooden_crate": {
    gltf: { "1k": { gltf: { url: `${DL}/Models/gltf/1k/wooden_crate/wooden_crate_1k.gltf`, include } } },
  },
  [`${DL}/Models/gltf/1k/wooden_crate/wooden_crate_1k.gltf`]: new TextEncoder().encode('{"asset":{}}'),
  [`${DL}/Models/gltf/wooden_crate.bin`]: new Uint8Array([1, 2, 3]),
  [`${DL}/Models/jpg/1k/wooden_crate_diff_1k.jpg`]: new Uint8Array([9]),
});

const game = async () => {
  const dir = await realpath(await tmpDir("free-assets-"));
  return { dir, gameDir: async () => dir };
};

describe("free assets", () => {
  it("searches every word over names and tags, most downloaded first, by kind when asked", async () => {
    const { fetchImpl } = library();
    const free = freeAssets({ fetch: fetchImpl, gameDir: async () => "" });
    assert.deepEqual(
      (await free.search({ query: "wood" })).map((a) => a.id),
      ["barrel", "wooden_crate"],
    );
    assert.deepEqual(
      (await free.search({ query: "wood box" })).map((a) => a.id),
      ["wooden_crate"],
    );
    const skies = await free.search({ query: "", kind: FreeKind.Hdri });
    assert.deepEqual(
      skies.map((a) => [a.id, a.kind, a.license]),
      [["sunset_sky", FreeKind.Hdri, "CC0"]],
    );
    assert.match(skies[0]?.thumbnail ?? "", /^https:\/\/cdn\.polyhaven\.com\//);
  });

  it("asks for each list once while it is fresh", async () => {
    const { asked, fetchImpl } = library();
    let now = 0;
    const free = freeAssets({ fetch: fetchImpl, gameDir: async () => "", now: () => now });
    await free.search({ query: "a", kind: FreeKind.Model });
    await free.search({ query: "b", kind: FreeKind.Model });
    assert.equal(asked.length, 1);
    now = 13 * 60 * 60 * 1000;
    await free.search({ query: "b", kind: FreeKind.Model });
    assert.equal(asked.length, 2);
  });

  it("brings a model, the files it names and its licence into assets/free", async () => {
    const { dir, gameDir } = await game();
    const { fetchImpl } = library(
      crate({
        "wooden_crate.bin": { url: `${DL}/Models/gltf/wooden_crate.bin` },
        "textures/wooden_crate_diff_1k.jpg": { url: `${DL}/Models/jpg/1k/wooden_crate_diff_1k.jpg` },
      }),
    );
    const free = freeAssets({ fetch: fetchImpl, gameDir });
    const outcome = await free.add("game", "wooden_crate");
    const folder = path.join(dir, "assets", "free", "polyhaven", "wooden_crate");
    assert.deepEqual(outcome.files, [
      "assets/free/polyhaven/wooden_crate/wooden_crate_1k.gltf",
      "assets/free/polyhaven/wooden_crate/wooden_crate.bin",
      "assets/free/polyhaven/wooden_crate/textures/wooden_crate_diff_1k.jpg",
      "assets/free/polyhaven/wooden_crate/LICENSE.txt",
    ]);
    assert.equal(outcome.main, path.join(folder, "wooden_crate_1k.gltf"));
    assert.deepEqual([...(await readFile(path.join(folder, "wooden_crate.bin")))], [1, 2, 3]);
    const license = await readFile(path.join(folder, "LICENSE.txt"), "utf8");
    assert.match(license, /CC0/);
    assert.match(license, /A B/);
    // Added again: nothing is fetched or written twice.
    assert.deepEqual((await free.add("game", "wooden_crate")).files, outcome.files);
  });

  const hostile: Array<[string, Record<string, { url: string }>]> = [
    ["a name that climbs", { "../../escape.bin": { url: `${DL}/Models/gltf/wooden_crate.bin` } }],
    ["an absolute name", { "/etc/x.bin": { url: `${DL}/Models/gltf/wooden_crate.bin` } }],
    ["a backslash name", { "a\\..\\b.bin": { url: `${DL}/Models/gltf/wooden_crate.bin` } }],
  ];
  for (const [label, include] of hostile) {
    it(`refuses ${label} and writes nothing`, async () => {
      const { dir, gameDir } = await game();
      const { fetchImpl } = library(crate(include));
      await assert.rejects(freeAssets({ fetch: fetchImpl, gameDir }).add("game", "wooden_crate"));
      assert.deepEqual(await readdir(dir), []);
    });
  }

  it("skips a file the library lists off its download host", async () => {
    const { dir, gameDir } = await game();
    const { asked, fetchImpl } = library(
      crate({ "evil.bin": { url: "https://evil.example/x.bin" }, "plain.bin": { url: "http://dl.polyhaven.org/x" } }),
    );
    const outcome = await freeAssets({ fetch: fetchImpl, gameDir }).add("game", "wooden_crate");
    assert.ok(!asked.some((url) => url.includes("evil.example") || url.startsWith("http:")));
    assert.ok(!outcome.files.some((file) => file.endsWith("evil.bin") || file.endsWith("plain.bin")));
    assert.ok((await readdir(path.join(dir, "assets", "free", "polyhaven", "wooden_crate"))).includes("LICENSE.txt"));
  });

  it("writes nothing when a download fails part way", async () => {
    const { dir, gameDir } = await game();
    const { fetchImpl } = library(crate({ "gone.bin": { url: `${DL}/Models/gltf/gone.bin` } }));
    await assert.rejects(freeAssets({ fetch: fetchImpl, gameDir }).add("game", "wooden_crate"));
    assert.deepEqual(await readdir(path.join(dir, "assets", "free", "polyhaven")), []);
  });

  it("starts over after an Add that stopped half way, and lands the asset whole", async () => {
    const { dir, gameDir } = await game();
    const folder = path.join(dir, "assets", "free", "polyhaven");
    await mkdir(path.join(folder, ".adding-wooden_crate"), { recursive: true });
    await writeFile(path.join(folder, ".adding-wooden_crate", "wooden_crate.bin"), "half");
    const { fetchImpl } = library(crate({ "wooden_crate.bin": { url: `${DL}/Models/gltf/wooden_crate.bin` } }));
    await freeAssets({ fetch: fetchImpl, gameDir }).add("game", "wooden_crate");
    assert.deepEqual(await readdir(folder), ["wooden_crate"]);
    assert.deepEqual([...(await readFile(path.join(folder, "wooden_crate", "wooden_crate.bin")))], [1, 2, 3]);
  });

  it("takes only ids a library could have", () => {
    for (const bad of ["", "../x", ".adding-x", "a/b", "a b", "x".repeat(81), 3, null]) assert.equal(isFreeId(bad), false);
    for (const good of ["wooden_crate_01", "Camera_01", "ArmChair_01"]) assert.equal(isFreeId(good), true);
  });

  it("the window's free-asset channels refuse a bad game, library or id before anything is asked", async () => {
    const calls: unknown[] = [];
    const free: FreeAssets = {
      search: async (search) => {
        calls.push(["search", search]);
        return [];
      },
      add: async (project, id) => {
        calls.push(["add", project, id]);
        return { files: [], main: "", mainName: "" };
      },
    };
    type Listener = (event: IpcSender, payload: unknown) => Promise<IpcResult>;
    const listeners = new Map<string, Listener>();
    const handle = createIpcHandle(
      { handle: (channel, listener) => void listeners.set(channel, listener) },
      { fixture: false, isStudioUi: () => true },
    );
    const unused = {} as AssetLibraryIpcDeps;
    registerAssetLibraryIpc(handle, { ...unused, free });
    const invoke = (channel: string, payload: unknown) =>
      (listeners.get(channel) as Listener)(
        { sender: "studio", senderFrame: "main-frame" } as unknown as IpcSender,
        payload,
      );
    const bad = [
      undefined,
      { project: "", source: "polyhaven", id: "barrel" },
      { project: "g", source: "elsewhere", id: "barrel" },
      { project: "g", source: "polyhaven", id: "../barrel" },
      { project: "g", source: "polyhaven", id: "https://evil.example/x" },
      { project: 3, source: "polyhaven", id: "barrel" },
    ];
    for (const payload of bad) assert.equal((await invoke("studio:assets.free-add", payload)).ok, false);
    assert.deepEqual(calls, []);
    await invoke("studio:assets.free-search", { query: "x".repeat(500), kind: "weapons" });
    assert.deepEqual(calls, [["search", { query: "x".repeat(120) }]]);
  });
});
