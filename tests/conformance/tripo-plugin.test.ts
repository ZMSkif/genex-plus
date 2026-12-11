/**
 * The bundled Tripo 3D plugin's backend: its API calls take the unlocked key, create a task, poll it
 * to its end and deliver one GLB with provenance, downloaded without the key and only from Tripo's
 * storage hosts; they refuse without a key or with bad arguments before any request, and a failed
 * task or a foreign download host delivers nothing and names the task. Reads ride out Tripo's rate
 * limits and server errors within one deadline; a create is never sent twice unless Tripo refused it.
 * The browser way imports only a fresh model file that really sits in Downloads (hostile names and
 * links are refused).
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  balance,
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
/** A well-formed GLB of 12 bytes: magic, version 2, total length 12. */
const GLB = Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
const HOURS_3_MS = 3 * 60 * 60 * 1000;
const TASK = "123e4567-e89b-42d3-a456-426614174000";
const RIG_TASK = "223e4567-e89b-42d3-a456-426614174001";
const STORAGE = "https://tripo-data.rg1.data.tripo3d.com/tcli_x/output/model_pbr.glb?auth_key=signed";
const CDN = "https://cdn.tripo3d.ai/output/model_pbr.glb?auth_key=fresh";
const KEY = "tripo_test_key_0123456789";
const API = "https://openapi.tripo3d.ai/v3";

type Request = { url: string; init: RequestInit };
type Answer = Response | (() => Response);
type Script = {
  statuses?: string[];
  modelUrl?: string;
  /** Each success poll takes the next of these as its model URL (the last one repeats). */
  modelUrls?: string[];
  task?: Record<string, unknown>;
  create?: unknown;
  /** Answers served to the first creates, before the ordinary one. */
  creates?: Answer[];
  /** Answers served to the first polls, before the ordinary ones. */
  polls?: Answer[];
  /** Answers served to the first downloads, before the GLB. */
  downloads?: Answer[];
};

/** A clock that never waits: every sleep moves it forward. */
function fakeClock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return {
    sleeps,
    timing: {
      first: 5000,
      poll: 5000,
      budget: 500_000,
      reserve: 150_000,
      request: 30_000,
      retryBase: 1000,
      maxRetryWait: 30_000,
      now: () => now,
      sleep: async (ms: number): Promise<undefined> => {
        sleeps.push(ms);
        now += ms;
        return undefined;
      },
    },
  };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const glb = (body: Uint8Array = GLB, headers: Record<string, string> = {}) =>
  new Response(Buffer.from(body), { headers: { "content-type": "model/gltf-binary", ...headers } });
const answer = (a: Answer) => (typeof a === "function" ? a() : a);

/** One poll's answer: the next of `statuses` (the last one repeats), with the model once it succeeded. */
function pollAnswer(script: Script, statuses: string[], urls: string[]) {
  const status = statuses.length > 1 ? statuses.shift() : statuses[0];
  const url = urls.length > 1 ? urls.shift() : urls[0];
  const output = status === "success" ? { model_url: url } : undefined;
  return json({ code: 0, data: { task_id: TASK, type: "text_to_model", status, output, ...script.task } });
}

/** The next scripted answer of `queue`, else the ordinary one. */
const next = (queue: Answer[], ordinary: () => Response) => {
  const early = queue.shift();
  return early ? answer(early) : ordinary();
};

/** A fake Tripo: creates a task, answers `statuses` in turn on each poll, serves the model; records every request. */
function fakeTripo(script: Script = {}): Request[] {
  const seen: Request[] = [];
  const statuses = [...(script.statuses ?? ["queued", "running", "success"])];
  const urls = [...(script.modelUrls ?? [script.modelUrl ?? STORAGE])];
  const creates = [...(script.creates ?? [])];
  const polls = [...(script.polls ?? [])];
  const downloads = [...(script.downloads ?? [])];
  const created = (href: string) =>
    json(script.create ?? { code: 0, data: { task_id: href.includes("animations") ? RIG_TASK : TASK } });
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const href = String(url);
    seen.push({ url: href, init });
    const route = href.startsWith(API) ? href.slice(API.length) : null;
    if (route?.startsWith("/generation/") || route?.startsWith("/animations/"))
      return next(creates, () => created(href));
    if (route?.startsWith("/tasks/")) return next(polls, () => pollAnswer(script, statuses, urls));
    if (route === null) return next(downloads, () => glb());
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
async function context(unlocked: string | null, refuseDelivery?: string) {
  let key = unlocked;
  const root = await tmpDir("studio-tripo-");
  const delivered: Record<string, Buffer> = {};
  const calls: string[] = [];
  const jobIds: string[] = [];
  const deliver = async (args: { output: string; jobId?: string }) => {
    if (refuseDelivery) throw Object.assign(new Error("The game's asset folder is full."), { code: refuseDelivery });
    jobIds.push(String(args.jobId));
    for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
    return Object.keys(delivered).map((name) => `assets/${name}`);
  };
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string; token?: string; jobId?: string }) => {
      calls.push(method);
      if (method === "credentials.session") return key;
      if (method === "credentials.write") {
        key = args?.token ?? null;
        return undefined;
      }
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) return deliver(args);
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { root, ctx, delivered, calls, jobIds };
}

/** Whatever a refused call left in the plugin's storage: its staging folders must be gone. */
async function leftovers(root: string) {
  const staging = path.join(root, "staging");
  return (await readdir(staging).catch(() => [])) as string[];
}

const header = (request: Request, name: string) => (request.init.headers as Record<string, string> | undefined)?.[name];
const posts = (seen: Request[]) => seen.filter((r) => r.init.method === "POST");
const isCode = (code: string) => (error: { code?: string }) => error.code === code;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the Tripo plugin through the API", () => {
  it("makes a model from text, polls it to success and delivers the GLB with provenance", async () => {
    const seen = fakeTripo({ task: { cost_amount: "0.20", files_expire_at: "2026-12-20T00:00:00Z" } });
    const { ctx, delivered, jobIds } = await context(KEY);
    const made = await textToModel({ prompt: "a wooden chest", name: "chest.glb" }, ctx, fakeClock().timing);
    assert.equal(made.task, TASK);
    assert.equal(made.filesExpireAt, "2026-12-20T00:00:00Z");
    assert.equal(seen[0].url, `${API}/generation/text-to-model`);
    assert.equal(seen[0].init.method, "POST");
    assert.equal(header(seen[0], "authorization"), `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
      prompt: "a wooden chest",
      model: "v3.1-20260211",
      texture: true,
      pbr: true,
    });
    const polls = seen.filter((r) => r.url === `${API}/tasks/${TASK}`);
    assert.equal(polls.length, 3);
    const download = seen.at(-1);
    assert.equal(download?.url, STORAGE);
    assert.equal(header(download as Request, "authorization"), undefined);
    assert.deepEqual(Object.keys(delivered).sort(), ["chest.glb", "provenance.json"]);
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.match(jobIds[0], /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const provenance = JSON.parse(delivered["provenance.json"].toString("utf8"));
    assert.equal(provenance.prompt, "a wooden chest");
    assert.equal(provenance.task, TASK);
    assert.equal(provenance.model, "v3.1-20260211");
    assert.equal(provenance.costUsd, "0.20");
    assert.equal(provenance.filesExpireAt, "2026-12-20T00:00:00Z");
    assert.equal(provenance.bytes, GLB.length);
    assert.match(provenance.sha256, /^[0-9a-f]{64}$/);
    assert.match(provenance.terms, /Terms of Service/);
    assert.ok(!JSON.stringify(provenance).includes("auth_key"));
  });

  it("sends the optional face limit, negative prompt and real-world size only when asked", async () => {
    const seen = fakeTripo();
    const { ctx } = await context(KEY);
    const args = { prompt: "a rock", name: "rock.glb", faceLimit: 50_000, negativePrompt: "moss", autoSize: true };
    await textToModel(args, ctx, fakeClock().timing);
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
      prompt: "a rock",
      model: "v3.1-20260211",
      texture: true,
      pbr: true,
      face_limit: 50_000,
      negative_prompt: "moss",
      auto_size: true,
    });
  });

  it("brings in an earlier task's model without creating a new one", async () => {
    const seen = fakeTripo({ statuses: ["running", "success"] });
    const { ctx, delivered } = await context(KEY);
    const made = await fetchTask({ task: TASK, name: "chest.glb", prompt: "a chest" }, ctx, fakeClock().timing);
    assert.equal(made.task, TASK);
    assert.ok(seen.every((r) => (r.init.method ?? "GET") === "GET"));
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.equal(JSON.parse(delivered["provenance.json"].toString()).prompt, "a chest");
  });

  it("takes an empty prompt for the record as none", async () => {
    fakeTripo({ statuses: ["success"] });
    const { ctx, delivered } = await context(KEY);
    await fetchTask({ task: TASK, name: "chest.glb", prompt: "" }, ctx, fakeClock().timing);
    assert.equal(JSON.parse(delivered["provenance.json"].toString()).prompt, null);
  });

  it("asks for an untextured mesh with PBR off too", async () => {
    const seen = fakeTripo();
    const { ctx } = await context(KEY);
    await textToModel({ prompt: "a rock", name: "rock.glb", texture: false }, ctx, fakeClock().timing);
    const body = JSON.parse(String(seen[0].init.body));
    assert.equal(body.texture, false);
    assert.equal(body.pbr, false);
  });
});

describe("the Tripo plugin's rigs and balance", () => {
  it("rigs an earlier task by its id", async () => {
    const seen = fakeTripo({ statuses: ["success"] });
    const { ctx, delivered } = await context(KEY);
    await rig({ task: TASK, name: "knight_rigged.glb" }, ctx, fakeClock().timing);
    assert.equal(seen[0].url, `${API}/animations/rig`);
    assert.deepEqual(JSON.parse(String(seen[0].init.body)), {
      input: TASK,
      model: "v3.0-20260909",
      rig_type: "biped",
      out_format: "glb",
    });
    assert.ok(delivered["knight_rigged.glb"]);
  });

  it("rigs a humanoid with an engine's bone names, and a creature with the creature model", async () => {
    const seen = fakeTripo({ statuses: ["success"] });
    const { ctx } = await context(KEY);
    await rig({ task: TASK, name: "knight.glb", spec: "unity" }, ctx, fakeClock().timing);
    await rig({ task: TASK, name: "wolf.glb", rigType: "quadruped" }, ctx, fakeClock().timing);
    const [humanoid, creature] = posts(seen).map((r) => JSON.parse(String(r.init.body)));
    assert.equal(humanoid.spec, "unity");
    assert.equal(humanoid.model, "v3.0-20260909");
    assert.deepEqual(creature, { input: TASK, model: "v2.5-20260210", rig_type: "quadruped", out_format: "glb" });
  });

  it("reads the balance with its credit and USD fields", async () => {
    const data = { balance: 100.5, frozen: 20, currency: "USD", balance_amount: "1.01", frozen_amount: "0.20" };
    fakeStatus(200, { code: 0, data });
    const { ctx } = await context(KEY);
    assert.deepEqual(await balance({}, ctx, fakeClock().timing), {
      balance: 100.5,
      frozen: 20,
      currency: "USD",
      balanceAmount: "1.01",
      frozenAmount: "0.20",
    });
  });
});

describe("the Tripo plugin rides out a busy or flaky Tripo", () => {
  it("keeps polling through a server error and a rate limit, waiting what Retry-After asks", async () => {
    const polls = [
      json({ code: 1000, message: "Unknown error" }, 500),
      json({ code: 1007 }, 429, { "retry-after": "7" }),
    ];
    const seen = fakeTripo({ statuses: ["success"], polls });
    const { ctx, delivered } = await context(KEY);
    const { timing, sleeps } = fakeClock();
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, timing);
    assert.ok(delivered["chest.glb"]);
    assert.equal(posts(seen).length, 1);
    assert.ok(sleeps.includes(7000), `waited ${sleeps.join(", ")}`);
  });

  it("waits out a server error on backoff, not until the rate limit window resets", async () => {
    const { timing, sleeps } = fakeClock();
    const reset = String((timing.now() + 3_600_000) / 1000);
    const polls = [json({ code: 1000, message: "Unknown error" }, 500, { "x-ratelimit-reset": reset })];
    fakeTripo({ statuses: ["success"], polls });
    const { ctx, delivered } = await context(KEY);
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, timing);
    assert.ok(delivered["chest.glb"]);
    assert.ok(sleeps.includes(1000), `waited ${sleeps.join(", ")}`);
  });
});

describe("the Tripo plugin after a paid task started", () => {
  it("tells the agent to bring a paid task in later when Tripo keeps failing after it started", async () => {
    const down = () => json({ code: 1008, message: "Service temporarily unavailable" }, 503);
    fakeTripo({ polls: [down, down, down, down] });
    const { ctx, delivered } = await context(KEY);
    await assert.rejects(
      textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing),
      (e: { code?: string; task?: string; message: string }) =>
        e.code === "tripo-unavailable" && e.task === TASK && e.message.includes("tripo__fetch-task"),
    );
    assert.deepEqual(delivered, {});
  });

  it("passes on the host's own code when it refuses the delivery, naming the task", async () => {
    fakeTripo({ statuses: ["success"] });
    const { ctx, root } = await context(KEY, "asset-quota");
    await assert.rejects(
      textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing),
      (e: { code?: string; task?: string }) => e.code === "asset-quota" && e.task === TASK,
    );
    assert.deepEqual(await leftovers(root), []);
  });

  it("sends a create again only after Tripo refused it with a 429", async () => {
    const creates = [json({ code: 2000, message: "You have exceeded the limit of generation" }, 429)];
    const seen = fakeTripo({ statuses: ["success"], creates });
    const { ctx, delivered } = await context(KEY);
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing);
    assert.equal(posts(seen).length, 2);
    assert.ok(delivered["chest.glb"]);
  });

  const unknownCreates: Array<[string, Answer]> = [
    ["a server error", json({ code: 1001, message: "Fatal error on server side" }, 500)],
    ["a gateway error", new Response("<html>bad gateway</html>", { status: 502 })],
    [
      "a dropped connection",
      () => {
        throw new TypeError("fetch failed");
      },
    ],
  ];
  for (const [what, failed] of unknownCreates) {
    it(`never sends a create twice after ${what}, and says the task may exist`, async () => {
      const seen = fakeTripo({ creates: [failed] });
      const { ctx, delivered } = await context(KEY);
      await assert.rejects(
        textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing),
        isCode("create-unknown"),
      );
      assert.equal(seen.length, 1);
      assert.deepEqual(delivered, {});
    });
  }

  it("gives up on a rate limit that asks for a longer wait than it may take", async () => {
    const creates = [json({ code: 1007 }, 429, { "retry-after": "3600" })];
    const seen = fakeTripo({ creates });
    const { ctx } = await context(KEY);
    const { timing, sleeps } = fakeClock();
    await assert.rejects(textToModel({ prompt: "a", name: "a.glb" }, ctx, timing), isCode("rate-limited"));
    assert.equal(seen.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it("stops polling in time to download within the call's deadline, naming the task", async () => {
    fakeTripo({ statuses: ["running"] });
    const { ctx, delivered } = await context(KEY);
    const { timing } = fakeClock();
    const started = timing.now();
    await assert.rejects(
      textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, timing),
      (e: { code?: string; task?: string }) => e.code === "still-running" && e.task === TASK,
    );
    assert.ok(timing.now() - started <= timing.budget - timing.reserve, `took ${timing.now() - started} ms`);
    assert.deepEqual(delivered, {});
  });
});

describe("the Tripo plugin's downloads recover from a stale link or a broken stream", () => {
  it("takes a fresh signed link from the task when the first one was refused", async () => {
    const downloads = [json({ message: "Request has expired" }, 403)];
    const seen = fakeTripo({ statuses: ["success"], modelUrls: [STORAGE, CDN], downloads });
    const { ctx, delivered } = await context(KEY);
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing);
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.equal(seen.at(-1)?.url, CDN);
    assert.equal(JSON.parse(delivered["provenance.json"].toString()).downloadHost, "cdn.tripo3d.ai");
  });

  it("downloads again when the first download broke off", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(GLB.subarray(0, 4));
            controller.error(new TypeError("terminated"));
          },
        }),
        { headers: { "content-type": "model/gltf-binary" } },
      );
    const seen = fakeTripo({ statuses: ["success"], downloads: [broken] });
    const { ctx, delivered } = await context(KEY);
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing);
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.equal(seen.filter((r) => !r.url.startsWith(API)).length, 2);
  });

  it("follows a redirect that stays on Tripo's storage hosts", async () => {
    const downloads = [new Response(null, { status: 302, headers: { location: CDN } })];
    const seen = fakeTripo({ statuses: ["success"], downloads });
    const { ctx, delivered } = await context(KEY);
    await textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing);
    assert.deepEqual(delivered["chest.glb"], GLB);
    assert.equal(seen.at(-1)?.url, CDN);
    assert.ok(seen.filter((r) => !r.url.startsWith(API)).every((r) => r.init.redirect === "manual"));
  });
});

/** Calls refused for their arguments or a missing key, before any request. */
const REFUSALS: Array<[string, (t: ReturnType<typeof fakeClock>["timing"]) => Promise<unknown>, string]> = [
  ["no key", async (t) => textToModel({ prompt: "a", name: "a.glb" }, (await context(null)).ctx, t), "no-key"],
  [
    "a path as name",
    async (t) => textToModel({ prompt: "a", name: "../a.glb" }, (await context(KEY)).ctx, t),
    "bad-name",
  ],
  [
    "a name that is not a GLB",
    async (t) => textToModel({ prompt: "a", name: "a.fbx" }, (await context(KEY)).ctx, t),
    "bad-name",
  ],
  [
    "a Windows device name",
    async (t) => textToModel({ prompt: "a", name: "con.glb" }, (await context(KEY)).ctx, t),
    "bad-name",
  ],
  [
    "a Windows port name",
    async (t) => textToModel({ prompt: "a", name: "COM1.glb" }, (await context(KEY)).ctx, t),
    "bad-name",
  ],
  [
    "an empty prompt",
    async (t) => textToModel({ prompt: "  ", name: "a.glb" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "too long a prompt",
    async (t) => textToModel({ prompt: "x".repeat(1025), name: "a.glb" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "a texture flag that is a string",
    async (t) => textToModel({ prompt: "a", name: "a.glb", texture: "false" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "a field the tool does not declare",
    async (t) => textToModel({ prompt: "a", name: "a.glb", model: "v2.5-20250123" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  ["arguments that are not an object", async (t) => textToModel(null, (await context(KEY)).ctx, t), "bad-args"],
  [
    "a face limit out of range",
    async (t) => textToModel({ prompt: "a", name: "a.glb", faceLimit: 10 }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "a face limit that is not a whole number",
    async (t) => textToModel({ prompt: "a", name: "a.glb", faceLimit: 20_000.5 }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "too long a negative prompt",
    async (t) =>
      textToModel({ prompt: "a", name: "a.glb", negativePrompt: "x".repeat(256) }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "a rig input that is a URL",
    async (t) => rig({ task: "https://example.com/m.glb", name: "a.glb" }, (await context(KEY)).ctx, t),
    "bad-task",
  ],
  [
    "a task id with a path after it",
    async (t) => fetchTask({ task: `${TASK}/../../account`, name: "a.glb" }, (await context(KEY)).ctx, t),
    "bad-task",
  ],
  [
    "an unknown rig type",
    async (t) => rig({ task: TASK, name: "a.glb", rigType: "dragon" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "bone names on a creature",
    async (t) => rig({ task: TASK, name: "a.glb", rigType: "avian", spec: "mixamo" }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
  [
    "a prompt for the record that is not text",
    async (t) => fetchTask({ task: TASK, name: "a.glb", prompt: 7 }, (await context(KEY)).ctx, t),
    "bad-args",
  ],
];

describe("the Tripo plugin's refusals", () => {
  for (const [what, run, code] of REFUSALS) {
    it(`refuses ${what} before any request`, async () => {
      const seen = fakeTripo();
      await assert.rejects(run(fakeClock().timing), isCode(code));
      assert.equal(seen.length, 0);
    });
  }
});

describe("the Tripo plugin delivers nothing from a bad task or download", () => {
  const undelivered: Array<[string, Script, string]> = [
    ["a download URL on another host", { modelUrl: "https://cdn.tripo3d.example/output/model.glb" }, "not-tripo-host"],
    ["a download URL over plain http", { modelUrl: "http://tripo-data.rg1.data.tripo3d.com/m.glb" }, "not-tripo-host"],
    [
      "a look-alike download host",
      { modelUrl: "https://tripo-data.rg1.data.tripo3d.com.evil.example/m.glb" },
      "not-tripo-host",
    ],
    ["a download URL with credentials", { modelUrl: "https://user:pw@cdn.tripo3d.ai/m.glb" }, "not-tripo-host"],
    ["a download URL with a port", { modelUrl: "https://cdn.tripo3d.ai:8443/m.glb" }, "not-tripo-host"],
    ["a download host with a trailing dot", { modelUrl: "https://cdn.tripo3d.ai./m.glb" }, "not-tripo-host"],
    ["an address for a download host", { modelUrl: "https://127.0.0.1/m.glb" }, "not-tripo-host"],
    ["a file URL", { modelUrl: "file:///C:/Windows/win.ini" }, "not-tripo-host"],
    ["a data URL", { modelUrl: "data:model/gltf-binary;base64,Z2xURg==" }, "not-tripo-host"],
    ["no model URL", { task: { output: { rendered_image_url: CDN } } }, "no-model"],
    [
      "a redirect off Tripo's storage",
      { downloads: [new Response(null, { status: 302, headers: { location: "https://evil.example/m.glb" } })] },
      "not-tripo-host",
    ],
    [
      "an HTML page instead of a model",
      { downloads: [new Response("<html></html>", { headers: { "content-type": "text/html" } })] },
      "not-glb",
    ],
    ["bytes that are not a GLB", { downloads: [glb(Buffer.from("not a glb at all"))] }, "not-glb"],
    [
      "a GLB whose header disagrees with its size",
      { downloads: [glb(Buffer.concat([GLB, Buffer.from([0, 0, 0, 0])]))] },
      "not-glb",
    ],
    [
      "a download larger than it declared",
      { downloads: [glb(GLB, { "content-length": String(500 * 1024 * 1024) })] },
      "too-large",
    ],
    [
      "a failed task",
      { statuses: ["running", "failed"], task: { error_code: 2018, error_message: "timeout" } },
      "task-failed",
    ],
    ["a cancelled task", { statuses: ["cancelled"] }, "task-failed"],
    ["a banned task", { statuses: ["banned"] }, "task-failed"],
    [
      "a task whose files expired",
      { statuses: ["success"], task: { files_expired: true, output: undefined } },
      "expired",
    ],
  ];
  for (const [what, script, code] of undelivered) {
    it(`delivers nothing for ${what} and names the task`, async () => {
      const seen = fakeTripo({ statuses: ["success"], ...script });
      const { ctx, delivered, root } = await context(KEY);
      await assert.rejects(
        textToModel({ prompt: "a chest", name: "chest.glb" }, ctx, fakeClock().timing),
        (error: { code?: string; message: string; task?: string }) =>
          error.code === code && error.task === TASK && error.message.includes(TASK),
      );
      assert.deepEqual(delivered, {});
      assert.deepEqual(await leftovers(root), []);
      const offApi = seen.filter((r) => !r.url.startsWith(API)).map((r) => new URL(r.url).hostname);
      assert.ok(
        offApi.every((host) => host === "tripo-data.rg1.data.tripo3d.com" || host === "cdn.tripo3d.ai"),
        `fetched ${offApi.join(", ")}`,
      );
    });
  }
});

describe("the Tripo plugin's answers to Tripo's refusals", () => {
  it("refuses a create answer without a task id", async () => {
    const seen = fakeTripo({ create: { code: 0, data: { task_id: "../account/balance" } } });
    const { ctx } = await context(KEY);
    await assert.rejects(textToModel({ prompt: "a", name: "a.glb" }, ctx, fakeClock().timing), isCode("api-error"));
    assert.equal(seen.length, 1);
  });

  const tripoCodes: Array<[string, number, unknown, string]> = [
    ["too little balance", 403, { code: 2010, status: "error", message: "Insufficient balance" }, "no-balance"],
    ["a refused key", 401, { code: 1002, message: "Authentication failed" }, "key-refused"],
    ["a prompt against the content policy", 400, { code: 2008, message: "rejected" }, "content-rejected"],
    ["a retired model version", 400, { code: 2015, message: "deprecated" }, "api-error"],
    [
      "an answer too large to be Tripo's",
      200,
      { code: 0, data: { task_id: TASK, pad: "x".repeat(2 * 1024 * 1024) } },
      "api-error",
    ],
  ];
  for (const [what, status, body, code] of tripoCodes) {
    it(`says ${code} for ${what}`, async () => {
      fakeStatus(status, body);
      const { ctx } = await context(KEY);
      await assert.rejects(textToModel({ prompt: "a", name: "a.glb" }, ctx, fakeClock().timing), isCode(code));
    });
  }

  it("says the source expired when Tripo no longer keeps the model to rig", async () => {
    fakeStatus(400, { code: 2006, message: "Task output files have expired" });
    const { ctx } = await context(KEY);
    await assert.rejects(rig({ task: TASK, name: "a.glb" }, ctx, fakeClock().timing), isCode("expired"));
  });

  it("says an unknown task is not found when bringing it in", async () => {
    fakeStatus(404, { code: 2001, message: "The task is not found" });
    const { ctx } = await context(KEY);
    await assert.rejects(fetchTask({ task: TASK, name: "a.glb" }, ctx, fakeClock().timing), isCode("task-not-found"));
  });

  it("never puts the API key in an error, even when Tripo echoes it", async () => {
    fakeStatus(400, { code: 1004, message: `bad header: Bearer ${KEY}`, suggestion: KEY });
    const { ctx } = await context(KEY);
    await assert.rejects(textToModel({ prompt: "a", name: "a.glb" }, ctx, fakeClock().timing), (e: Error) => {
      return !JSON.stringify({ message: e.message, ...e }).includes(KEY) && !e.message.includes(KEY);
    });
  });
});

describe("the Tripo plugin's API key", () => {
  it("keeps a key only once Tripo accepts it", async () => {
    const refusedFetch = fakeStatus(401, { code: 2, message: "Authentication required" });
    const refused = await context(null);
    await assert.rejects(connect({ key: "tripo_refused_key_0123456789" }, refused.ctx, fakeClock().timing), /refused/);
    assert.equal(refusedFetch[0].url, `${API}/account/balance`);
    assert.ok(!refused.calls.includes("credentials.write"));
    fakeStatus(200, { code: 0, data: { balance: 100 } });
    const accepted = await context(null);
    assert.deepEqual(await connect({ key: "tripo_good_key_0123456789" }, accepted.ctx, fakeClock().timing), {
      connected: true,
    });
    assert.ok(accepted.calls.includes("credentials.write"));
  });

  it("saves nothing when Tripo answers an error other than a refusal", async () => {
    const seen = fakeStatus(500, { code: 1000 });
    const { ctx, calls } = await context(null);
    await assert.rejects(
      connect({ key: "tripo_good_key_0123456789" }, ctx, fakeClock().timing),
      isCode("tripo-unavailable"),
    );
    assert.ok(seen.length > 1, "a read is tried again after a server error");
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
    assert.deepEqual(Object.keys(delivered).sort(), ["chest.glb", "provenance.json"]);
    assert.deepEqual(delivered["chest.glb"], GLB);
    const provenance = JSON.parse(delivered["provenance.json"].toString());
    assert.match(provenance.source, /Tripo Studio/);
    assert.match(provenance.terms, /non-commercial/);
  });

  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["a path out of Downloads", { file: "../secret.glb", name: "a" }, "bad-file"],
    ["a Windows path out of Downloads", { file: "..\\secret.glb", name: "a" }, "bad-file"],
    ["a drive path", { file: "C:secret.glb", name: "a" }, "bad-file"],
    ["a file that is not a model", { file: "notes.txt", name: "a" }, "bad-file"],
    ["an old file", { file: "old.glb", name: "a" }, "stale"],
    ["a missing file", { file: "nothing.glb", name: "a" }, "not-found"],
    ["a folder named like a model", { file: "folder.glb", name: "a" }, "not-found"],
    ["a game name with a folder", { file: "fresh.glb", name: "../x" }, "bad-name"],
    ["a Windows device as the game name", { file: "fresh.glb", name: "aux" }, "bad-name"],
    ["a GLB that is not one", { file: "page.glb", name: "a" }, "not-glb"],
    ["a field the tool does not declare", { file: "fresh.glb", name: "a", path: "C:/x" }, "bad-args"],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} and delivers nothing`, async () => {
      const dir = await home({ "old.glb": HOURS_3_MS, "fresh.glb": 1000, "notes.txt": 0 });
      await writeFile(path.join(dir, "secret.glb"), GLB);
      await writeFile(path.join(dir, "Downloads", "page.glb"), "<html></html>");
      await mkdir(path.join(dir, "Downloads", "folder.glb"));
      const { ctx, delivered, root } = await context(null);
      await assert.rejects(importDownload(args, ctx, dir), isCode(code));
      assert.deepEqual(delivered, {});
      assert.deepEqual(await leftovers(root), []);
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
