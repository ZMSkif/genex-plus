/**
 * The bundled Music (ACE-Step) plugin's backend: a computer without a usable NVIDIA GPU is told plainly
 * that it isn't supported, a missing install is refused before anything starts, bad arguments are
 * refused before any request, the package download checks what the server sends before it writes,
 * the local server is started with its own key and a clean environment, and a track made by that
 * server (a fake one here) arrives as an MP3 with provenance. Nothing here starts a program, reaches
 * the real 127.0.0.1:8001 or downloads the package.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AceStepRefusal,
  audioRoute,
  cancelInstall,
  createAceStep,
  downloadStart,
  GpuState,
  gpuVerdict,
  install,
  isMp3,
  makeMusic,
  parseGpus,
  remove,
  ServerState,
  startAction,
  status,
} from "../../src/plugins/ace-step/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const SERVER = "http://127.0.0.1:8001";
const PACKAGE_URL = "https://files.acemusic.ai/acemusic/win/ACE-Step-1.5.7z";
const PACKAGE_BYTES = 2_403_883_448;
const MP3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4, 5, 6]);
const RTX_5070_TI = "NVIDIA GeForce RTX 5070 Ti, 16303, 621.40\r\n";
const TAR_WITH_LZMA = "bsdtar 3.8.9 - libarchive 3.8.9 zlib/1.2.13.1-motley liblzma/5.8.3 bz2lib/1.0.8\r\n";
const POLL_MS = 2000;
const PID = 4242;

type Run = { file: string; args: string[] };
type Started = { file: string; args: string[]; cwd: string };
type Seen = { url: string; body: unknown; headers: Record<string, string> };
type Answer = (url: string, body: unknown, headers: Record<string, string>) => Response | Promise<Response>;

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const wrapped = (data: unknown) => json({ data, code: 200, error: null, timestamp: 0, extra: null });
const refused = () => Promise.reject(new TypeError("fetch failed: ECONNREFUSED"));
const healthy = () => wrapped({ status: "ok", service: "ACE-Step API", version: "1.0" });
const basename = (file: string) => file.split(/[\\/]/).pop() ?? "";

/**
 * A backend on a fake computer: nvidia-smi answers `smi` (null: there is none; an Error: it fails),
 * tar.exe answers `tar` to `--version`, PowerShell names `processPath` as the program a pid runs, the
 * clock moves only when the backend waits, `later` records the timers it arms, `start` records the
 * program it would run with its environment, and `fetch` answers from `answer`, recording every request.
 */
function fakeComputer(options: {
  smi?: string | null | Error;
  /** What nvidia-smi answers for total and free memory, asked just before a start; "" says nothing. */
  vram?: string;
  tar?: string;
  processPath?: string;
  free?: number;
  env?: Record<string, string>;
  answer?: Answer;
}) {
  const runs: Run[] = [];
  const started: Started[] = [];
  const envs: Array<Record<string, string>> = [];
  const seen: Seen[] = [];
  const timers: number[] = [];
  let exit: (code: number | null) => void = () => {};
  let now = 1_000_000;
  const deps = {
    platform: "win32",
    systemRoot: "C:\\Windows",
    env: options.env ?? { Path: "C:\\Windows\\System32", SystemRoot: "C:\\Windows" },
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
      const program = basename(file).toLowerCase();
      if (program === "tar.exe") return { code: 0, stdout: options.tar ?? TAR_WITH_LZMA, stderr: "" };
      if (program === "powershell.exe") return { code: 0, stdout: `${options.processPath ?? ""}\r\n`, stderr: "" };
      if (program === "taskkill.exe") {
        exit(1);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (options.smi === null || options.smi === undefined)
        throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      if (options.smi instanceof Error) throw options.smi;
      if (args[0] === "--query-gpu=memory.total,memory.free")
        return { code: 0, stdout: options.vram ?? "", stderr: "" };
      return { code: 0, stdout: options.smi, stderr: "" };
    },
    start: (file: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => {
      started.push({ file, args, cwd: opts.cwd });
      envs.push(opts.env);
      return { pid: PID, exited: new Promise<number | null>((resolve) => (exit = resolve)) };
    },
    fetch: async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      seen.push({ url: String(url), body, headers });
      return (options.answer ?? refused)(String(url), body, headers);
    },
  };
  return { plugin: createAceStep(deps), runs, started, envs, seen, timers };
}

/** A computer whose server comes up once the backend starts it, answering `answer` from then on. */
function serverComputer(answer: Answer, options: Parameters<typeof fakeComputer>[0] = {}) {
  let up = false;
  const computer = fakeComputer({
    smi: RTX_5070_TI,
    ...options,
    answer: (url, body, headers) => {
      if (!up) return refused();
      return answer(url, body, headers);
    },
  });
  const startNow = computer.plugin.deps.start;
  computer.plugin.deps.start = (file: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => {
    up = true;
    return startNow(file, args, opts);
  };
  return computer;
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
    host: async (method: string, args?: { output: string; jobId: string }) => {
      hostCalls.push(method);
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) {
        assert.match(args.jobId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
        return Object.keys(delivered).map((name) => `assets/${name}`);
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { root, ctx, delivered, hostCalls };
}

/** ACE-Step's API as its server answers it (docs/en/API.md): queued once, then done, with its audio URL. */
function aceStepApi(options: { audio?: () => Response; query?: (count: number) => Response | null } = {}): Answer {
  let queries = 0;
  return (url) => {
    if (url === `${SERVER}/health`) return healthy();
    if (url === `${SERVER}/release_task`) return wrapped({ task_id: "task-1", status: "queued", queue_position: 1 });
    if (url === `${SERVER}/query_result`) {
      queries++;
      const special = options.query?.(queries);
      if (special) return special;
      if (queries === 1) return wrapped([{ task_id: "task-1", result: "[]", status: 0 }]);
      const result = [
        {
          file: "/v1/audio?path=C%3A%5Cace%5Ctmp%5Cabc.mp3",
          status: 1,
          metas: { bpm: 90, duration: 30, keyscale: "C Major", timesignature: "4" },
          seed_value: "1234",
          dit_model: "acestep-v15-turbo",
          lm_model: "acestep-5Hz-lm-0.6B",
        },
      ];
      return wrapped([{ task_id: "task-1", result: JSON.stringify(result), status: 1 }]);
    }
    if (url.startsWith(`${SERVER}/v1/audio?path=`)) return options.audio?.() ?? new Response(MP3);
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
    ["an NVIDIA GPU with 2 GB", "NVIDIA GeForce GT 1030, 2048, 581.57\r\n", GpuState.TooSmall],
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

  it("takes ACE-Step's own floor: 4 GB cards run its music model, as their drivers report them", () => {
    // docs/en/INSTALL.md: VRAM ≥4GB for DiT-only mode; a nominal 4 GB card reports a little less.
    const cards: Array<[string, string]> = [
      ["NVIDIA GeForce GTX 1650, 4096, 581.57", GpuState.Ready],
      ["NVIDIA T600 Laptop GPU, 3910, 581.57", GpuState.Ready],
      ["NVIDIA GeForce MX450, 2048, 581.57", GpuState.TooSmall],
      ["NVIDIA GeForce GTX 1050, 3072, 581.57", GpuState.TooSmall],
    ];
    for (const [line, state] of cards) assert.equal(gpuVerdict(parseGpus(line)).state, state, line);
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
    const answer = await install(plugin, ctx);
    assert.equal(answer.started, false);
    assert.equal(answer.refusal.code, AceStepRefusal.LowDisk);
    assert.equal(answer.refusal.freeBytes, 18e9);
    assert.ok(answer.refusal.needBytes > 21e9 && answer.refusal.needBytes < 22e9, String(answer.refusal.needBytes));
    assert.match(answer.refusal.message, /about 22 GB free .* has 18 GB/);
    assert.ok(!seen.some((request) => request.url === PACKAGE_URL), "nothing downloaded");
  });

  it("refuses to install when Windows' tar can't read 7z (built without liblzma), before downloading", async () => {
    const { plugin, seen } = fakeComputer({
      smi: RTX_5070_TI,
      tar: "bsdtar 3.5.2 - libarchive 3.5.2 zlib/1.2.5.f-ipp\r\n",
    });
    const { ctx } = await context(false);
    const answer = await install(plugin, ctx);
    assert.equal(answer.started, false);
    assert.equal(answer.refusal.code, AceStepRefusal.NoUnpacker);
    assert.ok(!seen.some((request) => request.url === PACKAGE_URL), "nothing downloaded");
  });
});

describe("the ACE-Step package download", () => {
  /** Starts an install against a download server that answers `answer`, and waits for it to end. */
  async function installAgainst(answer: Answer, partial = 0) {
    const computer = fakeComputer({ smi: RTX_5070_TI, answer });
    const { root, ctx } = await context(false);
    const archive = path.join(root, "download", "ACE-Step-1.5.7z");
    if (partial > 0) {
      await mkdir(path.dirname(archive), { recursive: true });
      await writeFile(archive, Buffer.alloc(partial, 7));
    }
    const answered = await install(computer.plugin, ctx);
    assert.equal(answered.started, true);
    await computer.plugin.job?.done;
    return { ...computer, root, ctx, archive, shown: await status(computer.plugin, ctx) };
  }

  const hostile: Array<[string, number, Answer, string]> = [
    [
      "a whole file of another size",
      0,
      () => new Response("x", { status: 200, headers: { "content-length": "1000" } }),
      AceStepRefusal.PackageChanged,
    ],
    [
      "a resumed range of a file with another total",
      100,
      () => new Response("x", { status: 206, headers: { "content-range": "bytes 100-999/1000" } }),
      AceStepRefusal.PackageChanged,
    ],
    [
      "a range that doesn't start where the partial download ends",
      100,
      () =>
        new Response("x", {
          status: 206,
          headers: { "content-range": `bytes 50-${PACKAGE_BYTES - 1}/${PACKAGE_BYTES}` },
        }),
      AceStepRefusal.DownloadFailed,
    ],
    ["an error page", 0, () => new Response("busy", { status: 503 }), AceStepRefusal.DownloadFailed],
  ];
  for (const [what, partial, answer, code] of hostile) {
    it(`stops at ${what} before writing a byte of it`, async () => {
      const { shown, archive, seen } = await installAgainst(answer, partial);
      assert.equal(shown.installation?.phase, "failed");
      assert.equal(shown.installation?.errorCode, code);
      assert.deepEqual(
        seen.filter((request) => !request.url.startsWith(SERVER)).map((request) => request.url),
        [PACKAGE_URL],
        "one request, to the pinned host, and none after it",
      );
      const left = existsSync(archive) ? (await readFile(archive)).length : 0;
      const kept = code === AceStepRefusal.PackageChanged ? 0 : partial;
      assert.equal(left, kept, "a package that changed is not resumed; another failure keeps the partial bytes");
    });
  }

  it("resumes a partial download with a range, only from the pinned host and only if it is unchanged", async () => {
    const { seen } = await installAgainst(() => new Response("x", { status: 503 }), 100);
    const asked = seen.filter((request) => request.url === PACKAGE_URL);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.headers.range, "bytes=100-");
    assert.ok(seen.every((request) => request.url === PACKAGE_URL || request.url.startsWith(SERVER)));
  });

  it("is cancelled with its partial bytes kept for the next Install", async () => {
    const computer = fakeComputer({ smi: RTX_5070_TI });
    // The package never arrives until the install is cancelled; nothing answers on the server's port.
    computer.plugin.deps.fetch = (url: string, init?: RequestInit) =>
      url === PACKAGE_URL
        ? new Promise<Response>((_resolve, reject) => {
            // As fetch does: an aborted signal ends it at once, a later abort when it comes.
            if (init?.signal?.aborted) reject(init.signal.reason);
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          })
        : refused();
    const { root, ctx } = await context(false);
    const archive = path.join(root, "download", "ACE-Step-1.5.7z");
    await mkdir(path.dirname(archive), { recursive: true });
    await writeFile(archive, Buffer.alloc(100, 7));
    await install(computer.plugin, ctx);
    const shown = await cancelInstall(computer.plugin, ctx);
    assert.equal(shown.installation?.phase, "cancelled");
    assert.equal(shown.installation?.active, false);
    assert.equal(shown.installation.completed, 100);
    assert.equal((await readFile(archive)).length, 100);
    assert.ok(!existsSync(path.join(root, "app")));
  });
});

describe("the ACE-Step package download, resumed", () => {
  it("resumes only the file it started (If-Range), and a whole new file overwrites the partial one", async () => {
    const computer = fakeComputer({ smi: RTX_5070_TI });
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    computer.plugin.deps.fetch = async (url: string, init?: RequestInit) => {
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      computer.seen.push({ url, body: undefined, headers });
      if (url !== PACKAGE_URL) return refused();
      const body = new ReadableStream<Uint8Array>({ start: (controller) => (stream = controller) });
      init?.signal?.addEventListener("abort", () => stream?.error(init.signal?.reason));
      stream?.enqueue(new Uint8Array([1, 2, 3]));
      return new Response(body, { status: 200, headers: { etag: '"etag-2"' } });
    };
    const { root, ctx } = await context(false);
    const archive = path.join(root, "download", "ACE-Step-1.5.7z");
    await mkdir(path.dirname(archive), { recursive: true });
    await writeFile(archive, Buffer.alloc(100, 7));
    await writeFile(path.join(root, "state.json"), JSON.stringify({ download: { validator: '"etag-1"' } }));
    await install(computer.plugin, ctx);
    for (let i = 0; i < 50 && (await readFile(archive)).length !== 3; i++) await new Promise((r) => setImmediate(r));
    await cancelInstall(computer.plugin, ctx);
    const asked = computer.seen.find((request) => request.url === PACKAGE_URL);
    assert.equal(asked?.headers.range, "bytes=100-");
    assert.equal(asked?.headers["if-range"], '"etag-1"');
    assert.deepEqual([...(await readFile(archive))], [1, 2, 3], "the changed file starts over, never appended");
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(state.download.validator, '"etag-2"', "the next resume asks for this file");
  });

  it("starts one download for two Installs pressed together", async () => {
    const computer = fakeComputer({ smi: RTX_5070_TI });
    computer.plugin.deps.fetch = (url: string, init?: RequestInit) => {
      computer.seen.push({ url, body: undefined, headers: {} });
      if (url !== PACKAGE_URL) return refused();
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    };
    const { ctx } = await context(false);
    const [first, second] = await Promise.all([install(computer.plugin, ctx), install(computer.plugin, ctx)]);
    assert.ok(first.installation.active && second.installation.active);
    await cancelInstall(computer.plugin, ctx);
    assert.equal(computer.seen.filter((request) => request.url === PACKAGE_URL).length, 1);
  });
});

describe("the ACE-Step package download's answers", () => {
  const headers = (fields: Record<string, string>) => new Headers(fields);
  const hostile: Array<[string, number, Record<string, string>, number, string]> = [
    ["a range without Content-Range", 206, {}, 100, AceStepRefusal.DownloadFailed],
    ["a range of unknown total", 206, { "content-range": "bytes 100-199/*" }, 100, AceStepRefusal.DownloadFailed],
    ["a range of another total", 206, { "content-range": "bytes 100-199/200" }, 100, AceStepRefusal.PackageChanged],
    [
      "a range from elsewhere",
      206,
      { "content-range": `bytes 0-${PACKAGE_BYTES - 1}/${PACKAGE_BYTES}` },
      100,
      AceStepRefusal.DownloadFailed,
    ],
    ["a range it can't serve", 416, {}, 100, AceStepRefusal.DownloadFailed],
    ["an unchanged-file answer", 304, {}, 100, AceStepRefusal.DownloadFailed],
    ["a redirect's status", 302, { location: "https://elsewhere.example/a.7z" }, 0, AceStepRefusal.DownloadFailed],
    ["a whole file of another size", 200, { "content-length": "5" }, 0, AceStepRefusal.PackageChanged],
  ];
  for (const [what, status, fields, have, code] of hostile)
    it(`refuses ${what}`, () => assert.throws(() => downloadStart(status, headers(fields), have), coded(code)));

  it("takes a resumed range from where the partial download ends, and a whole file from its start", () => {
    const range = { "content-range": `bytes 100-${PACKAGE_BYTES - 1}/${PACKAGE_BYTES}` };
    assert.equal(downloadStart(206, headers(range), 100), 100);
    assert.equal(downloadStart(200, headers({ "content-length": String(PACKAGE_BYTES) }), 100), 0);
    assert.equal(downloadStart(200, headers({}), 0), 0, "a whole file without a length is checked by its size later");
  });
});

describe("the ACE-Step plugin's arguments", () => {
  const hostile: Array<[string, unknown, string]> = [
    ["an empty prompt", { prompt: "   ", name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["a missing prompt", { name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["no arguments at all", null, AceStepRefusal.BadArgs],
    ["a prompt over 1000 characters", { prompt: "x".repeat(1001), name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["lyrics that aren't text", { prompt: "p", lyrics: 7, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["lyrics over 4000 characters", { prompt: "p", lyrics: "l".repeat(4001), name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["9 seconds", { prompt: "p", seconds: 9, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["241 seconds", { prompt: "p", seconds: 241, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["seconds that aren't a number", { prompt: "p", seconds: "long", name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["seconds written as text", { prompt: "p", seconds: "30", name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["seconds as a yes", { prompt: "p", seconds: true, name: "a.mp3" }, AceStepRefusal.BadArgs],
    ["a path as name", { prompt: "p", name: "../a.mp3" }, AceStepRefusal.BadName],
    ["a Windows path as name", { prompt: "p", name: "C:\\a.mp3" }, AceStepRefusal.BadName],
    ["another format", { prompt: "p", name: "a.wav" }, AceStepRefusal.BadName],
    ["no name", { prompt: "p" }, AceStepRefusal.BadName],
    ["a device name", { prompt: "p", name: "nul.mp3" }, AceStepRefusal.BadName],
    ["a console name", { prompt: "p", name: "CON.mp3" }, AceStepRefusal.BadName],
    ["a port name", { prompt: "p", name: "com1.mp3" }, AceStepRefusal.BadName],
    ["a printer port name", { prompt: "p", name: "LPT9.mp3" }, AceStepRefusal.BadName],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} before any request, probe or host call`, async () => {
      const { plugin, seen, started, runs } = fakeComputer({ smi: RTX_5070_TI, answer: aceStepApi() });
      const { ctx, hostCalls } = await context(true);
      await assert.rejects(makeMusic(plugin, args as Record<string, unknown>, ctx), coded(code));
      assert.deepEqual([seen.length, started.length, runs.length, hostCalls.length], [0, 0, 0, 0]);
    });
  }

  it("fetches audio only from the local server's own audio route", () => {
    assert.equal(audioRoute("/v1/audio?path=x.mp3"), "/v1/audio?path=x.mp3");
    assert.equal(audioRoute("C:\\ace\\tmp\\a.mp3"), "/v1/audio?path=C%3A%5Cace%5Ctmp%5Ca.mp3");
    for (const hostile of ["http://evil.example/a.mp3", "//evil/a.mp3", "\\\\server\\share\\a.mp3", "../a.mp3", "", 7])
      assert.throws(() => audioRoute(hostile), coded(AceStepRefusal.ServerError), String(hostile));
  });

  it("takes an MP3 by its ID3 tag or its frame sync, and nothing else", () => {
    assert.ok(isMp3(MP3));
    assert.ok(isMp3(Buffer.from("ID3\u0004\u0000rest", "latin1")));
    for (const other of ["<html>", "RIFF....WAVE", "fLaC", "", "\u00ff"])
      assert.ok(!isMp3(Buffer.from(other, "latin1")), other);
  });
});

describe("the ACE-Step plugin making a track", () => {
  it("starts the installed server, makes an instrumental track and delivers the MP3 with provenance", async () => {
    const computer = serverComputer(aceStepApi());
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
    assert.equal(provenance.bpm, 90);
    assert.equal(provenance.madeAt, new Date(computer.plugin.deps.now()).toISOString(), "on the backend's own clock");
    assert.deepEqual(answer.files.sort(), ["assets/provenance.json", "assets/village.mp3"]);
    assert.equal(answer.sha256, sha256);
    assert.deepEqual(await readdir(path.join(root, "staging")), [], "the staging folder is cleaned up");
  });

  it("starts the server with a key of its own, eager model loading and a clean environment", async () => {
    const computer = serverComputer(aceStepApi(), {
      env: {
        Path: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
        TEMP: "C:\\Temp",
        HTTPS_PROXY: "http://proxy.local:3128",
        PYTHONPATH: "C:\\elsewhere",
        ACESTEP_API_KEY: "the person's own key",
        ACESTEP_CONFIG_PATH: "acestep-v15-xl-base",
        HF_TOKEN: "hf_secret",
        GENEX_SESSION: "secret",
      },
    });
    const { root, ctx } = await context(true);
    await makeMusic(computer.plugin, { prompt: "village", name: "a.mp3" }, ctx);
    const env = computer.envs[0] ?? {};
    for (const gone of ["PYTHONPATH", "ACESTEP_CONFIG_PATH", "HF_TOKEN", "GENEX_SESSION"])
      assert.ok(!(gone in env), `${gone} is not handed to ACE-Step`);
    assert.equal(env.Path, "C:\\Windows\\System32");
    assert.equal(env.HTTPS_PROXY, "http://proxy.local:3128", "a proxy still reaches the weights' download");
    assert.equal(env.ACESTEP_NO_INIT, "false", "models load before the server answers, not inside the first track");
    assert.equal(env.ACESTEP_DOWNLOAD_SOURCE, "huggingface");
    assert.equal(env.ACESTEP_API_HOST, "127.0.0.1");
    assert.equal(env.PYTHONNOUSERSITE, "1");
    assert.ok(env.HF_HOME?.startsWith(path.join(root, "app")), "weights' caches stay in the plugin's storage");
    const key = env.ACESTEP_API_KEY ?? "";
    assert.ok(key.length >= 32 && key !== "the person's own key", "a fresh key of its own");
    const api = computer.seen.filter((request) => !request.url.endsWith("/health"));
    assert.ok(api.length >= 3);
    for (const request of api) assert.equal(request.headers.authorization, `Bearer ${key}`, request.url);
    const state = JSON.parse(await readFile(path.join(root, "state.json"), "utf8"));
    assert.equal(state.server.pid, PID);
  });
});

describe("the ACE-Step plugin when another program holds the graphics card's memory", () => {
  it("starts no server and says how much it needs and how much is free", async () => {
    const { plugin, started } = fakeComputer({ smi: RTX_5070_TI, vram: "16303, 3100\r\n" });
    const { ctx } = await context(true);
    await assert.rejects(
      makeMusic(plugin, { prompt: "calm village", name: "a.mp3" }, ctx),
      (error: Error & { code?: string; needMb?: number; freeMb?: number }) => {
        assert.equal(error.code, AceStepRefusal.LowVram);
        assert.deepEqual([error.needMb, error.freeMb], [8192, 3100]);
        return true;
      },
    );
    assert.equal(started.length, 0);
  });

  it("answers the page's Start with the numbers, and forgets them once there is room", async () => {
    const options = { smi: RTX_5070_TI, vram: "16303, 3100" };
    const { plugin, started } = fakeComputer(options);
    const { ctx } = await context(true);
    const refused = await startAction(plugin, ctx);
    assert.equal(refused.server.state, ServerState.Stopped);
    assert.deepEqual(refused.server.refusal, { code: AceStepRefusal.LowVram, needMb: 8192, freeMb: 3100 });
    options.vram = "16303, 12000";
    assert.equal((await startAction(plugin, ctx)).server.refusal, null);
    assert.equal(started.length, 1);
  });

  it("needs less on a smaller card, and starts when nvidia-smi doesn't say what is free", async () => {
    const cards: Array<[string, boolean]> = [
      ["4096, 3200", true],
      ["4096, 2000", false],
      ["8192, 4200", true],
      ["8192, 3500", false],
      ["12282, 4200", true],
      ["24564, 11000", false],
      ["24564, 13000", true],
      ["2048, 2000\n16303, 3100", false],
      ["2048, 100\n16303, 12000", true],
      ["[N/A], [N/A]", true],
      ["", true],
    ];
    for (const [vram, starts] of cards) {
      const { plugin, started } = fakeComputer({ smi: RTX_5070_TI, vram });
      await startAction(plugin, (await context(true)).ctx);
      assert.equal(started.length === 1, starts, vram);
    }
  });
});

describe("the ACE-Step plugin sharing its server", () => {
  it("starts one server for calls that come together, and arms the idle stop only once both tracks are done", async () => {
    const computer = serverComputer(aceStepApi());
    const { ctx } = await context(true);
    const first = makeMusic(computer.plugin, { prompt: "village", name: "a.mp3" }, ctx);
    const second = makeMusic(computer.plugin, { prompt: "forest", name: "b.mp3" }, ctx);
    await Promise.all([first, second]);
    assert.equal(computer.started.length, 1);
    assert.deepEqual(computer.timers, [20 * 60 * 1000], "one idle stop, armed after the tracks");
  });

  it("asks a 6 GB card for no planning, and an 8 GB one for it, as ACE-Step loads its language model", async () => {
    const cases: Array<[string, boolean]> = [
      ["NVIDIA GeForce RTX 2060, 6144, 581.57\r\n", false],
      ["NVIDIA GeForce RTX 4060, 8188, 581.57\r\n", true],
    ];
    for (const [smi, thinking] of cases) {
      const computer = serverComputer(aceStepApi(), { smi });
      const { ctx } = await context(true);
      await makeMusic(computer.plugin, { prompt: "village", name: "a.mp3" }, ctx);
      const release = computer.seen.find((request) => request.url === `${SERVER}/release_task`);
      assert.equal((release?.body as { thinking?: boolean } | undefined)?.thinking, thinking, smi);
    }
  });
});

describe("the ACE-Step plugin when its server or a track goes wrong", () => {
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

  const strangers: Array<[string, Answer]> = [
    ["another program's JSON", (url) => (url === `${SERVER}/health` ? json({ hello: "not ace-step" }) : json({}, 500))],
    ["a web page", () => new Response("<!doctype html><title>dev server</title>", { status: 200 })],
    ["an error page", () => new Response("nope", { status: 404 })],
  ];
  for (const [what, answer] of strangers) {
    it(`sends nothing to ${what} on ACE-Step's port, and starts no second server`, async () => {
      const computer = fakeComputer({ smi: RTX_5070_TI, answer });
      const { ctx } = await context(true);
      await assert.rejects(
        makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
        coded(AceStepRefusal.NotAceStep),
      );
      assert.equal(computer.started.length, 0);
      assert.ok(computer.seen.every((request) => request.url === `${SERVER}/health`));
    });
  }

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

describe("the ACE-Step plugin fetching a track", () => {
  it("asks for the audio again after a passing failure, and delivers it", async () => {
    let asked = 0;
    const audio = () => {
      asked++;
      return asked === 1 ? new Response("busy", { status: 503 }) : new Response(MP3);
    };
    const computer = serverComputer(aceStepApi({ audio }));
    const { ctx, delivered } = await context(true);
    await makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx);
    assert.equal(asked, 2);
    assert.deepEqual(delivered["a.mp3"], MP3);
  });

  it("starts no server beside something that takes connections on its port and never answers", async () => {
    const silent = () => Promise.reject(new DOMException("The operation timed out.", "TimeoutError"));
    const computer = fakeComputer({ smi: RTX_5070_TI, answer: silent });
    const { ctx } = await context(true);
    await assert.rejects(
      makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
      coded(AceStepRefusal.NotAceStep),
    );
    assert.equal(computer.started.length, 0);
  });

  it("asks again after a poll that failed in passing, but never submits a track twice", async () => {
    const computer = serverComputer(
      aceStepApi({ query: (count) => (count === 2 ? new Response("busy", { status: 503 }) : null) }),
    );
    const { ctx, delivered } = await context(true);
    await makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx);
    assert.ok(delivered["a.mp3"]);

    const flaky = serverComputer((url) =>
      url === `${SERVER}/release_task` ? new Response("busy", { status: 503 }) : aceStepApi()(url, undefined, {}),
    );
    const second = await context(true);
    await assert.rejects(
      makeMusic(flaky.plugin, { prompt: "p", name: "a.mp3" }, second.ctx),
      coded(AceStepRefusal.ServerError),
    );
    assert.equal(flaky.seen.filter((request) => request.url === `${SERVER}/release_task`).length, 1);
  });

  it("gives up on a track that never finishes within the tool's nine minutes", async () => {
    const computer = serverComputer(
      aceStepApi({ query: () => wrapped([{ task_id: "task-1", result: "[]", status: 0 }]) }),
    );
    const { ctx } = await context(true);
    const begun = computer.plugin.deps.now();
    await assert.rejects(
      makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
      coded(AceStepRefusal.GenerationTimeout),
    );
    assert.ok(computer.plugin.deps.now() - begun <= 540_000 - 60_000, "time is left to answer");
  });

  const badAudio: Array<[string, () => Response]> = [
    ["isn't an MP3", () => new Response("<html>oops</html>")],
    [
      "says it is larger than a track can be",
      () => new Response(MP3, { headers: { "content-length": String(60 * 1024 * 1024) } }),
    ],
    ["is empty", () => new Response(new Uint8Array(0))],
  ];
  for (const [what, audio] of badAudio) {
    it(`delivers nothing when the audio ${what}`, async () => {
      const computer = serverComputer(aceStepApi({ audio }));
      const { ctx, delivered, hostCalls } = await context(true);
      await assert.rejects(
        makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx),
        coded(AceStepRefusal.BadAudio),
      );
      assert.deepEqual(Object.keys(delivered), []);
      assert.ok(!hostCalls.includes("assets.deliver"));
    });
  }
});

describe("the ACE-Step server's lifecycle", () => {
  it("Remove stops the server it started, waits for it to end, then deletes everything", async () => {
    const computer = serverComputer(aceStepApi());
    const { root, ctx } = await context(true);
    await makeMusic(computer.plugin, { prompt: "p", name: "a.mp3" }, ctx);
    const shown = await remove(computer.plugin, ctx);
    const kills = computer.runs.filter((run) => basename(run.file) === "taskkill.exe");
    assert.deepEqual(
      kills.map((run) => run.args),
      [["/PID", String(PID), "/T", "/F"]],
    );
    assert.equal(shown.installed, null);
    for (const name of ["app", "staging", "state.json", "server.log"])
      assert.ok(!existsSync(path.join(root, name)), name);
  });

  /** A computer where an earlier backend left the server `pid` (recorded in state.json) answering. */
  async function leftBehind(processPath: (root: string) => string) {
    const { root, ctx } = await context(true);
    await writeFile(path.join(root, "state.json"), JSON.stringify({ server: { pid: 777, key: "left-key" } }));
    const computer = fakeComputer({ smi: RTX_5070_TI, processPath: processPath(root), answer: aceStepApi() });
    return { ...computer, root, ctx };
  }

  it("takes over a server an earlier backend left running: its key, its idle stop and its Stop", async () => {
    const left = await leftBehind((root) => path.join(root, "app", "python_embeded", "python.exe"));
    const shown = await status(left.plugin, left.ctx);
    assert.equal(shown.server.state, "ready");
    assert.equal(shown.server.ours, true);
    assert.deepEqual(left.timers, [20 * 60 * 1000], "it stops by itself when idle, as one this backend started");
    await makeMusic(left.plugin, { prompt: "p", name: "a.mp3" }, left.ctx);
    const release = left.seen.find((request) => request.url === `${SERVER}/release_task`);
    assert.equal(release?.headers.authorization, "Bearer left-key");
    await remove(left.plugin, left.ctx);
    assert.ok(left.runs.some((run) => basename(run.file) === "taskkill.exe" && run.args.includes("777")));
  });

  it("never ends a process that only reuses a recorded pid", async () => {
    const left = await leftBehind(() => "C:\\Users\\someone\\AppData\\Local\\Programs\\Python\\Python312\\python.exe");
    const shown = await status(left.plugin, left.ctx);
    assert.equal(shown.server.ours, false);
    await remove(left.plugin, left.ctx);
    assert.ok(!left.runs.some((run) => basename(run.file) === "taskkill.exe"), "no taskkill of a stranger");
  });
});
