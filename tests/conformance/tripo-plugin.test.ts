/**
 * The bundled Tripo 3D plugin's backend: its API calls take the unlocked key, create a task, poll it
 * to its end and deliver one GLB with provenance, downloaded without the key and only from Tripo's
 * storage host; they refuse without a key or with bad arguments before any request, and a failed
 * task or a foreign download host delivers nothing and names the task. The browser way imports only
 * a fresh model file that really sits in Downloads (hostile names and links are refused).
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  connect,
  fetchTask,
  importDownload,
  recentDownloads,
  review,
  rig,
  textToModel,
} from "../../src/plugins/tripo/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const realFetch = globalThis.fetch;
const GLB = Buffer.concat([Buffer.from("glTF", "latin1"), Buffer.from([2, 0, 0, 0, 1, 2, 3, 4])]);
const HOURS_3_MS = 3 * 60 * 60 * 1000;
const TASK = "123e4567-e89b-42d3-a456-426614174000";
const RIG_TASK = "223e4567-e89b-42d3-a456-426614174001";
const STORAGE = "https://tripo-data.rg1.data.tripo3d.com/tcli_x/output/model_pbr.glb?auth_key=signed";
const KEY = "tripo_test_key_0123456789";
/** Waits short enough for a test, with a deadline the tests never reach unless they mean to. */
const WAITS = { first: 0, poll: 1, deadline: 2000, download: 5000 };

type Request = { url: string; init: RequestInit };
type Script = { statuses?: string[]; modelUrl?: string; task?: Record<string, unknown>; create?: unknown };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** One poll's answer: the next of `statuses` (the last one repeats), with the model once it succeeded. */
function pollAnswer(script: Script, statuses: string[]) {
  const status = statuses.length > 1 ? statuses.shift() : statuses[0];
  const output = status === "success" ? { model_url: script.modelUrl ?? STORAGE } : undefined;
  return json({ code: 0, data: { task_id: TASK, type: "text_to_model", status, output, ...script.task } });
}

/** A fake Tripo: creates a task, answers `statuses` in turn on each poll, serves the model; records every request. */
function fakeTripo(script: Script = {}): Request[] {
  const seen: Request[] = [];
  const statuses = [...(script.statuses ?? ["queued", "running", "success"])];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const href = String(url);
    seen.push({ url: href, init });
    const creates = href.includes("/v3/generation/") || href.includes("/v3/animations/");
    if (creates)
      return json(script.create ?? { code: 0, data: { task_id: href.includes("animations") ? RIG_TASK : TASK } });
    if (href.includes("/v3/tasks/")) return pollAnswer(script, statuses);
    if (href.startsWith("https://")) return new Response(GLB);
    return json({ code: 2, message: "Authentication required" }, 401);
  }) as typeof fetch;
  return seen;
}

/** A plain fake fetch answering `status` to every request. */
function fakeStatus(status: number, body: unknown = { code: 0, data: {} }): Request[] {
  const seen: Request[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return json(body, status);
  }) as typeof fetch;
  return seen;
}

/** A plugin context whose deliver copies the staging folder aside, so a test can read what arrived. */
async function context(unlocked: string | null) {
  let key = unlocked;
  const root = await tmpDir("studio-tripo-");
  const delivered: Record<string, Buffer> = {};
  const calls: string[] = [];
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string; token?: string }) => {
      calls.push(method);
      if (method === "credentials.session") return key;
      if (method === "credentials.write") {
        key = args?.token ?? null;
        return undefined;
      }
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) {
        for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
        return Object.keys(delivered).map((name) => `assets/${name}`);
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { root, ctx, delivered, calls };
}

const header = (request: Request, name: string) => (request.init.headers as Record<string, string> | undefined)?.[name];

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the Tripo plugin through the API", () => {
  it("makes a model from text, polls it to success and delivers the GLB with provenance", async () => {
    const seen = fakeTripo();
    const { ctx, delivered } = await context(KEY);
    const answer = await textToModel({ prompt: "a wooden chest", name: "chest.glb" }, ctx, WAITS);
    assert.equal(answer.task, TASK);
    assert.equal(seen[0].url, "https://openapi.tripo3d.ai/v3/generation/text-to-model");
    assert.equal(seen[0].init.method, "POST");
    assert.equal(header(seen[0], "authorization"), `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
      prompt: "a wooden chest",
      model: "v3.1-20260211",
      texture: true,
      pbr: true,
    });
    const polls = seen.filter((r) => r.url === `https://openapi.tripo3d.ai/v3/tasks/${TASK}`);
    assert.equal(polls.length, 3);
    const download = seen.at(-1);
    assert.equal(download?.url, STORAGE);
    assert.equal(header(download as Request, "authorization"), undefined);
    assert.deepEqual(delivered["chest.glb"], GLB);
    const provenance = JSON.parse(delivered["provenance.json"].toString("utf8"));
    assert.equal(provenance.prompt, "a wooden chest");
    assert.equal(provenance.task, TASK);
    assert.equal(provenance.model, "v3.1-20260211");
    assert.match(provenance.sha256, /^[0-9a-f]{64}$/);
    assert.match(provenance.terms, /Terms of Service/);
    assert.ok(!JSON.stringify(provenance).includes("auth_key"));
  });

  it("brings in an earlier task's model without creating a new one", async () => {
    const seen = fakeTripo({ statuses: ["running", "success"] });
    const { ctx, delivered } = await context(KEY);
    const answer = await fetchTask({ task: TASK, name: "chest.glb", prompt: "a chest" }, ctx, WAITS);
    assert.equal(answer.task, TASK);
    assert.ok(seen.every((r) => (r.init.method ?? "GET") === "GET"));
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.equal(JSON.parse(delivered["provenance.json"].toString()).prompt, "a chest");
  });

  it("asks for an untextured mesh with PBR off too", async () => {
    const seen = fakeTripo();
    const { ctx } = await context(KEY);
    await textToModel({ prompt: "a rock", name: "rock.glb", texture: false }, ctx, WAITS);
    const body = JSON.parse(String(seen[0].init.body));
    assert.equal(body.texture, false);
    assert.equal(body.pbr, false);
  });

  it("rigs an earlier task by its id", async () => {
    const seen = fakeTripo({ statuses: ["success"] });
    const { ctx, delivered } = await context(KEY);
    await rig({ task: TASK, name: "knight_rigged.glb" }, ctx, WAITS);
    assert.equal(seen[0].url, "https://openapi.tripo3d.ai/v3/animations/rig");
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
      input: TASK,
      model: "v3.0-20260909",
      rig_type: "biped",
      out_format: "glb",
    });
    assert.ok(delivered["knight_rigged.glb"]);
  });
});

describe("the Tripo plugin's refusals", () => {
  const refusals: Array<[string, () => Promise<unknown>, string]> = [
    ["no key", async () => textToModel({ prompt: "a", name: "a.glb" }, (await context(null)).ctx, WAITS), "no-key"],
    [
      "a path as name",
      async () => textToModel({ prompt: "a", name: "../a.glb" }, (await context(KEY)).ctx, WAITS),
      "bad-name",
    ],
    [
      "a name that is not a GLB",
      async () => textToModel({ prompt: "a", name: "a.fbx" }, (await context(KEY)).ctx, WAITS),
      "bad-name",
    ],
    [
      "an empty prompt",
      async () => textToModel({ prompt: "  ", name: "a.glb" }, (await context(KEY)).ctx, WAITS),
      "bad-args",
    ],
    [
      "too long a prompt",
      async () => textToModel({ prompt: "x".repeat(1025), name: "a.glb" }, (await context(KEY)).ctx, WAITS),
      "bad-args",
    ],
    [
      "a rig input that is a URL",
      async () => rig({ task: "https://example.com/m.glb", name: "a.glb" }, (await context(KEY)).ctx, WAITS),
      "bad-task",
    ],
    [
      "an unknown rig type",
      async () => rig({ task: TASK, name: "a.glb", rigType: "dragon" }, (await context(KEY)).ctx, WAITS),
      "bad-args",
    ],
  ];
  for (const [what, run, code] of refusals) {
    it(`refuses ${what} before any request`, async () => {
      const seen = fakeTripo();
      await assert.rejects(run(), (error: { code?: string }) => error.code === code);
      assert.equal(seen.length, 0);
    });
  }

  const undelivered: Array<[string, Script, string]> = [
    ["a download URL on another host", { modelUrl: "https://cdn.tripo3d.example/output/model.glb" }, "not-tripo-host"],
    ["a download URL over plain http", { modelUrl: "http://tripo-data.rg1.data.tripo3d.com/m.glb" }, "not-tripo-host"],
    [
      "a look-alike download host",
      { modelUrl: "https://tripo-data.rg1.data.tripo3d.com.evil.example/m.glb" },
      "not-tripo-host",
    ],
    [
      "a failed task",
      { statuses: ["running", "failed"], task: { error_code: 2018, error_message: "timeout" } },
      "task-failed",
    ],
    ["a cancelled task", { statuses: ["cancelled"] }, "task-failed"],
    ["a task whose files expired", { statuses: ["success"], task: { files_expired: true } }, "expired"],
    ["a task still running at the deadline", { statuses: ["running"] }, "still-running"],
  ];
  for (const [what, script, code] of undelivered) {
    it(`delivers nothing for ${what} and names the task`, async () => {
      const seen = fakeTripo(script);
      const { ctx, delivered } = await context(KEY);
      const waits = code === "still-running" ? { ...WAITS, deadline: 20 } : WAITS;
      await assert.rejects(
        textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, waits),
        (error: { code?: string; message: string; task?: string }) =>
          error.code === code && error.task === TASK && error.message.includes(TASK),
      );
      assert.deepEqual(delivered, {});
      assert.ok(!seen.some((r) => r.url.includes("cdn.tripo3d.example") || r.url.includes(".evil.example")));
    });
  }

  it("refuses a create answer without a task id", async () => {
    const seen = fakeTripo({ create: { code: 0, data: { task_id: "../account/balance" } } });
    const { ctx } = await context(KEY);
    await assert.rejects(textToModel({ prompt: "a", name: "a.glb" }, ctx, WAITS), (e: { code?: string }) => {
      return e.code === "api-error";
    });
    assert.equal(seen.length, 1);
  });

  it("says when the account has too little balance", async () => {
    fakeStatus(403, { code: 2010, status: "error", message: "Insufficient balance" });
    const { ctx } = await context(KEY);
    await assert.rejects(
      textToModel({ prompt: "a", name: "a.glb" }, ctx, WAITS),
      (e: { code?: string }) => e.code === "no-balance",
    );
  });
});

describe("the Tripo plugin's API key", () => {
  it("keeps a key only once Tripo accepts it", async () => {
    const refusedFetch = fakeStatus(401, { code: 2, message: "Authentication required" });
    const refused = await context(null);
    await assert.rejects(connect({ key: "tripo_refused_key_0123456789" }, refused.ctx), /refused/);
    assert.equal(refusedFetch[0].url, "https://openapi.tripo3d.ai/v3/account/balance");
    assert.ok(!refused.calls.includes("credentials.write"));
    fakeStatus(200, { code: 0, data: { balance: 100 } });
    const accepted = await context(null);
    assert.deepEqual(await connect({ key: "tripo_good_key_0123456789" }, accepted.ctx), { connected: true });
    assert.ok(accepted.calls.includes("credentials.write"));
  });

  it("saves nothing when Tripo answers an error other than a refusal", async () => {
    fakeStatus(500, { code: 1000 });
    const { ctx, calls } = await context(null);
    await assert.rejects(connect({ key: "tripo_good_key_0123456789" }, ctx), (e: { code?: string }) => {
      return e.code === "api-error";
    });
    assert.ok(!calls.includes("credentials.write"));
  });

  it("shows the key masked in Save's dialog, never whole", () => {
    const shown = review("connect", { key: "tsk_secretpart_0123456789" });
    assert.equal(shown.detail, "Key: tsk…6789");
    assert.ok(!JSON.stringify(shown).includes("secretpart"));
  });
});

describe("the Tripo plugin through the browser's Downloads", () => {
  /** A home folder with a Downloads folder holding `files` (name → age in ms). */
  async function home(files: Record<string, number>) {
    const dir = await tmpDir("studio-tripo-home-");
    const downloads = path.join(dir, "Downloads");
    await mkdir(downloads);
    for (const [name, age] of Object.entries(files)) {
      const file = path.join(downloads, name);
      await writeFile(file, GLB);
      const when = new Date(Date.now() - age);
      await utimes(file, when, when);
    }
    return dir;
  }

  it("lists only fresh model files, newest first", async () => {
    const dir = await home({ "old.glb": HOURS_3_MS, "fresh.glb": 1000, "notes.txt": 0, "song.mp3": 0, "newer.fbx": 0 });
    const listed = (await recentDownloads(dir)).map((f: { file: string }) => f.file);
    assert.deepEqual(listed, ["newer.fbx", "fresh.glb"]);
  });

  it("imports a fresh file under the game's name, with provenance", async () => {
    const dir = await home({ "tripo_pbr_model_abc.glb": 1000 });
    const { ctx, delivered } = await context(null);
    await importDownload({ file: "tripo_pbr_model_abc.glb", name: "chest", prompt: "a chest" }, ctx, dir);
    assert.deepEqual(delivered["chest.glb"], GLB);
    const provenance = JSON.parse(delivered["provenance.json"].toString());
    assert.match(provenance.source, /Tripo Studio/);
    assert.match(provenance.terms, /non-commercial/);
  });

  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["a path out of Downloads", { file: "../secret.glb", name: "a" }, "bad-file"],
    ["a Windows path out of Downloads", { file: "..\\secret.glb", name: "a" }, "bad-file"],
    ["a file that is not a model", { file: "notes.txt", name: "a" }, "bad-file"],
    ["an old file", { file: "old.glb", name: "a" }, "stale"],
    ["a missing file", { file: "nothing.glb", name: "a" }, "not-found"],
    ["a game name with a folder", { file: "fresh.glb", name: "../x" }, "bad-name"],
    ["a GLB that is not one", { file: "page.glb", name: "a" }, "not-glb"],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} and delivers nothing`, async () => {
      const dir = await home({ "old.glb": HOURS_3_MS, "fresh.glb": 1000, "notes.txt": 0 });
      await writeFile(path.join(dir, "secret.glb"), GLB);
      await writeFile(path.join(dir, "Downloads", "page.glb"), "<html></html>");
      const { ctx, delivered } = await context(null);
      await assert.rejects(importDownload(args, ctx, dir), (error: { code?: string }) => error.code === code);
      assert.deepEqual(delivered, {});
    });
  }

  it("refuses a link in Downloads that points elsewhere", {
    skip: process.platform === "win32" && "symlinks need privilege on Windows",
  }, async () => {
    const dir = await home({});
    const outside = path.join(dir, "outside.glb");
    await writeFile(outside, GLB);
    await symlink(outside, path.join(dir, "Downloads", "link.glb"));
    const { ctx, delivered } = await context(null);
    await assert.rejects(importDownload({ file: "link.glb", name: "a" }, ctx, dir));
    assert.deepEqual(delivered, {});
  });
});
