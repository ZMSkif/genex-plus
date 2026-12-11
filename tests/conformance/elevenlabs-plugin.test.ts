/**
 * The bundled ElevenLabs plugin's backend: its API calls take the unlocked key, reach only
 * api.elevenlabs.io with ElevenLabs' current endpoints and models, and deliver one checked MP3 with
 * provenance; they refuse without a key or with bad arguments before any request, turn ElevenLabs'
 * error answers into typed codes without ever repeating the key, try a refused-for-load request
 * again within one deadline and never send a credit-spending request twice when its outcome is
 * unknown. The browser way imports only a fresh audio file that really sits in Downloads and is
 * the audio its name says (hostile names and links are refused, nothing is delivered).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  activate,
  connect,
  importDownload,
  recentDownloads,
  review,
  soundEffect,
  speak,
  voices,
} from "../../src/plugins/elevenlabs/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const realFetch = globalThis.fetch;
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]);
const ID3_MP3 = Buffer.concat([Buffer.from("ID3"), Buffer.from([4, 0, 0, 0, 0, 0, 0])]);
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WAVEfmt ")]);
const HOURS_3_MS = 3 * 60 * 60 * 1000;
const KEY = "sk_test_key_0123456789abcdef";
const VOICE = "JBFqnCBsd6RMkjVDRZzb";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Seen = { url: string; init: RequestInit };
type Answer = Response | (() => Response) | "hang" | "lost";

/** A fake fetch answering `answers` in turn (the last one repeats), recording every request. */
function fakeFetch(...answers: Answer[]): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push({ url: String(url), init });
    const answer = answers[Math.min(seen.length - 1, answers.length - 1)] ?? audio();
    if (answer === "lost") throw new TypeError("fetch failed");
    if (answer === "hang") {
      return new Promise((_resolve, reject) => {
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }
    return typeof answer === "function" ? answer() : answer.clone();
  }) as typeof fetch;
  return seen;
}

/** An audio answer as ElevenLabs gives one. */
const audio = (bytes: Uint8Array = MP3, type = "audio/mpeg") =>
  new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": type } });

/** An error answer in ElevenLabs' current shape: `{detail: {type, code, message}}`. */
const refused = (status: number, code: string, message = "nope", headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ detail: { type: "x", code, message, request_id: "r1" } }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** Waits that never wait: each asked pause is recorded. */
function waits(budgetMs = 160_000) {
  const slept: number[] = [];
  return { slept, io: { budgetMs, random: () => 1, sleep: async (ms: number) => void slept.push(ms) } };
}

/** A plugin context whose deliver copies the staging folder aside, so a test can read what arrived. */
async function context(unlocked: string | null, signal = new AbortController().signal) {
  let key = unlocked;
  const root = await tmpDir("studio-elevenlabs-");
  const delivered: Record<string, Buffer> = {};
  const calls: string[] = [];
  const ctx = {
    signal,
    callId: 1,
    host: async (method: string, args?: { output: string; token?: string; jobId?: string }) => {
      calls.push(method);
      if (method === "credentials.session") return key;
      if (method === "credentials.write") {
        key = args?.token ?? null;
        return undefined;
      }
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) {
        assert.match(String(args.jobId), UUID, "assets.deliver takes a UUID jobId");
        for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
        return Object.keys(delivered).map((name) => `assets/${name}`);
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { root, ctx, delivered, calls };
}

const bodyOf = (request: Seen | undefined) => JSON.parse(String(request?.init.body));
const headersOf = (request: Seen | undefined) => request?.init.headers as Record<string, string>;
const coded = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("the ElevenLabs plugin through the API: what it makes", () => {
  it("makes a voice line with the unlocked key and delivers it with provenance", async () => {
    const seen = fakeFetch(audio());
    const { ctx, delivered } = await context(KEY);
    const answer = await speak({ text: "Halt!", voice: VOICE, name: "guard_halt.mp3" }, ctx, waits().io);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.init.method, "POST");
    assert.equal(seen[0]?.url, `https://api.elevenlabs.io/v1/text-to-speech/${VOICE}?output_format=mp3_44100_128`);
    assert.equal(headersOf(seen[0])["xi-api-key"], KEY);
    assert.deepEqual(bodyOf(seen[0]), { text: "Halt!", model_id: "eleven_multilingual_v2" });
    assert.deepEqual(delivered["guard_halt.mp3"], MP3);
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.equal(provenance.text, "Halt!");
    assert.equal(provenance.model, "eleven_multilingual_v2");
    assert.equal(provenance.sha256, createHash("sha256").update(MP3).digest("hex"));
    assert.equal(answer.sha256, provenance.sha256);
    assert.match(answer.jobId, UUID);
    assert.match(provenance.terms, /non-commercial/);
    assert.ok(!JSON.stringify(provenance).includes(KEY), "provenance never holds the key");
  });

  it("speaks with a current model the agent names", async () => {
    for (const model of ["eleven_v4", "eleven_v3", "eleven_flash_v2_5"]) {
      const seen = fakeFetch(audio(ID3_MP3));
      const { ctx } = await context(KEY);
      await speak({ text: "Hi", voice: VOICE, name: "hi.mp3", model }, ctx, waits().io);
      assert.equal(bodyOf(seen[0]).model_id, model);
    }
  });

  it("makes a sound effect with ElevenLabs' current sound model", async () => {
    const seen = fakeFetch(audio());
    const { ctx, delivered } = await context(KEY);
    await soundEffect({ text: "sword clash", name: "clash.mp3", seconds: 1.5, influence: 0.6 }, ctx, waits().io);
    assert.equal(seen[0]?.url, "https://api.elevenlabs.io/v1/sound-generation?output_format=mp3_44100_128");
    assert.deepEqual(bodyOf(seen[0]), {
      text: "sword clash",
      model_id: "eleven_text_to_sound_v3",
      duration_seconds: 1.5,
      prompt_influence: 0.6,
    });
    assert.equal(JSON.parse(String(delivered["provenance.json"])).model, "eleven_text_to_sound_v3");
  });

  it("makes a looping sound effect with the one sound model that loops", async () => {
    const seen = fakeFetch(audio());
    const { ctx, delivered } = await context(KEY);
    await soundEffect({ text: "rain on a tin roof", name: "rain.mp3", seconds: 10, loop: true }, ctx, waits().io);
    assert.deepEqual(bodyOf(seen[0]), {
      text: "rain on a tin roof",
      model_id: "eleven_text_to_sound_v2",
      duration_seconds: 10,
      loop: true,
    });
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.deepEqual([provenance.model, provenance.loop], ["eleven_text_to_sound_v2", true]);
  });

  it("lists the account's voices through the current voices endpoint", async () => {
    const listed = {
      voices: [{ voice_id: VOICE, name: "George", category: "premade", labels: { accent: "british" }, extra: 1 }],
      has_more: false,
      next_page_token: null,
    };
    const seen = fakeFetch(Response.json(listed));
    const { ctx } = await context(KEY);
    const answer = await voices({ search: "old wizard" }, ctx, waits().io);
    assert.equal(seen[0]?.init.method, "GET");
    assert.equal(
      seen[0]?.url,
      "https://api.elevenlabs.io/v2/voices?page_size=100&include_total_count=false&search=old+wizard",
    );
    assert.deepEqual(answer, {
      voices: [{ voice: VOICE, name: "George", category: "premade", labels: { accent: "british" } }],
      more: false,
    });
  });
});

describe("the ElevenLabs plugin's refusals before any request", () => {
  const refusals: Array<[string, (ctx: never) => Promise<unknown>, string]> = [
    ["a missing text", (ctx) => speak({ voice: VOICE, name: "a.mp3" }, ctx), "bad-args"],
    ["a text that is not a string", (ctx) => speak({ text: 42, voice: VOICE, name: "a.mp3" }, ctx), "bad-args"],
    ["too long a line", (ctx) => speak({ text: "a".repeat(5001), voice: VOICE, name: "a.mp3" }, ctx), "bad-args"],
    ["a path as name", (ctx) => speak({ text: "a", voice: VOICE, name: "../a.mp3" }, ctx), "bad-name"],
    ["a backslash path as name", (ctx) => speak({ text: "a", voice: VOICE, name: "..\\a.mp3" }, ctx), "bad-name"],
    ["a name of another type", (ctx) => speak({ text: "a", voice: VOICE, name: "a.wav" }, ctx), "bad-name"],
    ["Windows' CON as name", (ctx) => speak({ text: "a", voice: VOICE, name: "CON.mp3" }, ctx), "bad-name"],
    ["Windows' nul as name", (ctx) => soundEffect({ text: "a", name: "nul.mp3" }, ctx), "bad-name"],
    ["Windows' COM1 as name", (ctx) => soundEffect({ text: "a", name: "com1.mp3" }, ctx), "bad-name"],
    [
      "a voice that is a route",
      (ctx) => speak({ text: "a", voice: "x/../../v1/user", name: "a.mp3" }, ctx),
      "bad-voice",
    ],
    ["a voice with a query", (ctx) => speak({ text: "a", voice: "abcdefgh?x=1", name: "a.mp3" }, ctx), "bad-voice"],
    [
      "a voice that is a URL",
      (ctx) => speak({ text: "a", voice: "https://evil.example/", name: "a.mp3" }, ctx),
      "bad-voice",
    ],
    [
      "a retired model",
      (ctx) => speak({ text: "a", voice: VOICE, name: "a.mp3", model: "eleven_turbo_v2_5" }, ctx),
      "bad-model",
    ],
    [
      "a model served only over a websocket",
      (ctx) => speak({ text: "a", voice: VOICE, name: "a.mp3", model: "eleven_v4_turbo" }, ctx),
      "bad-model",
    ],
    [
      "an unknown model",
      (ctx) => speak({ text: "a", voice: VOICE, name: "a.mp3", model: "eleven_v9" }, ctx),
      "bad-model",
    ],
    ["too long a sound", (ctx) => soundEffect({ text: "a", name: "a.mp3", seconds: 99 }, ctx), "bad-args"],
    ["too short a sound", (ctx) => soundEffect({ text: "a", name: "a.mp3", seconds: 0.2 }, ctx), "bad-args"],
    ["a length as text", (ctx) => soundEffect({ text: "a", name: "a.mp3", seconds: "10" }, ctx), "bad-args"],
    [
      "a length that is no number",
      (ctx) => soundEffect({ text: "a", name: "a.mp3", seconds: Number.NaN }, ctx),
      "bad-args",
    ],
    ["an influence past 1", (ctx) => soundEffect({ text: "a", name: "a.mp3", influence: 2 }, ctx), "bad-args"],
    [
      "a loop that is not true or false",
      (ctx) => soundEffect({ text: "a", name: "a.mp3", loop: "yes" }, ctx),
      "bad-args",
    ],
    ["an empty prompt", (ctx) => soundEffect({ text: "  ", name: "a.mp3" }, ctx), "bad-args"],
    ["too long a search", (ctx) => voices({ search: "a".repeat(101) }, ctx), "bad-args"],
  ];
  for (const [what, run, code] of refusals) {
    it(`refuses ${what} before any request`, async () => {
      const seen = fakeFetch(audio());
      const { ctx, delivered } = await context(KEY);
      await assert.rejects(run(ctx as never), coded(code));
      assert.equal(seen.length, 0);
      assert.deepEqual(delivered, {});
    });
  }

  it("refuses without an unlocked key before any request", async () => {
    const seen = fakeFetch(audio());
    const { ctx } = await context(null);
    await assert.rejects(speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx), coded("no-key"));
    await assert.rejects(voices({}, ctx), coded("no-key"));
    assert.equal(seen.length, 0);
  });
});

describe("the ElevenLabs plugin's error answers", () => {
  const answers: Array<[string, () => Response, string, RegExp]> = [
    ["a refused key", () => refused(401, "invalid_api_key", "Invalid API key"), "key-refused", /Invalid API key/],
    ["no credits left", () => refused(402, "insufficient_credits", "Out of credits"), "no-credits", /Out of credits/],
    ["a key without the permission", () => refused(403, "insufficient_permissions"), "no-permission", /403/],
    ["an unknown voice", () => refused(404, "voice_not_found", "No such voice"), "voice-not-found", /No such voice/],
    [
      "a validation list",
      () => Response.json({ detail: [{ loc: ["body", "text"], msg: "too long", type: "x" }] }, { status: 422 }),
      "api-error",
      /body\.text: too long/,
    ],
    ["a server error", () => refused(500, "internal_error", "Oops"), "api-unavailable", /Oops/],
  ];
  for (const [what, answer, code, said] of answers) {
    it(`names ${what} with its own code, sent once`, async () => {
      const seen = fakeFetch(answer);
      const { ctx, delivered } = await context(KEY);
      await assert.rejects(
        speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits().io),
        (
          error: Error & {
            code?: string;
          },
        ) => {
          assert.equal(error.code, code);
          assert.match(error.message, said);
          return true;
        },
      );
      assert.equal(seen.length, 1, "a credit-spending request is never sent again on an unknown outcome");
      assert.deepEqual(delivered, {});
    });
  }

  it("never repeats the key, even when ElevenLabs' answer quotes it", async () => {
    fakeFetch(() => refused(401, "invalid_api_key", `The key ${KEY} is invalid`));
    const { ctx } = await context(KEY);
    await assert.rejects(speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits().io), (error: Error) => {
      assert.ok(!error.message.includes(KEY), error.message);
      return true;
    });
  });
});

describe("the ElevenLabs plugin's retries within one deadline", () => {
  it("sends a generation again after a 429, waiting as Retry-After says", async () => {
    const seen = fakeFetch(refused(429, "system_busy", "busy", { "retry-after": "2" }), audio());
    const { ctx, delivered } = await context(KEY);
    const { io, slept } = waits();
    await soundEffect({ text: "boom", name: "boom.mp3" }, ctx, io);
    assert.equal(seen.length, 2);
    assert.deepEqual(slept, [2000]);
    assert.ok(delivered["boom.mp3"]);
  });

  it("gives up on 429s after a few tries, with a rate-limited code", async () => {
    const seen = fakeFetch(refused(429, "concurrent_limit_exceeded", "too many"));
    const { ctx } = await context(KEY);
    const { io, slept } = waits();
    await assert.rejects(soundEffect({ text: "boom", name: "boom.mp3" }, ctx, io), coded("rate-limited"));
    assert.equal(seen.length, 3);
    assert.deepEqual(slept, [1000, 2000], "exponential backoff without Retry-After");
  });

  const tooLong: Array<[string, string, number]> = [
    ["past the deadline", "600", 30_000],
    ["that would leave a generation no time", "150", 160_000],
    ["longer than a retry is worth", "30", 160_000],
  ];
  for (const [what, after, budgetMs] of tooLong) {
    it(`answers rate-limited at once for a Retry-After ${what}, sending nothing again`, async () => {
      const seen = fakeFetch(refused(429, "rate_limit_exceeded", "slow down", { "retry-after": after }));
      const { ctx } = await context(KEY);
      const { io, slept } = waits(budgetMs);
      await assert.rejects(soundEffect({ text: "boom", name: "boom.mp3" }, ctx, io), coded("rate-limited"));
      assert.equal(seen.length, 1);
      assert.deepEqual(slept, []);
    });
  }

  it("never sends a generation again after a lost connection: its outcome is unknown", async () => {
    const seen = fakeFetch("lost", audio());
    const { ctx, delivered } = await context(KEY);
    await assert.rejects(soundEffect({ text: "boom", name: "boom.mp3" }, ctx, waits().io), coded("network"));
    assert.equal(seen.length, 1);
    assert.deepEqual(delivered, {});
  });

  it("asks a read-only listing again after a lost connection", async () => {
    const seen = fakeFetch("lost", Response.json({ voices: [], has_more: false }));
    const { ctx } = await context(KEY);
    assert.deepEqual(await voices({}, ctx, waits().io), { voices: [], more: false });
    assert.equal(seen.length, 2);
  });

  it("asks a read-only listing again after a server error", async () => {
    const seen = fakeFetch(
      refused(503, "service_unavailable", "later"),
      Response.json({ voices: [], has_more: false }),
    );
    const { ctx } = await context(KEY);
    const { io, slept } = waits();
    assert.deepEqual(await voices({}, ctx, io), { voices: [], more: false });
    assert.equal(seen.length, 2);
    assert.deepEqual(slept, [1000]);
  });

  it("ends a call that outlives its deadline with a timeout code", async () => {
    const seen = fakeFetch("hang");
    const { ctx, delivered } = await context(KEY);
    await assert.rejects(speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits(50).io), coded("timeout"));
    assert.equal(seen.length, 1, "a generation that timed out is never sent again");
    assert.deepEqual(delivered, {});
  });

  it("ends a call the person stopped with a stopped code", async () => {
    fakeFetch("hang");
    const stop = new AbortController();
    const { ctx } = await context(KEY, stop.signal);
    const call = speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits().io);
    stop.abort();
    await assert.rejects(call, coded("stopped"));
  });
});

describe("the ElevenLabs plugin's answers from the API", () => {
  const notAudio: Array<[string, () => Response, string]> = [
    [
      "a JSON answer",
      () => new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
      "not-audio",
    ],
    ["an HTML page", () => new Response("<html></html>", { headers: { "content-type": "text/html" } }), "not-audio"],
    ["bytes that are no MP3", () => audio(Buffer.from("RIFFxxxxWAVE")), "not-audio"],
    ["no bytes", () => audio(Buffer.alloc(0)), "empty"],
    [
      "a declared length over the cap",
      () =>
        new Response(MP3, { headers: { "content-type": "audio/mpeg", "content-length": String(51 * 1024 * 1024) } }),
      "too-large",
    ],
    ["a stream past the cap", () => endless(), "too-large"],
  ];
  for (const [what, answer, code] of notAudio) {
    it(`refuses ${what} and delivers nothing`, async () => {
      fakeFetch(answer);
      const { ctx, delivered } = await context(KEY);
      await assert.rejects(speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits().io), coded(code));
      assert.deepEqual(delivered, {});
    });
  }

  it("reaches only api.elevenlabs.io, over HTTPS, never following a redirect", async () => {
    const seen = fakeFetch(audio(), audio(), Response.json({ voices: [], has_more: false }));
    const { ctx } = await context(KEY);
    await speak({ text: "a", voice: VOICE, name: "a.mp3" }, ctx, waits().io);
    await soundEffect({ text: "a", name: "b.mp3" }, ctx, waits().io);
    await voices({}, ctx, waits().io);
    for (const request of seen) {
      assert.equal(new URL(request.url).origin, "https://api.elevenlabs.io");
      assert.equal(request.init.redirect, "error");
    }
  });
});

describe("the ElevenLabs plugin's key", () => {
  it("keeps a key only once ElevenLabs accepts it", async () => {
    const seen = fakeFetch(refused(401, "invalid_api_key"));
    const refusedKey = await context(null);
    await assert.rejects(
      connect({ key: "sk_refused_key_0123456789" }, refusedKey.ctx, waits().io),
      coded("key-refused"),
    );
    assert.ok(!refusedKey.calls.includes("credentials.write"));
    assert.equal(seen[0]?.url, "https://api.elevenlabs.io/v2/voices?page_size=1&include_total_count=false");
    fakeFetch(Response.json({ voices: [], has_more: false }));
    const accepted = await context(null);
    assert.deepEqual(await connect({ key: "sk_good_key_0123456789" }, accepted.ctx, waits().io), { connected: true });
    assert.ok(accepted.calls.includes("credentials.write"));
  });

  it("keeps a real key limited to other endpoints, in the current and the older answer", async () => {
    const limited = [
      refused(403, "insufficient_permissions"),
      Response.json({ detail: { status: "missing_permissions" } }, { status: 401 }),
    ];
    for (const answer of limited) {
      fakeFetch(answer);
      const { ctx, calls } = await context(null);
      assert.deepEqual(await connect({ key: "sk_scoped_key_0123456789" }, ctx, waits().io), { connected: true });
      assert.ok(calls.includes("credentials.write"));
    }
  });

  it("refuses a pasted key that is not one, before asking ElevenLabs", async () => {
    const seen = fakeFetch(audio());
    const { ctx } = await context(null);
    for (const key of ["short", "sk_has spaces in it 0123", 42]) {
      await assert.rejects(connect({ key }, ctx), coded("bad-key"));
    }
    assert.equal(seen.length, 0);
  });

  it("shows the key masked in Save's dialog, never whole", () => {
    const shown = review("connect", { key: "sk_secretpart_0123456789" });
    assert.equal(shown.detail, "Key: sk_…6789");
    assert.ok(!JSON.stringify(shown).includes("secretpart"));
  });

  it("refuses a tool or action it does not have, with a code", async () => {
    const { tool, action } = await activate({} as never);
    assert.ok(tool && action);
    const { ctx } = await context(KEY);
    await assert.rejects(tool("delete-account", {}, ctx as never), coded("unknown-tool"));
    await assert.rejects(action("export-key", {}, ctx as never), coded("unknown-action"));
  });
});

/** An audio answer that never ends: 1 MiB chunks past any cap. */
function endless() {
  const chunk = new Uint8Array(1024 * 1024);
  chunk.set(MP3);
  let sent = 0;
  const body = new ReadableStream({
    pull(controller) {
      sent += 1;
      if (sent > 200) controller.close();
      else controller.enqueue(chunk);
    },
  });
  return new Response(body, { headers: { "content-type": "audio/mpeg" } });
}

describe("the ElevenLabs plugin through the browser's Downloads", () => {
  /** A home folder with a Downloads folder holding `files` (name → age in ms, and bytes). */
  async function home(files: Record<string, number | [number, Buffer]>) {
    const dir = await tmpDir("studio-elevenlabs-home-");
    const downloads = path.join(dir, "Downloads");
    await mkdir(downloads);
    for (const [name, spec] of Object.entries(files)) {
      const [age, bytes] = Array.isArray(spec) ? spec : [spec, MP3];
      const file = path.join(downloads, name);
      await writeFile(file, bytes);
      const when = new Date(Date.now() - age);
      await utimes(file, when, when);
    }
    return dir;
  }

  it("lists only fresh audio files, newest first", async () => {
    const dir = await home({ "old.mp3": HOURS_3_MS, "fresh.mp3": 1000, "notes.txt": 0, "newer.wav": [0, WAV] });
    const listed = (await recentDownloads(dir)).map((f: { file: string }) => f.file);
    assert.deepEqual(listed, ["newer.wav", "fresh.mp3"]);
  });

  it("imports a fresh file under the game's name, with provenance", async () => {
    const dir = await home({ "ElevenLabs_2026-12-10_sfx.mp3": 1000 });
    const { ctx, delivered } = await context(null);
    const answer = await importDownload(
      { file: "ElevenLabs_2026-12-10_sfx.mp3", name: "door_creak", kind: "sound-effect", prompt: "a door" },
      ctx,
      dir,
    );
    assert.deepEqual(delivered["door_creak.mp3"], MP3);
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.match(provenance.source, /Download button/);
    assert.equal(provenance.sha256, createHash("sha256").update(MP3).digest("hex"));
    assert.deepEqual([provenance.kind, provenance.prompt], ["sound-effect", "a door"]);
    assert.match(answer.jobId, UUID);
  });

  it("imports a WAV as a WAV", async () => {
    const dir = await home({ "theme.wav": [1000, WAV] });
    const { ctx, delivered } = await context(null);
    await importDownload({ file: "theme.wav", name: "theme", kind: "music" }, ctx, dir);
    assert.deepEqual(delivered["theme.wav"], WAV);
  });

  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["a path out of Downloads", { file: "../secret.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["a backslash path out of Downloads", { file: "..\\secret.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["an absolute path", { file: "C:\\Windows\\win.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["a stream of a file", { file: "fresh.mp3:hidden.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["a Windows device", { file: "NUL.mp3", name: "a", kind: "voice" }, "bad-file"],
    ["a file name that is no string", { file: 7, name: "a", kind: "voice" }, "bad-file"],
    ["a file that is not audio", { file: "notes.txt", name: "a", kind: "voice" }, "bad-file"],
    ["an .mp3 that is not audio", { file: "fake.mp3", name: "a", kind: "voice" }, "not-audio"],
    ["a WAV named .mp3", { file: "wave.mp3", name: "a", kind: "voice" }, "not-audio"],
    ["an old file", { file: "old.mp3", name: "a", kind: "voice" }, "stale"],
    ["a missing file", { file: "nothing.mp3", name: "a", kind: "voice" }, "not-found"],
    ["a game name with a folder", { file: "fresh.mp3", name: "../x", kind: "voice" }, "bad-name"],
    ["Windows' AUX as game name", { file: "fresh.mp3", name: "aux", kind: "voice" }, "bad-name"],
    ["an unknown kind", { file: "fresh.mp3", name: "a", kind: "speech" }, "bad-kind"],
    ["no kind", { file: "fresh.mp3", name: "a" }, "bad-kind"],
    ["a prompt that is no string", { file: "fresh.mp3", name: "a", kind: "voice", prompt: 5 }, "bad-args"],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} and delivers nothing`, async () => {
      const dir = await home({
        "old.mp3": HOURS_3_MS,
        "fresh.mp3": 1000,
        "notes.txt": 0,
        "fake.mp3": [0, Buffer.from("<html>not audio</html>")],
        "wave.mp3": [0, WAV],
      });
      await writeFile(path.join(dir, "secret.mp3"), MP3);
      const { ctx, delivered, calls } = await context(null);
      await assert.rejects(importDownload(args, ctx, dir), coded(code));
      assert.deepEqual(delivered, {});
      assert.ok(!calls.includes("assets.deliver"));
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
