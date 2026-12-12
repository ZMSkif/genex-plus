/**
 * The Hunyuan 3D (web studio) plugin's fetch-model: it takes a file only from the studio's own
 * storage host, under one plain name of a known kind, checks the bytes are that kind of file,
 * tries a busy or cut-short download again within its time, and delivers the file with a
 * provenance.json (size, sha256, the address without its query) into the game. A hostile address,
 * name or argument is refused before any request, and nothing of a refused download reaches the
 * game or stays in the plugin's storage. A fake storage host answers; nothing reaches the network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { cp, mkdir, readdir, readFile, utimes } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fetchModel, HunyuanFailure } from "../../src/plugins/hunyuan-web/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const HOST = "https://hy-3d-studio-pre-sg-1258344703.cos.ap-singapore.myqcloud.com";
const GLB_URL = `${HOST}/works/abc/model.glb?q-sign-time=1&q-signature=secret`;

/** A GLB as glTF 2 writes it: magic, version 2, and its own length in the header. */
function glb(bodyBytes = 8, version = 2, declared?: number) {
  const bytes = Buffer.alloc(12 + bodyBytes);
  bytes.write("glTF", 0, "latin1");
  bytes.writeUInt32LE(version, 4);
  bytes.writeUInt32LE(declared ?? bytes.length, 8);
  return bytes;
}
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const FBX = Buffer.concat([Buffer.from("Kaydara FBX Binary  \0", "latin1"), Buffer.alloc(16)]);
const HTML = Buffer.from("<!doctype html><title>Access denied</title>");

/** Bytes as a fetch body takes them. */
const bytes = (buffer: Buffer) => new Uint8Array(buffer);

type Answer = (url: string, asked: number) => Response;

/** A fake storage host recording every address asked, and the pauses between tries. */
function fakeStorage(answer: Answer = () => new Response(bytes(glb()))) {
  const seen: string[] = [];
  const waits: number[] = [];
  const fetchImpl = async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    return answer(url, seen.length);
  };
  const io = {
    fetch: fetchImpl as typeof fetch,
    now: () => Date.parse("2026-12-12T10:00:00Z"),
    wait: async <T>(ms?: number, value?: T) => {
      waits.push(ms ?? 0);
      return value as T;
    },
  };
  return { io, seen, waits };
}

/** A call's context over a temporary game: delivery copies into assets/hunyuan-web/<job>/ as the host does. */
async function context(signal?: AbortSignal) {
  const root = await tmpDir("studio-hunyuan-");
  const storage = path.join(root, "storage");
  const game = path.join(root, "game");
  await mkdir(storage, { recursive: true });
  await mkdir(game, { recursive: true });
  const delivered: string[] = [];
  const host = async (method: string, args: Record<string, unknown> = {}) => {
    if (method === "storage.root") return storage;
    if (method === "assets.deliver") {
      const target = path.join(game, "assets", "hunyuan-web", String(args.jobId));
      await cp(String(args.output), target, { recursive: true });
      delivered.push(String(args.jobId));
      return (await readdir(target)).map((name) => `assets/hunyuan-web/${args.jobId}/${name}`);
    }
    throw new Error(`unexpected ${method}`);
  };
  return { ctx: { host, ...(signal ? { signal } : {}) }, game, storage, delivered };
}

/** Nothing reached the game and nothing stayed in the plugin's storage. */
async function assertUntouched(game: string, storage: string, delivered: string[]) {
  assert.deepEqual(delivered, []);
  assert.deepEqual(await readdir(game), []);
  assert.deepEqual(await readdir(path.join(storage, "staging")).catch(() => []), []);
}

const GOOD = { url: GLB_URL, name: "knight.glb", worksId: "w_123", stage: "texture", prompt: "a knight" };

describe("hunyuan-web fetch-model", () => {
  it("delivers the file with a provenance record of its size, sha256 and address without the query", async () => {
    const body = glb(20);
    const { io, seen } = fakeStorage(
      () => new Response(bytes(body), { headers: { "content-length": String(body.length) } }),
    );
    const { ctx, game } = await context();
    const done = await fetchModel({ ...GOOD, modelVersion: "v3.1" }, ctx, io);
    assert.equal(seen.length, 1);
    assert.equal(done.bytes, body.length);
    assert.equal(done.sha256, createHash("sha256").update(body).digest("hex"));
    const record = JSON.parse(await readFile(path.join(game, path.dirname(done.files[0]), "provenance.json"), "utf8"));
    assert.equal(record.url, `${HOST}/works/abc/model.glb`, "the signed query stays out of the game");
    assert.equal(record.sha256, done.sha256);
    assert.equal(record.worksId, "w_123");
    assert.equal(record.stage, "texture");
    assert.equal(record.fetchedAt, "2026-12-12T10:00:00.000Z");
    const model = done.files.find((file: string) => file.endsWith("/knight.glb"));
    assert.deepEqual(await readFile(path.join(game, model)), body);
  });

  it("files a work with no stage named as other", async () => {
    const { io } = fakeStorage();
    const { ctx, game } = await context();
    const done = await fetchModel({ url: GLB_URL, name: "a.glb", worksId: "w" }, ctx, io);
    const record = JSON.parse(await readFile(path.join(game, path.dirname(done.files[0]), "provenance.json"), "utf8"));
    assert.equal(record.stage, "other");
  });

  it("tries a busy storage host again after the wait it asks for", async () => {
    const { io, seen, waits } = fakeStorage((_url, asked) =>
      asked === 1
        ? new Response("slow down", { status: 503, headers: { "retry-after": "3" } })
        : new Response(bytes(glb())),
    );
    const { ctx } = await context();
    await fetchModel(GOOD, ctx, io);
    assert.equal(seen.length, 2);
    assert.deepEqual(waits, [3000]);
  });

  it("tries a download cut short again and keeps only the whole file", async () => {
    const whole = glb(40);
    const { io, seen } = fakeStorage((_url, asked) =>
      asked === 1
        ? new Response(bytes(whole.subarray(0, 10)), { headers: { "content-length": String(whole.length) } })
        : new Response(bytes(whole)),
    );
    const { ctx } = await context();
    const done = await fetchModel(GOOD, ctx, io);
    assert.equal(seen.length, 2);
    assert.equal(done.bytes, whole.length);
  });

  it("takes a compressed answer whole, whose declared length is of the compressed bytes", async () => {
    const body = glb(40);
    const { io, seen } = fakeStorage(
      () => new Response(bytes(body), { headers: { "content-encoding": "gzip", "content-length": "17" } }),
    );
    const { ctx } = await context();
    const done = await fetchModel(GOOD, ctx, io);
    assert.equal(seen.length, 1);
    assert.equal(done.bytes, body.length);
  });

  it("names a disk that refuses the file as a storage error, without downloading again", async () => {
    let storageRoot = "";
    const { io, seen } = fakeStorage(() => {
      rmSync(path.join(storageRoot, "staging"), { recursive: true, force: true });
      return new Response(bytes(glb()));
    });
    const { ctx, game, storage, delivered } = await context();
    storageRoot = storage;
    await assert.rejects(() => fetchModel(GOOD, ctx, io), { code: HunyuanFailure.StorageError });
    assert.equal(seen.length, 1);
    await assertUntouched(game, storage, delivered);
  });

  it("clears a staging folder a killed call left long ago, and keeps a fresh one", async () => {
    const { io } = fakeStorage();
    const { ctx, storage } = await context();
    const old = path.join(storage, "staging", "left-by-a-killed-call");
    const fresh = path.join(storage, "staging", "another-call-right-now");
    await mkdir(old, { recursive: true });
    await mkdir(fresh, { recursive: true });
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    await utimes(old, dayAgo, dayAgo);
    await fetchModel(GOOD, ctx, io);
    assert.deepEqual(await readdir(path.join(storage, "staging")), ["another-call-right-now"]);
  });

  it("does not try a refused link again: it tells the agent to read the works list for a fresh one", async () => {
    const { io, seen } = fakeStorage(() => new Response("expired", { status: 403 }));
    const { ctx, game, storage, delivered } = await context();
    await assert.rejects(() => fetchModel(GOOD, ctx, io), { code: HunyuanFailure.DownloadFailed });
    assert.equal(seen.length, 1);
    await assertUntouched(game, storage, delivered);
  });

  const wrongBytes: Array<[string, string, Buffer, string]> = [
    ["a page of HTML saved as a GLB", "a.glb", HTML, HunyuanFailure.NotGlb],
    ["a glTF 1 binary", "a.glb", glb(8, 1), HunyuanFailure.NotGlb],
    ["a GLB whose header names another length", "a.glb", glb(8, 2, 999), HunyuanFailure.NotGlb],
    ["a page of HTML saved as an FBX", "a.fbx", HTML, HunyuanFailure.WrongContent],
    ["a page of HTML saved as a PNG", "a.png", HTML, HunyuanFailure.WrongContent],
    ["a PNG saved as a JPEG", "a.jpg", PNG, HunyuanFailure.WrongContent],
    ["a page of HTML saved as an OBJ", "a.obj", HTML, HunyuanFailure.WrongContent],
  ];
  for (const [what, name, body, code] of wrongBytes) {
    it(`refuses ${what}, leaving nothing in the game`, async () => {
      const { io } = fakeStorage(() => new Response(bytes(body)));
      const { ctx, game, storage, delivered } = await context();
      await assert.rejects(() => fetchModel({ ...GOOD, name }, ctx, io), { code });
      await assertUntouched(game, storage, delivered);
    });
  }

  it("takes an FBX, a PNG and a JPEG that are what their names say", async () => {
    const bodies: Record<string, Buffer> = {
      "a.fbx": FBX,
      "a.png": PNG,
      "a.jpg": Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
      "a.obj": Buffer.from("# made by HY 3D\nv 0 0 0\n"),
    };
    for (const [name, body] of Object.entries(bodies)) {
      const { io } = fakeStorage(() => new Response(bytes(body)));
      const { ctx } = await context();
      const done = await fetchModel({ ...GOOD, name }, ctx, io);
      assert.equal(done.bytes, body.length, name);
    }
  });

  it("refuses a file larger than it takes, by its declared length or as it streams", async () => {
    const declared = fakeStorage(
      () => new Response(bytes(glb()), { headers: { "content-length": String(400 * 1024 * 1024) } }),
    );
    const one = await context();
    await assert.rejects(() => fetchModel(GOOD, one.ctx, declared.io), { code: HunyuanFailure.TooLarge });
    await assertUntouched(one.game, one.storage, one.delivered);
  });

  it("stops when the call is cancelled, leaving nothing in the game", async () => {
    const controller = new AbortController();
    const { io } = fakeStorage(() => {
      controller.abort();
      return new Response(bytes(glb()));
    });
    const { ctx, game, storage, delivered } = await context(controller.signal);
    await assert.rejects(() => fetchModel(GOOD, ctx, io), { code: HunyuanFailure.Cancelled });
    await assertUntouched(game, storage, delivered);
  });

  const hostile: Array<[string, Record<string, unknown> | null, string]> = [
    ["no arguments", null, HunyuanFailure.BadUrl],
    ["an address that is not one", { ...GOOD, url: "model.glb" }, HunyuanFailure.BadUrl],
    ["plain http", { ...GOOD, url: GLB_URL.replace("https:", "http:") }, HunyuanFailure.NotStudioHost],
    ["another host", { ...GOOD, url: "https://evil.example/model.glb" }, HunyuanFailure.NotStudioHost],
    ["a look-alike host", { ...GOOD, url: `${HOST}.evil.example/model.glb` }, HunyuanFailure.NotStudioHost],
    ["a port", { ...GOOD, url: `${HOST}:8443/model.glb` }, HunyuanFailure.NotStudioHost],
    ["a user name", { ...GOOD, url: GLB_URL.replace("https://", "https://user@") }, HunyuanFailure.NotStudioHost],
    ["a file: address", { ...GOOD, url: "file:///C:/Windows/win.ini" }, HunyuanFailure.NotStudioHost],
    ["a name climbing out", { ...GOOD, name: "../knight.glb" }, HunyuanFailure.BadName],
    ["a name with a folder", { ...GOOD, name: "a/knight.glb" }, HunyuanFailure.BadName],
    ["a Windows device name", { ...GOOD, name: "con.glb" }, HunyuanFailure.BadName],
    ["another Windows device name", { ...GOOD, name: "COM1.png" }, HunyuanFailure.BadName],
    ["an unknown kind of file", { ...GOOD, name: "run.exe" }, HunyuanFailure.BadName],
    ["the provenance record's own name", { ...GOOD, name: "provenance.json" }, HunyuanFailure.BadName],
    ["a name that is not text", { ...GOOD, name: 7 }, HunyuanFailure.BadName],
    ["a works id with a path", { ...GOOD, worksId: "../w" }, HunyuanFailure.BadWorksId],
    ["an unknown stage", { ...GOOD, stage: "textured" }, HunyuanFailure.BadStage],
    ["a prompt that is not text", { ...GOOD, prompt: { text: "x" } }, HunyuanFailure.BadText],
    ["a model version that is not text", { ...GOOD, modelVersion: 3.1 }, HunyuanFailure.BadText],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} before any request, touching nothing`, async () => {
      const { io, seen } = fakeStorage();
      const { ctx, game, storage, delivered } = await context();
      await assert.rejects(() => fetchModel(args, ctx, io), { code });
      assert.deepEqual(seen, []);
      await assertUntouched(game, storage, delivered);
    });
  }
});
