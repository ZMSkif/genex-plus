/**
 * The bundled ACE-Step Music plugin's backend: a computer without a usable NVIDIA GPU is told plainly
 * that it isn't supported, a missing install is refused before anything starts, bad arguments are
 * refused before any request, and a track made by the local server (a fake one here) arrives as an
 * MP3 with provenance. Nothing here starts a program or reaches the real 127.0.0.1:8001.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AceStepRefusal,
  audioRoute,
  createAceStep,
  GpuState,
  gpuVerdict,
  install,
  makeMusic,
  parseGpus,
  status,
} from "../../src/plugins/ace-step/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const SERVER = "http://127.0.0.1:8001";
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6]);
const RTX_5070_TI = "NVIDIA GeForce RTX 5070 Ti, 16303, 621.40\r\n";
const POLL_MS = 2000;

type Run = { file: string; args: string[] };
type Started = { file: string; args: string[]; cwd: string };
type Seen = { url: string; body: unknown };
type Answer = (url: string, body: unknown) => Response | Promise<Response>;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const wrapped = (data: unknown) => json({ data, code: 200, error: null, timestamp: 0, extra: null });
const refused = () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED"));
const healthy = () => wrapped({ status: "ok", service: "ACE-Step API", version: "1.0" });

/**
 * A backend on a fake computer: nvidia-smi answers `smi` (null: there is none; an Error: it fails),
 * the clock moves only when the backend waits, `later` records the timers it arms, `start` records
 * the program it would run, and `fetch` answers from `answer`, recording every request.
 */
function fakeComputer(options: { smi?: string | null | Error; free?: number; answer?: Answer }) {
  const runs: Run[] = [];
  const started: Started[] = [];
  const seen: Seen[] = [];
  const timers: number[] = [];
  let now = 1_000_000;
  const deps = {
    platform: "win32",
    systemRoot: "C:\\Windows",
    now: () => now,
    wait: async (ms: number) => {
      now += ms;
    },
    later: (ms: number) => {
      timers.push(ms);
      return () => {
        timers.splice(timers.indexOf(ms), 1);
      };
    },
    freeBytes: async () => options.free ?? 100e9,
    run: async (file: string, args: string[]) => {
      runs.push({ file, args });
      if (options.smi === null || options.smi === undefined)
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      if (options.smi instanceof Error) throw options.smi;
      return { code: 0, stdout: options.smi, stderr: "" };
    },
    start: (file: string, args: string[], opts: { cwd: string }) => {
      started.push({ file, args, cwd: opts.cwd });
      return { pid: 4242, exited: new Promise<number | null>(() => {}) };
    },
    fetch: async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      seen.push({ url: String(url), body });
      return (options.answer ?? refused)(String(url), body);
    },
  };
  return { plugin: createAceStep(deps), runs, started, seen, timers };
}

/** A plugin call's context: storage in a temporary folder, delivery copied aside so a test can read it. */
async function context(installed: boolean) {
  const root = await tmpDir("studio-ace-step-");
  if (installed) {
    await mkdir(path.join(root, "app", "python_embeded"), { recursive: true });
    await mkdir(path.join(root, "app", "acestep"), { recursive: true });
    await writeFile(path.join(root, "app", "python_embeded", "python.exe"), "");
    await writeFile(path.join(root, "app", "acestep", "api_server.py"), "");
  }
  const delivered: Record<string, Buffer> = {};
  const hostCalls: string[] = [];
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string }) => {
      hostCalls.push(method);
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) {
        for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
        return Object.keys(delivered).map((name) => `assets/${name}`);
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { root, ctx, delivered, hostCalls };
}

/** ACE-Step's API as the packaged server answers it: queued once, then done, with its audio URL. */
function aceStepServer(up: () => boolean): Answer {
  let queries = 0;
  return (url) => {
    if (!up()) return refused();
    if (url === `${SERVER}/health`) return healthy();
    if (url === `${SERVER}/release_task`) return wrapped({ task_id: "task-1", status: "queued", queue_position: 1 });
    if (url === `${SERVER}/query_result`) {
      queries++;
      if (queries === 1) return wrapped([{ task_id: "task-1", result: "[]", status: 0 }]);
      const result = [
        {
          file: "/v1/audio?path=C%3A%5Cace%5Ctmp%5Cabc.mp3",
          status: 1,
          metas: { bpm: 90, duration: 30 },
          seed_value: "1234",
          dit_model: "acestep-v15-turbo",
          lm_model: "acestep-5Hz-lm-0.6B",
        },
      ];
      return wrapped([{ task_id: "task-1", result: JSON.stringify(result), status: 1 }]);
    }
    if (url.startsWith(`${SERVER}/v1/audio?path=`)) return new Response(MP3);
    return json({ detail: "not found" }, 404);
  };
}

const coded = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

describe("the ACE-Step plugin on a computer that can't run it", () => {
  const computers: Array<[string, string | null, string]> = [
    ["no NVIDIA GPU (nvidia-smi is missing, as on AMD or Intel graphics)", null, GpuState.None],
    ["an NVIDIA GPU with 4 GB", "NVIDIA GeForce GTX 1650, 4096, 581.57\r\n", GpuState.TooSmall],
    ["a driver older than CUDA 12.8's", "NVIDIA GeForce RTX 3060, 12288, 552.22\r\n", GpuState.OldDriver],
  ];
  for (const [what, smi, state] of computers) {
    it(`says plainly that ${what} isn't supported, and makes nothing`, async () => {
      const { plugin, seen, started, runs } = fakeComputer({ smi });
      const { ctx } = await context(true);
      const shown = await status(plugin, ctx, true);
      assert.equal(shown.gpu.state, state);
      await assert.rejects(
        makeMusic(plugin, { prompt: "calm village", name: "a.mp3" }, ctx),
        (error: Error & { code?: string }) => {
          assert.equal(error.code, AceStepRefusal.Unsupported);
          assert.match(error.message, /isn't supported|older than|or newer/);
          return true;
        },
      );
      await assert.rejects(install(plugin, ctx), coded(AceStepRefusal.Unsupported));
      assert.equal(started.length, 0);
      assert.ok(!seen.some((request) => request.url !== `${SERVER}/health`), "only the status's health check");
      assert.ok(runs.every((run) => run.file === "C:\\Windows\\System32\\nvidia-smi.exe"));
    });
  }

  it("asks nvidia-smi by its absolute path for name, memory and driver", async () => {
    const { plugin, runs } = fakeComputer({ smi: RTX_5070_TI });
    await status(plugin, (await context(false)).ctx, true);
    assert.deepEqual(runs[0], {
      file: "C:\\Windows\\System32\\nvidia-smi.exe",
      args: ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
    });
  });

  it("says an nvidia-smi that fails is unknown, not missing, and asks it again next time", async () => {
    const { plugin, runs } = fakeComputer({ smi: Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }) });
    const { ctx } = await context(true);
    assert.equal((await status(plugin, ctx)).gpu.state, GpuState.ProbeFailed);
    await assert.rejects(makeMusic(plugin, { prompt: "p", name: "a.mp3" }, ctx), coded(AceStepRefusal.Unsupported));
    assert.equal(runs.length, 2, "a failed probe is not kept");
  });

  it("judges the largest of several GPUs", () => {
    const gpus = parseGpus(
      "Intel junk line\nNVIDIA GeForce GT 1030, 2048, 581.57\nNVIDIA GeForce RTX 5070 Ti, 16303, 621.40\n",
    );
    assert.equal(gpus.length, 2);
    const verdict = gpuVerdict(gpus);
    assert.equal(verdict.state, GpuState.Ready);
    assert.equal(verdict.name, "NVIDIA GeForce RTX 5070 Ti");
  });
});

describe("the ACE-Step plugin before ACE-Step is installed", () => {
  it("refuses make-music with not-installed and starts nothing", async () => {
    const { plugin, seen, started } = fakeComputer({ smi: RTX_5070_TI });
    const { ctx } = await context(false);
    await assert.rejects(
      makeMusic(plugin, { prompt: "calm village", name: "a.mp3" }, ctx),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, AceStepRefusal.NotInstalled);
        assert.match(error.message, /plugin's page/);
        return true;
      },
    );
    assert.equal(seen.length, 0);
    assert.equal(started.length, 0);
  });

  it("refuses to install on a drive without room for the package and its weights, before downloading", async () => {
    const { plugin, seen } = fakeComputer({ smi: RTX_5070_TI, free: 18e9 });
    const { ctx } = await context(false);
    await assert.rejects(install(plugin, ctx), (error: Error & { code?: string }) => {
      assert.equal(error.code, AceStepRefusal.LowDisk);
      assert.match(error.message, /about 21 GB free .* has 18 GB/);
      return true;
    });
    assert.equal(seen.length, 0);
  });
});

describe("the ACE-Step plugin's arguments", () => {
  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["an empty prompt", { prompt: "   ", name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["a missing prompt", { name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["a prompt over 1000 characters", { prompt: "x".repeat(1001), name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["lyrics that aren't text", { prompt: "p", lyrics: 7, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["lyrics over 4000 characters", { prompt: "p", lyrics: "l".repeat(4001), name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["9 seconds", { prompt: "p", seconds: 9, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["241 seconds", { prompt: "p", seconds: 241, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["seconds that aren't a number", { prompt: "p", seconds: "long", name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["a path as name", { prompt: "p", name: "../a.mp3" }, AceStepRefusal.BadName],
    ["a Windows path as name", { prompt: "p", name: "C:\\a.mp3" }, AceStepRefusal.BadName],
    ["another format", { prompt: "p", name: "a.wav" }, AceStepRefusal.BadName],
    ["no name", { prompt: "p" }, AceStepRefusal.BadName],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} before any request, probe or host call`, async () => {
      const { plugin, seen, started, runs } = fakeComputer({ smi: RTX_5070_TI, answer: aceStepServer(() => true) });
      const { ctx, hostCalls } = await context(true);
      await assert.rejects(makeMusic(plugin, args, ctx), coded(code));
      assert.deepEqual([seen.length, started.length, runs.length, hostCalls.length], [0, 0, 0, 0]);
    });
  }

  it("fetches audio only from the local server's own audio route", () => {
    assert.equal(audioRoute("/v1/audio?path=x.mp3"), "/v1/audio?path=x.mp3");
    assert.equal(audioRoute("C:\\ace\\tmp\\a.mp3"), "/v1/audio?path=C%3A%5Cace%5Ctmp%5Ca.mp3");
    for (const hostile of ["http://evil.example/a.mp3", "//evil/a.mp3", "\\\\server\\share\\a.mp3", "../a.mp3", "", 7])
      assert.throws(() => audioRoute(hostile), coded(AceStepRefusal.ServerError), String(hostile));
  });
});

describe("the ACE-Step plugin making a track", () => {
  it("starts the installed server, makes an instrumental track and delivers the MP3 with provenance", async () => {
    let up = false;
    const computer = fakeComputer({ smi: RTX_5070_TI, answer: aceStepServer(() => up) });
    const startNow = computer.plugin.deps.start;
    computer.plugin.deps.start = (file: string, args: string[], opts: { cwd: string }) => {
      up = true;
      return startNow(file, args, opts);
    };
    const { root, ctx, delivered } = await context(true);
    const answer = await makeMusic(
      computer.plugin,
      { prompt: " calm village, flute, 90 bpm ", seconds: 30, name: "village.mp3" },
      ctx,
    );

    assert.deepEqual(computer.started, [
      {
        file: path.join(root, "app", "python_embeded", "python.exe"),
        args: [path.join(root, "app", "acestep", "api_server.py"), "--host", "127.0.0.1", "--port", "8001"],
        cwd: path.join(root, "app"),
      },
    ]);
    assert.ok(
      computer.seen.every((request) => request.url.startsWith(`${SERVER}/`)),
      "only the local server",
    );
    const release = computer.seen.find((request) => request.url === `${SERVER}/release_task`);
    assert.deepEqual(release?.body, {
      prompt: "calm village, flute, 90 bpm",
      lyrics: "[Instrumental]",
      audio_duration: 30,
      audio_format: "mp3",
      batch_size: 1,
      thinking: true,
      use_random_seed: true,
    });

    assert.deepEqual(delivered["village.mp3"], MP3);
    const provenance = JSON.parse(delivered["provenance.json"].toString("utf8"));
    const sha256 = createHash("sha256").update(MP3).digest("hex");
    assert.equal(provenance.source, "ACE-Step 1.5, run locally on this computer");
    assert.match(provenance.license, /MIT/);
    assert.match(provenance.license, /commercially/);
    assert.equal(provenance.prompt, "calm village, flute, 90 bpm");
    assert.equal(provenance.seconds, 30);
    assert.equal(provenance.sha256, sha256);
    assert.equal(provenance.model, "acestep-v15-turbo");
    assert.equal(provenance.instrumental, true);
    assert.equal(provenance.file, "village.mp3");
    assert.deepEqual(answer.files.sort(), ["assets/provenance.json", "assets/village.mp3"]);
    assert.equal(answer.sha256, sha256);
    assert.deepEqual(await readdir(path.join(root, "staging")), [], "the staging folder is cleaned up");
  });

  it("starts one server for calls that come together, and arms the idle stop only once both tracks are done", async () => {
    let up = false;
    const computer = fakeComputer({ smi: RTX_5070_TI, answer: aceStepServer(() => up) });
    const startNow = computer.plugin.deps.start;
    computer.plugin.deps.start = (file: string, args: string[], opts: { cwd: string }) => {
      up = true;
      return startNow(file, args, opts);
    };
    const { ctx } = await context(true);
    const first = makeMusic(computer.plugin, { prompt: "village", name: "a.mp3" }, ctx);
    const second = makeMusic(computer.plugin, { prompt: "forest", name: "b.mp3" }, ctx);
    await Promise.all([first, second]);
    assert.equal(computer.started.length, 1);
    assert.deepEqual(computer.timers, [20 * 60 * 1000], "one idle stop, armed after the tracks");
  });

  it("answers server-starting while the server is still loading, without asking it for a track", async () => {
    const computer = fakeComputer({ smi: RTX_5070_TI, answer: () => refused() });
    const { ctx } = await context(true);
    const begun = computer.plugin.deps.now();
    await assert.rejects(
      makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
      coded(AceStepRefusal.ServerStarting),
    );
    assert.equal(computer.started.length, 1);
    assert.ok(computer.plugin.deps.now() - begun >= 3 * 60 * 1000, "it waited the server's start out");
    assert.ok(computer.seen.every((request) => request.url === `${SERVER}/health`));
    assert.ok(computer.seen.length > (3 * 60 * 1000) / POLL_MS);
    assert.deepEqual(
      computer.timers,
      [],
      "a server still starting (fetching its weights) is never stopped for being idle",
    );
  });

  it("sends nothing to another program that answers on ACE-Step's port", async () => {
    const computer = fakeComputer({
      smi: RTX_5070_TI,
      answer: (url) => (url === `${SERVER}/health` ? json({ hello: "not ace-step" }) : json({}, 500)),
    });
    const { ctx } = await context(true);
    await assert.rejects(
      makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
      coded(AceStepRefusal.NotAceStep),
    );
    assert.equal(computer.started.length, 0);
    assert.ok(computer.seen.every((request) => request.url === `${SERVER}/health`));
  });

  it("refuses a track ACE-Step failed, naming its reason", async () => {
    const failed = [{ file: "", status: 2, error: "CUDA out of memory" }];
    const computer = fakeComputer({
      smi: RTX_5070_TI,
      answer: (url) => {
        if (url === `${SERVER}/health`) return healthy();
        if (url === `${SERVER}/release_task`) return wrapped({ task_id: "task-2" });
        return wrapped([{ task_id: "task-2", result: JSON.stringify(failed), status: 2 }]);
      },
    });
    const { ctx, delivered } = await context(true);
    await assert.rejects(
      makeMusic(computer.plugin, { prompt: "p", name: "a.mp3", lyrics: "[Verse]\nla la" }, ctx),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, AceStepRefusal.GenerationFailed);
        assert.match(error.message, /CUDA out of memory/);
        return true;
      },
    );
    assert.equal(computer.started.length, 0, "a running server is used as it is");
    assert.deepEqual(Object.keys(delivered), []);
  });
});
