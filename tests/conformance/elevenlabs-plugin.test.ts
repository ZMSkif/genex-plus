/**
 * The bundled ElevenLabs plugin's backend: its API calls take the unlocked key and deliver one MP3
 * with provenance, refuse without a key or with bad arguments before any request, and the browser
 * way imports only a fresh audio file that really sits in Downloads (hostile names and links are
 * refused, nothing is delivered).
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  connect,
  importDownload,
  recentDownloads,
  review,
  soundEffect,
  speak,
} from "../../src/plugins/elevenlabs/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const realFetch = globalThis.fetch;
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
const HOURS_3_MS = 3 * 60 * 60 * 1000;

type Request = { url: string; init: RequestInit };

/** A fake fetch answering audio (or `status`), recording every request. */
function fakeFetch(status = 200, body: BodyInit = "nope"): Request[] {
  const seen: Request[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(status === 200 ? MP3 : body, { status });
  }) as typeof fetch;
  return seen;
}

/** A plugin context whose deliver copies the staging folder aside, so a test can read what arrived. */
async function context(unlocked: string | null) {
  let key = unlocked;
  const root = await tmpDir("studio-elevenlabs-");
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

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the ElevenLabs plugin through the API", () => {
  it("makes a voice line with the unlocked key and delivers it with provenance", async () => {
    const seen = fakeFetch();
    const { ctx, delivered } = await context("sk_test_key_0123456789");
    await speak({ text: "Halt!", voice: "JBFqnCBsd6RMkjVDRZzb", name: "guard_halt.mp3" }, ctx);
    assert.equal(seen.length, 1);
    assert.match(
      seen[0].url,
      /^https:\/\/api\.elevenlabs\.io\/v1\/text-to-speech\/JBFqnCBsd6RMkjVDRZzb\?output_format=mp3_44100_128$/,
    );
    assert.equal((seen[0].init.headers as Record<string, string>)["xi-api-key"], "sk_test_key_0123456789");
    assert.deepEqual(delivered["guard_halt.mp3"], MP3);
    const provenance = JSON.parse(delivered["provenance.json"].toString("utf8"));
    assert.equal(provenance.text, "Halt!");
    assert.match(provenance.terms, /non-commercial/);
  });

  it("makes a looping sound effect with its length", async () => {
    const seen = fakeFetch();
    const { ctx, delivered } = await context("sk_test_key_0123456789");
    await soundEffect({ text: "rain on a tin roof", name: "rain.mp3", seconds: 10, loop: true }, ctx);
    const body = JSON.parse(String(seen[0].init.body));
    assert.deepEqual(body, {
      text: "rain on a tin roof",
      model_id: "eleven_text_to_sound_v2",
      duration_seconds: 10,
      loop: true,
    });
    assert.ok(delivered["rain.mp3"]);
  });

  const refusals: Array<[string, () => Promise<unknown>, string | null]> = [
    [
      "no key",
      async () => speak({ text: "a", voice: "JBFqnCBsd6RMkjVDRZzb", name: "a.mp3" }, (await context(null)).ctx),
      "no-key",
    ],
    [
      "a path as name",
      async () => speak({ text: "a", voice: "JBFqnCBsd6RMkjVDRZzb", name: "../a.mp3" }, (await context("k")).ctx),
      "bad-name",
    ],
    [
      "a voice that is a route",
      async () => speak({ text: "a", voice: "x/../../v1/user", name: "a.mp3" }, (await context("k")).ctx),
      "bad-voice",
    ],
    [
      "too long a sound",
      async () => soundEffect({ text: "a", name: "a.mp3", seconds: 99 }, (await context("k")).ctx),
      "bad-args",
    ],
    ["an empty prompt", async () => soundEffect({ text: "  ", name: "a.mp3" }, (await context("k")).ctx), "bad-args"],
  ];
  for (const [what, run, code] of refusals) {
    it(`refuses ${what} before any request`, async () => {
      const seen = fakeFetch();
      await assert.rejects(run(), (error: { code?: string }) => error.code === code);
      assert.equal(seen.length, 0);
    });
  }

  it("keeps a key only once ElevenLabs accepts it", async () => {
    fakeFetch(401);
    const refused = await context(null);
    await assert.rejects(connect({ key: "sk_refused_key_0123456789" }, refused.ctx), /refused/);
    assert.ok(!refused.calls.includes("credentials.write"));
    fakeFetch(200);
    const accepted = await context(null);
    assert.deepEqual(await connect({ key: "sk_good_key_0123456789" }, accepted.ctx), { connected: true });
    assert.ok(accepted.calls.includes("credentials.write"));
  });

  it("keeps a real key limited to other endpoints", async () => {
    const missing = JSON.stringify({ detail: { status: "missing_permissions" } });
    fakeFetch(401, missing);
    const { ctx, calls } = await context(null);
    assert.deepEqual(await connect({ key: "sk_scoped_key_0123456789" }, ctx), { connected: true });
    assert.ok(calls.includes("credentials.write"));
  });

  it("shows the key masked in Save's dialog, never whole", () => {
    const shown = review("connect", { key: "sk_secretpart_0123456789" });
    assert.equal(shown.detail, "Key: sk_…6789");
    assert.ok(!JSON.stringify(shown).includes("secretpart"));
  });
});

describe("the ElevenLabs plugin through the browser's Downloads", () => {
  /** A home folder with a Downloads folder holding `files` (name → age in ms). */
  async function home(files: Record<string, number>) {
    const dir = await tmpDir("studio-elevenlabs-home-");
    const downloads = path.join(dir, "Downloads");
    await mkdir(downloads);
    for (const [name, age] of Object.entries(files)) {
      const file = path.join(downloads, name);
      await writeFile(file, MP3);
      const when = new Date(Date.now() - age);
      await utimes(file, when, when);
    }
    return dir;
  }

  it("lists only fresh audio files, newest first", async () => {
    const dir = await home({ "old.mp3": HOURS_3_MS, "fresh.mp3": 1000, "notes.txt": 0, "newer.wav": 0 });
    const listed = (await recentDownloads(dir)).map((f: { file: string }) => f.file);
    assert.deepEqual(listed, ["newer.wav", "fresh.mp3"]);
  });

  it("imports a fresh file under the game's name, with provenance", async () => {
    const dir = await home({ "ElevenLabs_2026-12-10_sfx.mp3": 1000 });
    const { ctx, delivered } = await context(null);
    await importDownload({ file: "ElevenLabs_2026-12-10_sfx.mp3", name: "door_creak", kind: "sound-effect" }, ctx, dir);
    assert.deepEqual(delivered["door_creak.mp3"], MP3);
    assert.match(JSON.parse(delivered["provenance.json"].toString()).source, /Download button/);
  });

  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["a path out of Downloads", { file: "../secret.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["a file that is not audio", { file: "notes.txt", name: "a", kind: "voice" }, "bad-file"],
    ["an old file", { file: "old.mp3", name: "a", kind: "voice" }, "stale"],
    ["a missing file", { file: "nothing.mp3", name: "a", kind: "voice" }, "not-found"],
    ["a game name with a folder", { file: "fresh.mp3", name: "../x", kind: "voice" }, "bad-name"],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} and delivers nothing`, async () => {
      const dir = await home({ "old.mp3": HOURS_3_MS, "fresh.mp3": 1000, "notes.txt": 0 });
      await writeFile(path.join(dir, "secret.mp3"), MP3);
      const { ctx, delivered } = await context(null);
      await assert.rejects(importDownload(args, ctx, dir), (error: { code?: string }) => error.code === code);
      assert.deepEqual(delivered, {});
    });
  }

  it("refuses a link in Downloads that points elsewhere", {
    skip: process.platform === "win32" && "symlinks need privilege on Windows",
  }, async () => {
    const dir = await home({});
    const outside = path.join(dir, "outside.mp3");
    await writeFile(outside, MP3);
    await symlink(outside, path.join(dir, "Downloads", "link.mp3"));
    const { ctx, delivered } = await context(null);
    await assert.rejects(importDownload({ file: "link.mp3", name: "a", kind: "voice" }, ctx, dir));
    assert.deepEqual(delivered, {});
  });
});
