/**
 * The bundled Free assets plugin's backend: search matches every word and puts the most downloaded
 * first, Add takes files only from Poly Haven's download host under plain names and known kinds,
 * checks each against the listing's size and md5 and its own first bytes, delivers them with a
 * LICENSE.txt and a provenance.json (sha256 per file) into one folder per asset and resolution,
 * answers a second Add from what is already there, retries a busy library within its budget, and
 * refuses a hostile id, file, host or argument before anything reaches the game. Nothing here
 * reaches the network: a fake library answers.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, utimes } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { browseAction, FreeAssetsFailure, library, searchTool } from "../../src/plugins/free-assets/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const API = "https://api.polyhaven.com";
const DL = "https://dl.polyhaven.org/file/ph-assets";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const BIN = Buffer.from([1, 2, 3, 4]);
const HDR = Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n");

/** Bytes as a fetch body takes them. */
const bytes = (buffer: Buffer) => new Uint8Array(buffer);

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

const GLTF_URL = `${DL}/Models/gltf/1k/wooden_crate_01/wooden_crate_01_1k.gltf`;
const BIN_URL = `${DL}/Models/gltf/8k/wooden_crate_01/wooden_crate_01.bin`;
const DIFF_URL = `${DL}/Models/jpg/1k/wooden_crate_01/wooden_crate_01_diff_1k.jpg`;
const HDR_URL = `${DL}/HDRIs/hdr/1k/sunset_sky_1k.hdr`;
const ROCK_URL = `${DL}/Textures/jpg/1k/rock_wall/rock_wall_diff_1k.jpg`;
const GLTF = Buffer.from(
  JSON.stringify({
    asset: { version: "2.0" },
    buffers: [{ uri: "wooden_crate_01.bin", byteLength: 4 }],
    images: [{ uri: "textures/wooden_crate_01_diff_1k.jpg" }],
  }),
);

/** What the fake download host serves, by address. */
const BODIES = new Map<string, Buffer>([
  [GLTF_URL, GLTF],
  [BIN_URL, BIN],
  [DIFF_URL, JPG],
  [HDR_URL, HDR],
  [ROCK_URL, JPG],
]);

const md5 = (bytes: Buffer) => createHash("md5").update(bytes).digest("hex");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** A file entry as Poly Haven lists it: its address, size and md5. */
const listed = (url: string) => {
  const body = BODIES.get(url) ?? Buffer.alloc(0);
  return { url, size: body.length, md5: md5(body) };
};

type Includes = Record<string, { url: string; size?: number; md5?: string }>;

/** Poly Haven's files answer for the crate: a glTF naming its buffer and one texture. */
function crateFiles(extra: Includes = {}) {
  return {
    gltf: {
      "1k": {
        gltf: {
          ...listed(GLTF_URL),
          include: {
            "wooden_crate_01.bin": listed(BIN_URL),
            "textures/wooden_crate_01_diff_1k.jpg": listed(DIFF_URL),
            ...extra,
          },
        },
      },
    },
  };
}
const FILES_OF: Record<string, unknown> = {
  sunset_sky: { hdri: { "1k": { hdr: listed(HDR_URL), exr: { url: `${DL}/x.exr` } } } },
  rock_wall: { Diffuse: { "1k": { jpg: listed(ROCK_URL) } } },
};

type Script = (url: string, asked: number) => Response | Promise<Response> | undefined;

/** A fake Poly Haven: lists, info, files, pictures and downloads, recording every address asked. */
function fakeLibrary(options: { files?: unknown; script?: Script; now?: () => number } = {}) {
  const seen: string[] = [];
  const waits: number[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value));
  const LISTS: Record<string, unknown> = {
    [`${API}/assets?t=models`]: MODELS,
    [`${API}/assets?t=textures`]: TEXTURES,
    [`${API}/assets?t=hdris`]: HDRIS,
  };
  const idAfter = (url: string, prefix: string) => decodeURIComponent(url.slice(prefix.length));
  const info = (id: string) => {
    const entry = { ...MODELS, ...TEXTURES, ...HDRIS }[id];
    return entry ? json(entry) : new Response(`No asset with id ${id}`, { status: 404 });
  };
  const answer = (url: string): Response => {
    if (Object.hasOwn(LISTS, url)) return json(LISTS[url]);
    if (url.startsWith(`${API}/info/`)) return info(idAfter(url, `${API}/info/`));
    if (url.startsWith(`${API}/files/`))
      return json(FILES_OF[idAfter(url, `${API}/files/`)] ?? options.files ?? crateFiles());
    if (url.startsWith("https://cdn.polyhaven.com/")) return new Response(bytes(PNG));
    const body = BODIES.get(url);
    return body ? new Response(bytes(body)) : new Response("no", { status: 404 });
  };
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    const asked = seen.filter((each) => each === url).length;
    return options.script?.(url, asked) ?? answer(url);
  };
  const wait = async <T>(ms?: number, value?: T) => {
    waits.push(ms ?? 0);
    return value as T;
  };
  return { lib: library(fetchImpl as typeof fetch, options.now ?? Date.now, wait), seen, waits };
}

/** A plugin call's context over a temporary game: delivery copies into assets/free-assets/<job>/ as the host does. */
async function context(signal?: AbortSignal) {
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
      await cp(String(args.output), target, { recursive: true, errorOnExist: true, force: false });
      delivered.push(String(args.jobId));
      const names = await readdir(target, { recursive: true, withFileTypes: true });
      return names
        .filter((entry) => entry.isFile())
        .map((entry) => path.relative(game, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"));
    }
    throw new Error(`unexpected ${method}`);
  };
  return { ctx: { host, ...(signal ? { signal } : {}) }, game, storage, delivered };
}

/** Nothing reached the game and nothing stayed in the plugin's storage. */
async function assertUntouched(game: string, storage: string, delivered: string[]) {
  assert.deepEqual(delivered, []);
  assert.deepEqual(await readdir(game), []);
  const staging = await readdir(path.join(storage, "staging")).catch(() => []);
  assert.deepEqual(staging, [], "nothing stays in the plugin's storage");
}

const ids = (assets: Array<{ id: string }>) => assets.map((a) => a.id);

describe("free assets plugin: search", () => {
  it("finds the assets every word matches, the most downloaded first, of one kind or all", async () => {
    const { lib } = fakeLibrary();
    const crates = await searchTool(lib, { query: "wooden CRATE" });
    assert.deepEqual(ids(crates.assets), ["wooden_crate_02", "wooden_crate_01"]);
    assert.equal(crates.assets[0].license, "CC0");
    assert.equal(crates.assets[0].page, "https://polyhaven.com/a/wooden_crate_02");
    const all = await searchTool(lib, { query: "" });
    assert.deepEqual(ids(all.assets), [
      "metal_barrel",
      "wooden_crate_02",
      "rock_wall",
      "wooden_crate_01",
      "sunset_sky",
    ]);
    const textures = await searchTool(lib, { query: "", kind: "texture" });
    assert.deepEqual(ids(textures.assets), ["rock_wall"]);
  });

  it("keeps each list for a while, and asks once for searches made at the same time", async () => {
    const { lib, seen } = fakeLibrary();
    await Promise.all([
      searchTool(lib, { query: "crate", kind: "model" }),
      searchTool(lib, { query: "barrel", kind: "model" }),
    ]);
    await searchTool(lib, { query: "wood", kind: "model" });
    assert.equal(seen.filter((url) => url === `${API}/assets?t=models`).length, 1);
  });

  it("hands the panel a page of matches with their pictures as data URLs of the picture's own type", async () => {
    const { lib, seen } = fakeLibrary();
    const page = await browseAction(lib, { query: "crate" });
    assert.equal(page.total, 2);
    assert.equal(page.assets[0].thumb, `data:image/png;base64,${PNG.toString("base64")}`);
    assert.ok(seen.some((url) => url.startsWith("https://cdn.polyhaven.com/asset_img/thumbs/wooden_crate_02.png")));
  });

  it("shows no picture for an answer that is not one, and asks again next time instead of keeping the miss", async () => {
    let pictures = 0;
    const { lib } = fakeLibrary({
      script: (url) => {
        if (!url.startsWith("https://cdn.polyhaven.com/")) return undefined;
        pictures += 1;
        return new Response("<html>busy</html>");
      },
    });
    const page = await browseAction(lib, { query: "barrel" });
    assert.equal(page.assets[0].thumb, null);
    await browseAction(lib, { query: "barrel" });
    assert.equal(pictures, 2);
  });

  it("lets one search's cancel end only that search, not another sharing the same list", async () => {
    const controller = new AbortController();
    const { lib } = fakeLibrary({
      script: (url) => {
        if (url.endsWith("?t=models")) controller.abort();
        return undefined;
      },
    });
    const [cancelled, answered] = await Promise.allSettled([
      searchTool(lib, { query: "crate", kind: "model" }, controller.signal),
      searchTool(lib, { query: "crate", kind: "model" }),
    ]);
    assert.equal(cancelled.status === "rejected" && cancelled.reason.code, FreeAssetsFailure.Cancelled);
    assert.equal(answered.status === "fulfilled" && answered.value.total, 2);
  });

  it("gives one panel page one deadline: pictures are skipped once the search used the call's time", async () => {
    let clock = 0;
    const { lib, seen } = fakeLibrary({
      now: () => clock,
      script: (url) => {
        if (url.endsWith("?t=models")) clock += 200 * 1000;
        return undefined;
      },
    });
    const page = await browseAction(lib, { query: "crate", kind: "model" });
    assert.equal(page.total, 2);
    assert.deepEqual(
      page.assets.map((a: { thumb: unknown }) => a.thumb),
      [null, null],
    );
    assert.ok(!seen.some((url) => url.startsWith("https://cdn.polyhaven.com/")));
  });

  it("tries a busy library again after the wait it asks for, and answers", async () => {
    const { lib, seen, waits } = fakeLibrary({
      script: (url, asked) =>
        url.endsWith("?t=models") && asked === 1
          ? new Response("busy", { status: 503, headers: { "retry-after": "2" } })
          : undefined,
    });
    const found = await searchTool(lib, { query: "crate", kind: "model" });
    assert.equal(found.total, 2);
    assert.deepEqual(waits, [2000]);
    assert.equal(seen.filter((url) => url.endsWith("?t=models")).length, 2);
  });

  it("gives up on a library that stays busy after a few tries, with a typed refusal", async () => {
    const { lib, seen } = fakeLibrary({ script: () => new Response("down", { status: 502 }) });
    await assert.rejects(() => searchTool(lib, { query: "crate", kind: "model" }), {
      code: FreeAssetsFailure.LibraryError,
    });
    assert.equal(seen.length, 3);
  });

  it("refuses an answer it cannot read with a typed refusal, not a parse error", async () => {
    const { lib } = fakeLibrary({
      script: (url) => (url.endsWith("?t=models") ? new Response("{not json") : undefined),
    });
    await assert.rejects(() => searchTool(lib, { query: "crate", kind: "model" }), {
      code: FreeAssetsFailure.LibraryError,
    });
  });

  const badSearches: Array<[string, Record<string, unknown>, string]> = [
    ["an unknown kind", { query: "x", kind: "character" }, FreeAssetsFailure.BadKind],
    ["words that are not text", { query: 42 }, FreeAssetsFailure.BadQuery],
    ["a limit that is not a number", { query: "x", limit: "ten" }, FreeAssetsFailure.BadLimit],
    ["a limit of none", { query: "x", limit: 0 }, FreeAssetsFailure.BadLimit],
    ["a limit past the most", { query: "x", limit: 61 }, FreeAssetsFailure.BadLimit],
    ["a limit with a fraction", { query: "x", limit: 1.5 }, FreeAssetsFailure.BadLimit],
  ];
  for (const [what, args, code] of badSearches) {
    it(`refuses ${what} before asking the library`, async () => {
      const { lib, seen } = fakeLibrary();
      await assert.rejects(() => searchTool(lib, args), { code });
      assert.deepEqual(seen, []);
    });
  }

  const badPages: Array<[string, unknown]> = [
    ["a negative offset", -1],
    ["an offset with a fraction", 2.5],
    ["an offset past every match", 61],
    ["an offset that is not a number", "0; drop"],
  ];
  for (const [what, offset] of badPages) {
    it(`refuses a panel page at ${what} before asking the library`, async () => {
      const { lib, seen } = fakeLibrary();
      await assert.rejects(() => browseAction(lib, { query: "x", offset }), { code: FreeAssetsFailure.BadOffset });
      assert.deepEqual(seen, []);
    });
  }
});

describe("free assets plugin: add", () => {
  it("brings a model in with its parts from the download host, a licence naming its author and a provenance record", async () => {
    const { lib } = fakeLibrary();
    const { ctx, game, storage } = await context();
    const added = await lib.add(ctx, "wooden_crate_01", undefined);
    assert.equal(added.resolution, "1k");
    assert.equal(added.alreadyThere, false);
    assert.match(added.main, /^assets\/free-assets\/[0-9a-f-]{36}\/wooden_crate_01_1k\.gltf$/);
    const folder = path.join(game, path.dirname(added.main));
    assert.deepEqual((await readdir(folder, { recursive: true })).sort(), [
      "LICENSE.txt",
      "provenance.json",
      "textures",
      path.join("textures", "wooden_crate_01_diff_1k.jpg"),
      "wooden_crate_01.bin",
      "wooden_crate_01_1k.gltf",
    ]);
    const license = await readFile(path.join(folder, "LICENSE.txt"), "utf8");
    assert.match(license, /Author: Ann/);
    assert.match(license, /CC0 1\.0 Universal/);
    const record = JSON.parse(await readFile(path.join(folder, "provenance.json"), "utf8"));
    assert.equal(record.id, "wooden_crate_01");
    assert.equal(record.license, "CC0-1.0");
    const bin = record.files.find((file: { name: string }) => file.name === "wooden_crate_01.bin");
    assert.deepEqual(bin, { name: "wooden_crate_01.bin", url: BIN_URL, bytes: BIN.length, sha256: sha256(BIN) });
    assert.deepEqual(await readdir(path.join(storage, "staging")), [], "nothing stays in the plugin's storage");
  });

  it("brings a sky in as its .hdr and a texture as its JPEG maps", async () => {
    const { lib } = fakeLibrary();
    const { ctx } = await context();
    const sky = await lib.add(ctx, "sunset_sky", "1k");
    assert.match(sky.main, /\/sunset_sky_1k\.hdr$/);
    const rock = await lib.add(ctx, "rock_wall", "1k");
    assert.match(rock.main, /\/rock_wall_diff_1k\.jpg$/);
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
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "2k"), { code: FreeAssetsFailure.NoFiles });
  });

  it("brings an asset in once when the panel and an agent add it at the same time", async () => {
    const { lib, seen } = fakeLibrary();
    const { ctx, delivered } = await context();
    const [a, b] = await Promise.all([lib.add(ctx, "wooden_crate_01", "1k"), lib.add(ctx, "wooden_crate_01", "1k")]);
    assert.equal(a.main, b.main);
    assert.deepEqual([a.alreadyThere, b.alreadyThere].sort(), [false, true]);
    assert.equal(delivered.length, 1);
    assert.equal(seen.filter((url) => url === BIN_URL).length, 1);
  });

  it("ends a second Add of the same asset in its own time while the first still downloads", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocking = fakeLibrary({
      script: (url) => (url === DIFF_URL ? held.then(() => new Response(bytes(JPG))) : undefined),
    });
    const { ctx } = await context();
    const first = blocking.lib.add(ctx, "wooden_crate_01", "1k");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(() => blocking.lib.add(ctx, "wooden_crate_01", "1k", 5), { code: FreeAssetsFailure.TooSlow });
    release();
    assert.equal((await first).alreadyThere, false);
  });

  it("names a disk that refuses a file as a storage error, without downloading again", async () => {
    let storageRoot = "";
    const { lib, seen } = fakeLibrary({
      script: (url) => {
        if (url === BIN_URL) rmSync(path.join(storageRoot, "staging"), { recursive: true, force: true });
        return undefined;
      },
    });
    const { ctx, game, storage, delivered } = await context();
    storageRoot = storage;
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.StorageError });
    assert.equal(seen.filter((url) => url === BIN_URL).length, 1);
    await assertUntouched(game, storage, delivered);
  });

  it("clears a staging folder an Add killed long ago left behind, and keeps a fresh one", async () => {
    const { lib } = fakeLibrary();
    const { ctx, storage } = await context();
    const old = path.join(storage, "staging", "left-by-a-killed-add");
    const fresh = path.join(storage, "staging", "another-add-right-now");
    await mkdir(old, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await utimes(old, dayAgo, dayAgo);
    await lib.add(ctx, "wooden_crate_01", "1k");
    assert.deepEqual(await readdir(path.join(storage, "staging")), ["another-add-right-now"]);
  });

  it("answers an id the library does not have as not found, without trying again", async () => {
    const { lib, seen } = fakeLibrary();
    const { ctx, game, storage, delivered } = await context();
    await assert.rejects(() => lib.add(ctx, "no_such_asset", "1k"), { code: FreeAssetsFailure.NotFound });
    assert.equal(seen.length, 1);
    await assertUntouched(game, storage, delivered);
  });

  it("tries a dropped download again and delivers it whole", async () => {
    const { lib, seen } = fakeLibrary({
      script: (url, asked) => (url === BIN_URL && asked === 1 ? new Response("gateway", { status: 504 }) : undefined),
    });
    const { ctx } = await context();
    const added = await lib.add(ctx, "wooden_crate_01", "1k");
    assert.equal(added.alreadyThere, false);
    assert.equal(seen.filter((url) => url === BIN_URL).length, 2);
  });

  const corrupt: Array<[string, Script]> = [
    [
      "bytes that differ from the listing's md5",
      (url) => (url === BIN_URL ? new Response(bytes(Buffer.from([4, 3, 2, 1]))) : undefined),
    ],
    [
      "fewer bytes than the listing says",
      (url) => (url === BIN_URL ? new Response(bytes(Buffer.from([1, 2]))) : undefined),
    ],
    ["a page of HTML where a JPEG belongs", (url) => (url === DIFF_URL ? new Response("<html>") : undefined)],
    ["a glTF that is not glTF", (url) => (url === GLTF_URL ? new Response("<html>") : undefined)],
  ];
  for (const [what, script] of corrupt) {
    it(`refuses ${what}, leaving nothing in the game`, async () => {
      const files = structuredClone(crateFiles());
      // The listing's checks are of the served bytes, so a changed body is caught by its own kind's check.
      if (what.startsWith("a page") || what.startsWith("a glTF")) {
        const include = files.gltf["1k"].gltf.include as Includes;
        delete include["textures/wooden_crate_01_diff_1k.jpg"].md5;
        delete include["textures/wooden_crate_01_diff_1k.jpg"].size;
        delete (files.gltf["1k"].gltf as { md5?: string }).md5;
        delete (files.gltf["1k"].gltf as { size?: number }).size;
      }
      const { lib } = fakeLibrary({ files, script });
      const { ctx, game, storage, delivered } = await context();
      await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.Corrupt });
      await assertUntouched(game, storage, delivered);
    });
  }

  it("refuses a glTF whose parts the listing does not bring", async () => {
    const files = structuredClone(crateFiles());
    delete (files.gltf["1k"].gltf.include as Includes)["wooden_crate_01.bin"];
    const { lib } = fakeLibrary({ files });
    const { ctx, game, storage, delivered } = await context();
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.Corrupt });
    await assertUntouched(game, storage, delivered);
  });

  it("refuses an asset whose listed files together pass the most one Add takes, before downloading any", async () => {
    const huge = { url: `${DL}/Models/gltf/huge.bin`, size: 2 * 1024 * 1024 * 1024, md5: "0".repeat(32) };
    const { lib, seen } = fakeLibrary({ files: crateFiles({ "huge.bin": huge }) });
    const { ctx, game, storage, delivered } = await context();
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.TooLarge });
    assert.ok(!seen.some((url) => url.startsWith(DL)));
    await assertUntouched(game, storage, delivered);
  });

  const hostileFiles: Array<[string, string, string]> = [
    ["another host", "extra.bin", "https://evil.example/extra.bin"],
    ["a look-alike host", "extra.bin", "https://dl.polyhaven.org.evil.example/extra.bin"],
    ["plain http", "extra.bin", "http://dl.polyhaven.org/file/extra.bin"],
    ["a port", "extra.bin", "https://dl.polyhaven.org:8443/file/extra.bin"],
    ["a user name", "extra.bin", "https://user@dl.polyhaven.org/file/extra.bin"],
    ["a password", "extra.bin", "https://:secret@dl.polyhaven.org/file/extra.bin"],
    ["a file: address", "extra.bin", "file:///etc/passwd"],
    ["not an address", "extra.bin", "not a url"],
    ["a name climbing out", "../../outside.bin", `${DL}/x.bin`],
    ["an absolute name", "/abs.bin", `${DL}/x.bin`],
    ["a drive name", "C:/x.bin", `${DL}/x.bin`],
    ["a backslash name", "a\\..\\b.bin", `${DL}/x.bin`],
    ["a dot part", "a/./b.bin", `${DL}/x.bin`],
    ["a Windows device name", "textures/CON.jpg", `${DL}/x.jpg`],
    ["a name ending in a dot", "textures/x.jpg.", `${DL}/x.jpg`],
    ["a kind of file Genex does not take", "scripts/run.gd", `${DL}/run.gd`],
    ["an executable", "setup.exe", `${DL}/setup.exe`],
    ["a second name differing only in case", "Wooden_Crate_01.bin", `${DL}/x.bin`],
    ["a name too long for Windows", `${"a".repeat(60)}/${"b".repeat(60)}/${"c".repeat(60)}.bin`, `${DL}/x.bin`],
  ];
  for (const [what, name, url] of hostileFiles) {
    it(`refuses a listed file with ${what}, fetching and delivering nothing`, async () => {
      const { lib, seen } = fakeLibrary({ files: crateFiles({ [name]: { url } }) });
      const { ctx, game, storage, delivered } = await context();
      await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.Refused });
      assert.ok(!seen.some((each) => each.startsWith(DL) || !each.startsWith(API)), "no file was fetched");
      await assertUntouched(game, storage, delivered);
    });
  }

  const hostile: Array<[string, unknown, unknown, string]> = [
    ["a climbing id", "../etc", undefined, FreeAssetsFailure.BadId],
    ["an id with a slash", "a/b", undefined, FreeAssetsFailure.BadId],
    ["an id with a query", "crate?x=1", undefined, FreeAssetsFailure.BadId],
    ["an empty id", "", undefined, FreeAssetsFailure.BadId],
    ["an id that is not text", 42, undefined, FreeAssetsFailure.BadId],
    ["an unknown resolution", "wooden_crate_01", "8k", FreeAssetsFailure.BadResolution],
    ["a resolution that is a path", "wooden_crate_01", "../1k", FreeAssetsFailure.BadResolution],
  ];
  for (const [name, id, resolution, code] of hostile) {
    it(`refuses ${name} before asking the library or touching the game`, async () => {
      const { lib, seen } = fakeLibrary();
      const { ctx, game, storage, delivered } = await context();
      await assert.rejects(() => lib.add(ctx, id, resolution), { code });
      assert.deepEqual(seen, []);
      await assertUntouched(game, storage, delivered);
    });
  }

  it("stops when the call is cancelled, leaving nothing in the game", async () => {
    const controller = new AbortController();
    const { lib } = fakeLibrary({
      script: (url) => {
        if (url === BIN_URL) controller.abort();
        return undefined;
      },
    });
    const { ctx, game, storage, delivered } = await context(controller.signal);
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.Cancelled });
    await assertUntouched(game, storage, delivered);
  });

  it("refuses an Add whose time ran out before its downloads, leaving nothing in the game", async () => {
    let clock = 0;
    const { lib } = fakeLibrary({
      now: () => clock,
      script: (url) => {
        if (url.startsWith(`${API}/files/`)) clock += 10 * 60 * 1000;
        return undefined;
      },
    });
    const { ctx, game, storage, delivered } = await context();
    await assert.rejects(() => lib.add(ctx, "wooden_crate_01", "1k"), { code: FreeAssetsFailure.TooSlow });
    await assertUntouched(game, storage, delivered);
  });
});
