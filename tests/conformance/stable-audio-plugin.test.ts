/**
 * The bundled Sound effects (Stable Audio) plugin's backend: a computer that can't run it is told so
 * before a byte is downloaded, every download is the pinned file or nothing, a redirect is followed
 * only to its publisher, the install is moved into place only once its Python answers, and sounds
 * made by the model's process (a fake one here) arrive cut, named and with provenance. Nothing here
 * starts a program or reaches the network.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  cancelInstall,
  createStableAudio,
  InstallPhase,
  install,
  makeSound,
  remove,
  SoundRefusal,
  Support,
  soundRequest,
  status,
  threadsFor,
  trySound,
} from "../../src/plugins/stable-audio/backend.mjs";
import { allowedRedirect } from "../../src/plugins/stable-audio/lib/download.mjs";
import { PINNED_FILES } from "../../src/plugins/stable-audio/lib/pins.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const RATE = 44100;
const CDN = "https://us.aws.cdn.hf.co/file";
const HF = "https://huggingface.co/stabilityai/model/resolve/1";

type Pinned = { kind: string; file: string; url: string; bytes: number; sha256: string };
type Run = { program: string; args: string[]; env: Record<string, string>; job?: Job };
type Job = {
  mode: string;
  prompt: string;
  seconds: number;
  seeds: number[];
  outputs: string[];
  threads: number;
  files: Array<{ ogg: string }>;
};
type Ran = { code: number; output: string; timedOut: boolean };
type Answer = (url: string, range: string | null) => Response | Promise<Response>;

const coded = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};
const bytesFor = (file: string) => Buffer.from(`the bytes of ${file}`.repeat(50));

/** A small stand-in for every pinned file, with its true size and digest. */
const FILES: Pinned[] = PINNED_FILES.map((pinned: Pinned) => {
  const bytes = bytesFor(pinned.file);
  const url = pinned.kind === "model" ? `${HF}/${pinned.file}` : pinned.url;
  return { ...pinned, url, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
});

/** The publishers' servers: the models' host sends on to its file host, and each honours a range. */
const publishers: Answer = (url, range) => {
  if (url.startsWith(HF)) return new Response(null, { status: 302, headers: { location: url.replace(HF, CDN) } });
  const bytes = bytesFor(url.split("/").pop() ?? "");
  const from = Number(/^bytes=(\d+)-$/.exec(range ?? "")?.[1] ?? 0);
  if (from === 0) return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
  const headers = { "content-range": `bytes ${from}-${bytes.length - 1}/${bytes.length}` };
  return new Response(bytes.subarray(from), { status: 206, headers });
};

/** A raw recording with one hit in it, as the model's process writes it. */
function recording(seconds: number, peak: number) {
  const samples = new Float32Array(seconds * RATE * 2);
  for (let i = 0; i < RATE / 5; i++) {
    const value = peak * Math.exp(-i / 1500) * Math.cos(i * 0.2);
    samples.set([value, value], (RATE / 4 + i) * 2);
  }
  return Buffer.from(samples.buffer);
}

/** What tar.exe and the model's Python do here: unpack a Python folder, and write what the job asks. */
async function fakeProgram(run: Run, peaks: (seed: number) => number): Promise<Ran> {
  const done = { code: 0, output: "", timedOut: false };
  if (run.program === "tar.exe") {
    const folder = run.args.at(-1) ?? "";
    if (folder.endsWith("python")) {
      await writeFile(path.join(folder, "python.exe"), "");
      await writeFile(path.join(folder, "python313._pth"), "python313.zip\r\n.\r\n");
    }
    return done;
  }
  const { job } = run;
  for (const [i, output] of (job?.outputs ?? []).entries())
    await writeFile(output, recording(job?.seconds ?? 0, peaks(job?.seeds[i] ?? 0)));
  for (const file of job?.files ?? []) await writeFile(file.ogg, "OggS");
  await writeFile(path.join(path.dirname(run.args.at(-1) ?? ""), "result.json"), '{"ok": true}');
  return done;
}

/** A program that runs until it is stopped, as the real one does: at once when it already is. */
async function untilStopped(_run: Run, signal?: AbortSignal): Promise<null> {
  signal?.throwIfAborted();
  await new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
  });
  return null;
}

/** A backend on a fake computer; `program` answers a run instead of {@link fakeProgram} when it returns something. */
function fakeComputer(
  options: {
    missing?: string[];
    platform?: string;
    free?: number;
    memory?: number;
    answer?: Answer;
    peaks?: (seed: number) => number;
    program?: (run: Run, signal?: AbortSignal) => Promise<Ran | null>;
  } = {},
) {
  const runs: Run[] = [];
  const seen: string[] = [];
  const deps = {
    files: FILES,
    platform: options.platform ?? "win32",
    arch: "x64",
    systemRoot: "C:\\Windows",
    cores: 16,
    env: { SystemRoot: "C:\\Windows", HF_TOKEN: "secret", GENEX_KEY: "secret", PYTHONPATH: "C:\\evil" },
    now: () => 1_000_000,
    wait: async () => {},
    later: () => () => {},
    hasFile: async (file: string) => !options.missing?.some((dll) => file.endsWith(dll)),
    freeMemory: () => options.memory ?? 16e9,
    freeBytes: async () => options.free ?? 100e9,
    run: async (file: string, args: string[], opts: { env: Record<string, string>; signal?: AbortSignal }) => {
      const program = file.split(/[\\/]/).pop() ?? "";
      const job = program === "python.exe" ? JSON.parse(await readFile(args.at(-1) ?? "", "utf8")) : undefined;
      const run = { program, args, env: opts.env, job };
      runs.push(run);
      const special = await options.program?.(run, opts.signal);
      return special ?? fakeProgram(run, options.peaks ?? (() => 0.5));
    },
    fetch: async (url: string, init?: RequestInit) => {
      assert.equal(init?.redirect, "manual");
      seen.push(url);
      return (options.answer ?? publishers)(url, new Headers(init?.headers).get("range"));
    },
  };
  return { plugin: createStableAudio(deps), runs, seen };
}

/** A plugin call's context: storage in a temporary folder, delivery copied aside so a test can read it. */
async function context(installed: boolean) {
  const root = await tmpDir("studio-stable-audio-");
  if (installed) {
    await mkdir(path.join(root, "app", "python"), { recursive: true });
    await mkdir(path.join(root, "app", "models"), { recursive: true });
    await writeFile(path.join(root, "app", "python", "python.exe"), "");
    for (const { kind, file } of FILES)
      if (kind === "model") await writeFile(path.join(root, "app", "models", file), bytesFor(file));
  }
  const delivered: Record<string, Buffer> = {};
  const jobs: string[] = [];
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string; jobId: string }) => {
      if (method === "storage.root") return root;
      assert.ok(method === "assets.deliver" && args);
      jobs.push(args.jobId);
      for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
      return Object.keys(delivered).map((name) => `assets/stable-audio/${args.jobId}/${name}`);
    },
  };
  return { root, ctx, delivered, jobs };
}

/** Installs against `options` and waits for the end. */
async function installed(
  options: Parameters<typeof fakeComputer>[0] = {},
  before?: (root: string) => Promise<unknown>,
) {
  const computer = fakeComputer(options);
  const { root, ctx } = await context(false);
  await before?.(root);
  const answer = await install(computer.plugin, ctx);
  await computer.plugin.job?.done;
  return { ...computer, root, ctx, answer, shown: await status(computer.plugin, ctx) };
}

const SHOT = { prompt: "one revolver shot", seconds: 0.5, name: "shot" };

describe("the Sound effects plugin on a computer that can't run it", () => {
  it("says so on another system, and downloads and starts nothing", async () => {
    const { plugin, runs, seen } = fakeComputer({ platform: "darwin" });
    const { ctx } = await context(true);
    assert.equal((await status(plugin, ctx)).support, Support.OtherSystem);
    await assert.rejects(install(plugin, ctx), coded(SoundRefusal.Unsupported));
    await assert.rejects(makeSound(plugin, SHOT, ctx), coded(SoundRefusal.Unsupported));
    assert.deepEqual([runs, seen], [[], []]);
  });

  for (const dll of ["msvcp140.dll", "vcruntime140_threads.dll"])
    it(`names Microsoft's installer when ${dll} is missing, before anything is downloaded`, async () => {
      const { answer, seen, plugin, ctx } = await installed({ missing: [dll] });
      assert.equal(answer.started, false);
      assert.equal(answer.refusal.code, SoundRefusal.MissingRuntime);
      assert.equal(answer.refusal.url, "https://aka.ms/vs/17/release/vc_redist.x64.exe");
      await assert.rejects(makeSound(plugin, SHOT, ctx), coded(SoundRefusal.MissingRuntime));
      assert.deepEqual(seen, []);
    });

  it("says how much room an install needs and the drive has, before anything is downloaded", async () => {
    const { answer, seen } = await installed({ free: 1e9 });
    assert.equal(answer.refusal.code, SoundRefusal.LowDisk);
    assert.equal(answer.refusal.freeBytes, 1e9);
    assert.ok(answer.refusal.needBytes > answer.refusal.freeBytes);
    assert.deepEqual(seen, []);
  });

  it("refuses a sound with too little free memory, and before an install", async () => {
    const low = fakeComputer({ memory: 1e9 });
    await assert.rejects(makeSound(low.plugin, SHOT, (await context(true)).ctx), coded(SoundRefusal.LowMemory));
    const bare = fakeComputer();
    await assert.rejects(makeSound(bare.plugin, SHOT, (await context(false)).ctx), coded(SoundRefusal.NotInstalled));
    assert.deepEqual([low.runs, bare.runs], [[], []]);
  });
});

describe("the Sound effects plugin's install", () => {
  it("downloads every pinned file, checks its Python, and only then puts it in place", async () => {
    let storage = "";
    let inPlaceAtCheck = true;
    const { shown, root, runs, answer } = await installed(
      {
        program: async (run) => {
          if (run.job?.mode === "check") inPlaceAtCheck = existsSync(path.join(storage, "app"));
          return null;
        },
      },
      async (folder) => {
        storage = folder;
      },
    );
    assert.equal(answer.started, true);
    assert.equal(shown.installation?.phase, InstallPhase.Ready, shown.installation?.error);
    assert.equal(inPlaceAtCheck, false);
    assert.equal(shown.installed?.path, path.join(root, "app"));
    for (const gone of ["download", "app.unpacking"]) assert.equal(existsSync(path.join(root, gone)), false, gone);
    assert.equal(
      runs.filter((run) => run.program === "tar.exe").length,
      FILES.filter((f) => f.kind !== "model").length,
    );
    const pth = await readFile(path.join(root, "app", "python", "python313._pth"), "utf8");
    assert.deepEqual(pth.split("\r\n"), ["python313.zip", ".", "..\\site", ""]);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.deepEqual(
      state.accepted.licenses.map((license: { url: string }) => license.url),
      ["https://stability.ai/community-license-agreement", "https://gemma.ai/resources/terms/"],
    );
  });

  it("goes on where a partial download ended, and takes a whole one as it is", async () => {
    const [first, second] = FILES as [Pinned, Pinned];
    const asked: Array<[string, string | null]> = [];
    const { shown } = await installed(
      {
        answer: (url, range) => {
          asked.push([url, range]);
          return publishers(url, range);
        },
      },
      async (root) => {
        await mkdir(path.join(root, "download"));
        await writeFile(path.join(root, "download", first.file), bytesFor(first.file));
        await writeFile(path.join(root, "download", second.file), bytesFor(second.file).subarray(0, 100));
      },
    );
    assert.equal(shown.installation?.phase, InstallPhase.Ready, shown.installation?.error);
    assert.ok(!asked.some(([url]) => url === first.url));
    assert.deepEqual(
      asked.find(([url]) => url === second.url),
      [second.url, "bytes=100-"],
    );
  });

  const size = (FILES[0] as Pinned).bytes;
  const wrong = Buffer.alloc(size, 1);
  const range = (value: string) => new Response("x", { status: 206, headers: { "content-range": value } });
  const hostile: Array<[string, number, () => Response, string]> = [
    ["another size", 0, () => new Response("x", { headers: { "content-length": "1" } }), SoundRefusal.PackageChanged],
    ["more bytes than it said", 0, () => new Response(Buffer.alloc(size + 1)), SoundRefusal.PackageChanged],
    ["the right size and other bytes", 0, () => new Response(wrong), SoundRefusal.BadPackage],
    ["an error page", 0, () => new Response("no", { status: 503 }), SoundRefusal.DownloadFailed],
    ["too few bytes", 0, () => new Response("x"), SoundRefusal.DownloadFailed],
    ["a range of another file", 10, () => range("bytes 10-99/100"), SoundRefusal.PackageChanged],
    ["a range from elsewhere", 10, () => range(`bytes 5-${size - 1}/${size}`), SoundRefusal.DownloadFailed],
    ["a range without its place", 10, () => new Response("x", { status: 206 }), SoundRefusal.DownloadFailed],
    [
      "a redirect to a stranger",
      0,
      () => new Response(null, { status: 302, headers: { location: "https://evil.example/python.zip" } }),
      SoundRefusal.DownloadFailed,
    ],
  ];
  for (const [what, have, answer, code] of hostile)
    it(`installs nothing from ${what}`, async () => {
      const { shown, root, runs, seen } = await installed({ answer }, async (folder) => {
        if (have === 0) return;
        await mkdir(path.join(folder, "download"));
        await writeFile(path.join(folder, "download", (FILES[0] as Pinned).file), Buffer.alloc(have));
      });
      assert.equal(shown.installation?.phase, InstallPhase.Failed);
      assert.equal(shown.installation?.errorCode, code);
      assert.equal(shown.installed, null);
      assert.deepEqual(runs, [], "nothing was unpacked or run");
      assert.equal(seen.length, 1);
      assert.equal(existsSync(path.join(root, "app")), false);
    });

  it("follows a redirect only to the same publisher over https", () => {
    const file = `${HF}/dit.tflite`;
    for (const to of [`${CDN}/x`, "https://cdn-lfs.hf.co/x?sig=1", "https://huggingface.co/api/x", "/other"])
      assert.ok(allowedRedirect(file, to), to);
    for (const to of [
      "http://us.aws.cdn.hf.co/x",
      "https://hf.co.evil.example/x",
      "https://evilhf.co/x",
      "https://us.aws.cdn.hf.co:8443/x",
      "https://user:pass@us.aws.cdn.hf.co/x",
      "file:///C:/Windows/x",
      "//evil.example/x",
      "",
      null,
    ])
      assert.equal(allowedRedirect(file, to), null, String(to));
    assert.equal(allowedRedirect("https://files.pythonhosted.org/a.whl", `${CDN}/x`), null);
  });

  it("puts nothing in place when its Python can't load the model's libraries, and keeps the downloads", async () => {
    const { shown, root } = await installed({
      program: async (run) =>
        run.job?.mode === "check" ? { code: 1, output: "DLL load failed", timedOut: false } : null,
    });
    assert.equal(shown.installation?.errorCode, SoundRefusal.RunnerFailed);
    assert.equal(shown.installed, null);
    assert.equal(existsSync(path.join(root, "app.unpacking")), false);
    assert.equal((await readdir(path.join(root, "download"))).length, FILES.length);
  });

  it("stops when cancelled, keeps what it has, and says so", async () => {
    const { plugin } = fakeComputer({
      program: untilStopped,
    });
    const { root, ctx } = await context(false);
    await install(plugin, ctx);
    while (plugin.job?.phase !== InstallPhase.Unpacking) await new Promise(setImmediate);
    const shown = await cancelInstall(plugin, ctx);
    assert.equal(shown.installation?.phase, InstallPhase.Cancelled);
    assert.equal((await readdir(path.join(root, "download"))).length, FILES.length);
  });
});

describe("the Sound effects plugin's sounds", () => {
  it("delivers each variant as its own WAV, cut to the sound, with provenance that can make it again", async () => {
    const { plugin, runs } = fakeComputer();
    const { ctx, delivered, root } = await context(true);
    const answer = await makeSound(plugin, { ...SHOT, variants: 3, seed: 7 }, ctx);
    assert.deepEqual(Object.keys(delivered).sort(), ["provenance.json", "shot_1.wav", "shot_2.wav", "shot_3.wav"]);
    assert.deepEqual(
      answer.sounds.map((sound: { seed: number }) => sound.seed),
      [7, 8, 9],
    );
    for (const sound of answer.sounds) assert.ok(sound.seconds > 0.1 && sound.seconds <= 0.5, String(sound.seconds));
    assert.equal(delivered["shot_1.wav"]?.subarray(0, 4).toString(), "RIFF");
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.match(provenance.prompt, /one revolver shot/);
    const digest = createHash("sha256")
      .update(delivered["shot_2.wav"] ?? "")
      .digest("hex");
    assert.equal(provenance.files[1].sha256, digest);
    assert.equal(provenance.files[1].seed, 8);
    assert.equal(runs.length, 1, "one process makes all variants");
    assert.deepEqual(await readdir(path.join(root, "staging")), [], "its own files are gone");
  });

  it("names a single sound without a number, and delivers the formats asked for", async () => {
    for (const [format, expected] of [
      [undefined, ["shot.wav"]],
      ["ogg", ["shot.ogg"]],
      ["both", ["shot.ogg", "shot.wav"]],
    ] as const) {
      const { ctx, delivered } = await context(true);
      await makeSound(fakeComputer().plugin, { ...SHOT, ...(format ? { format } : {}) }, ctx);
      assert.deepEqual(Object.keys(delivered).sort(), ["provenance.json", ...expected], String(format));
    }
  });

  it("puts every call's sounds in a folder of its own, so the same name never replaces a file", async () => {
    const { plugin } = fakeComputer();
    const { ctx, jobs } = await context(true);
    await makeSound(plugin, SHOT, ctx);
    await makeSound(plugin, SHOT, ctx);
    assert.equal(new Set(jobs).size, 2);
  });

  it("leaves out a silent variant and names its seed; with none left it delivers nothing", async () => {
    const some = fakeComputer({ peaks: (seed) => (seed === 8 ? 0 : 0.5) });
    const answer = await makeSound(some.plugin, { ...SHOT, variants: 3, seed: 7 }, (await context(true)).ctx);
    assert.deepEqual(
      answer.sounds.map((sound: { seed: number }) => sound.seed),
      [7, 9],
    );
    assert.deepEqual(answer.skipped, [{ seed: 8, code: "silent" }]);
    const { ctx, jobs } = await context(true);
    await assert.rejects(makeSound(fakeComputer({ peaks: () => 0 }).plugin, SHOT, ctx), coded(SoundRefusal.NoSound));
    assert.deepEqual(jobs, []);
  });

  it("gives the model's process a capped number of threads and none of Genex's or the person's settings", async () => {
    const { plugin, runs } = fakeComputer();
    await makeSound(plugin, SHOT, (await context(true)).ctx);
    assert.equal(runs[0]?.job?.threads, 4);
    assert.deepEqual(runs[0]?.env, { SystemRoot: "C:\\Windows", Path: "C:\\Windows\\System32" });
    assert.deepEqual([1, 2, 4, 8, 64].map(threadsFor), [1, 1, 2, 4, 4]);
  });

  it("answers a process that ran out of memory, failed or took too long with a code, and cleans up after it", async () => {
    const ends: Array<[string, Ran, string | null]> = [
      [SoundRefusal.OutOfMemory, { code: 0, output: "", timedOut: false }, '{"ok":false,"code":"out-of-memory"}'],
      [SoundRefusal.RunnerFailed, { code: 1, output: "crashed", timedOut: false }, null],
      [SoundRefusal.TimedOut, { code: 1, output: "", timedOut: true }, null],
    ];
    for (const [code, ran, result] of ends) {
      const { root, ctx, jobs } = await context(true);
      const cache = path.join(root, "app", "models", "dit_w8a8.tflite.xnnwc");
      await writeFile(cache, "half written");
      const { plugin } = fakeComputer({
        program: async (run) => {
          if (result) await writeFile(path.join(path.dirname(run.args.at(-1) ?? ""), "result.json"), result);
          return ran;
        },
      });
      await assert.rejects(makeSound(plugin, SHOT, ctx), coded(code));
      assert.deepEqual(jobs, []);
      assert.equal(existsSync(cache), false, "a half-written cache is never used again");
      assert.deepEqual(await readdir(path.join(root, "staging")), []);
    }
  });

  it("makes one sound at a time, and goes on after one that failed", async () => {
    let running = 0;
    let most = 0;
    let first = true;
    const { plugin } = fakeComputer({
      program: async () => {
        most = Math.max(most, ++running);
        await new Promise(setImmediate);
        running--;
        const fail = first;
        first = false;
        return fail ? { code: 1, output: "", timedOut: false } : null;
      },
    });
    const { ctx } = await context(true);
    const ends = await Promise.allSettled([1, 2, 3].map(() => makeSound(plugin, SHOT, ctx)));
    assert.deepEqual(ends.map((end) => end.status).sort(), ["fulfilled", "fulfilled", "rejected"]);
    assert.equal(most, 1);
  });

  it("ends a sound under way when the model is removed, then deletes it all", async () => {
    const { plugin, runs } = fakeComputer({
      program: untilStopped,
    });
    const { root, ctx } = await context(true);
    const making = assert.rejects(makeSound(plugin, SHOT, ctx));
    while (runs.length === 0) await new Promise(setImmediate);
    const shown = await remove(plugin, ctx);
    await making;
    assert.equal(shown.installed, null);
    assert.deepEqual(await readdir(root), []);
  });

  it("answers the page's try with WAVs it can play, and delivers nothing", async () => {
    const { ctx, jobs } = await context(true);
    const answer = await trySound(fakeComputer().plugin, { prompt: "a door", seconds: 1, variants: 2, seed: 3 }, ctx);
    assert.deepEqual(
      answer.sounds.map((sound: { seed: number }) => sound.seed),
      [3, 4],
    );
    for (const sound of answer.sounds) assert.equal(Buffer.from(sound.wav, "base64").subarray(0, 4).toString(), "RIFF");
    assert.deepEqual(jobs, []);
  });

  it("answers the page's try that can't be made with the refusal's code and numbers, which the page says itself", async () => {
    const { plugin } = fakeComputer({ memory: 1e9 });
    const { refusal } = await trySound(plugin, { prompt: "a door", seconds: 1 }, (await context(true)).ctx);
    assert.equal(refusal.code, SoundRefusal.LowMemory);
    assert.equal(refusal.freeBytes, 1e9);
    assert.ok(refusal.needBytes > refusal.freeBytes);
  });
});

describe("a sound request", () => {
  it("is refused whole, before anything runs, when a part of it is wrong", async () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      [SoundRefusal.BadArgs, { prompt: " " }],
      [SoundRefusal.BadArgs, { prompt: "x".repeat(601) }],
      [SoundRefusal.BadArgs, { seconds: 0.2 }],
      [SoundRefusal.BadArgs, { seconds: 31 }],
      [SoundRefusal.BadArgs, { seconds: "1" }],
      [SoundRefusal.BadArgs, { seconds: Number.NaN }],
      [SoundRefusal.BadArgs, { variants: 7 }],
      [SoundRefusal.BadArgs, { variants: 1.5 }],
      [SoundRefusal.BadArgs, { seed: -1 }],
      [SoundRefusal.BadArgs, { seed: 2 ** 32 }],
      [SoundRefusal.BadArgs, { loop: "yes" }],
      [SoundRefusal.BadArgs, { format: "mp3" }],
      ...["../shot", "a/b", "a\\b", "shot.wav", "", "CON", "nul", ".hidden", "x".repeat(59), 5].map(
        (name): [string, Record<string, unknown>] => [SoundRefusal.BadName, { name }],
      ),
    ];
    const { plugin, runs } = fakeComputer();
    const { ctx } = await context(true);
    for (const [code, change] of bad)
      await assert.rejects(makeSound(plugin, { ...SHOT, ...change }, ctx), coded(code), JSON.stringify(change));
    await assert.rejects(makeSound(plugin, undefined, ctx), coded(SoundRefusal.BadArgs));
    assert.deepEqual(runs, []);
  });

  it("gets seeds of its own when none is given, and wraps them at the largest", () => {
    assert.equal(new Set(soundRequest({ ...SHOT, variants: 6 }).seeds).size, 6);
    assert.deepEqual(soundRequest({ ...SHOT, variants: 2, seed: 2 ** 32 - 1 }).seeds, [2 ** 32 - 1, 0]);
  });
});
