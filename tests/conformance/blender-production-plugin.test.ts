/**
 * Blender Production's backend on a host that answers in Blender's place: what a call becomes as a
 * job, what it refuses before any job starts, and how results come into the game.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginContext } from "../../src/plugin-sdk/index.d.ts";
import { activate } from "../../src/plugins/blender-production/backend.ts";
import { agentArguments } from "../../src/plugins/blender-production/request.ts";
import type { PluginManifest } from "../../src/shared/plugins.ts";
import { tmpDir } from "../helpers/tmp.ts";

const CHAIR = "assets/chair.blend";
const READY = { id: "blender", state: "ready", version: "5.3.0", path: "C:/Blender/blender.exe" };
const CHUNK_CHARS = 1024;

interface Request {
  tool: string;
  argv: Array<string | Record<string, string>>;
  open: string | null;
  inputs: string[];
  collections: string[];
}
interface Job {
  job: string;
  inputs: Record<string, string>;
  values: Record<string, string>;
}
interface Answer {
  jobId: string;
  version?: string;
  pass?: boolean;
  files: Array<{ file: string; sha256: string }>;
  notes: string[];
  images: unknown[];
}
/** What stands in for a run in Blender: the wrapper's answer, and its files by slot. */
interface Run {
  answer?: Record<string, unknown>;
  files?: Record<string, string>;
  job?: Record<string, unknown>;
}

const unpack = (job: Job) =>
  JSON.parse(
    Buffer.from(
      Object.values(job.values)
        .filter((piece) => piece !== "=")
        .join(""),
      "base64url",
    ).toString("utf8"),
  ) as Request;

/** A game with a chair, and a host that keeps the plugin's records, runs `run` as Blender and delivers as Genex does. */
async function game(run: (request: Request) => Run = () => ({}), runtime: object = READY) {
  const root = await tmpDir("blender-production-");
  const directory = path.join(root, "game");
  await mkdir(path.join(directory, "assets"), { recursive: true });
  await writeFile(path.join(directory, CHAIR), "BLENDER-chair");
  const records = new Map<string, unknown>();
  const jobs: Job[] = [];
  const asked: string[] = [];
  const made = new Map<string, Record<string, unknown>>();

  const nativeRun = async (job: Job) => {
    jobs.push(job);
    const { answer = {}, files = {}, job: outcome = {} } = run(unpack(job));
    const id = `00000000-0000-4000-8000-${String(jobs.length).padStart(12, "0")}`;
    const output = path.join(root, "jobs", id);
    await mkdir(output, { recursive: true });
    for (const [slot, text] of Object.entries(files)) await writeFile(path.join(output, slot), text);
    const said = { exit: 0, result: { ok: true }, log: [], files: [], warnings: [], missing: [], ...answer };
    await writeFile(path.join(output, "result.json"), JSON.stringify({ blender: "5.3.0", seconds: 1, ...said }));
    const done = { id, state: "completed", output, files: Object.keys(files), createdAt: "2026-01-01", ...outcome };
    made.set(id, done);
    return done;
  };
  const deliver = async ({ output, jobId }: { output: string; jobId: string }) => {
    const target = path.join(directory, "assets/blender-production", jobId);
    await cp(output, target, { recursive: true, force: false, errorOnExist: true });
    const names = (await readdir(target, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
    return names.map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"),
    );
  };
  const services: Record<string, (args: never) => unknown> = {
    "runtime.detect": () => runtime,
    "storage.root": () => path.join(root, "storage"),
    "jobs.read": ({ id }: { id: string }) => records.get(id) ?? null,
    "jobs.write": ({ id, value }: { id: string; value: unknown }) => void records.set(id, structuredClone(value)),
    "native.run": nativeRun,
    "native.result": ({ id }: { id: string }) => made.get(id) ?? null,
    "native.jobs": () => [...made.values()],
    "assets.deliver": deliver,
  };
  const host = async (method: string, args: unknown = {}) => {
    asked.push(method);
    return (services[method] ?? assert.fail(method))(args as never);
  };
  const context = (signal = new AbortController().signal) =>
    ({ project: "chairs", directory, signal, callId: 1, host }) as unknown as PluginContext;
  const plugin = await activate({} as never);
  const call = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    (plugin.tool ?? assert.fail("no tools"))(name, args as never, context(signal)) as Promise<Answer>;
  const runTool = (args: Record<string, unknown>) => call("run-tool", args);
  return { directory, root, jobs, asked, records, call, run: runTool };
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const said = (request: Request) =>
  request.argv.map((token) =>
    typeof token === "string" ? token : `${token.flag ?? token.scene ?? ""}<${token.out ?? token.in ?? "scene"}>`,
  );

describe("Blender Production's run-tool", () => {
  it("becomes one declared job with the tool's command line and the plugin's own output paths", async () => {
    const { run, jobs } = await game();
    await run({
      tool: "skills/uv_pack",
      file: CHAIR,
      name: "packed",
      arguments: { objects: ["Seat", "Back"] },
    });
    const [job] = jobs;
    const request = unpack(job ?? assert.fail("no job"));
    assert.equal(job?.job, "files-1");
    assert.deepEqual(job?.inputs, { input1: CHAIR });
    assert.deepEqual(said(request), ["--objects", "Seat", "Back", "--save=<packed-v001.blend>"]);
    assert.equal(request.open, CHAIR);
  });

  it("uses only jobs and inputs the manifest declares, whatever the number of files", async () => {
    const manifest = JSON.parse(await readFile("src/plugins/blender-production/plugin.json", "utf8")) as PluginManifest;
    const declared = new Map((manifest.nativeJobs ?? []).map((job) => [job.id, job]));
    const { run, jobs, directory } = await game();
    const pictures = Array.from({ length: 15 }, (_, i) => `assets/${i}.png`);
    for (const file of pictures) await writeFile(path.join(directory, file), "png");
    for (const count of [0, 1, 3, 4, 15])
      await run({ tool: "skills/qa_check", file: CHAIR, inputs: pictures.slice(0, count).join(", ") });
    await run({ tool: "skills/env_report" });
    for (const { job, inputs, values } of jobs) {
      const recipe = declared.get(job) ?? assert.fail(job);
      assert.deepEqual(Object.keys(inputs), recipe.inputs);
      assert.deepEqual(Object.keys(values), Object.keys(recipe.values ?? {}));
      for (const piece of Object.values(values)) assert.ok(piece.length <= CHUNK_CHARS && /^(=|[\w-]+)$/.test(piece));
    }
    assert.deepEqual([...new Set(jobs.map(({ job }) => job))], ["files-1", "files-4", "files-16", "files-0"]);
  });

  it("delivers numbered files with their hashes and a record, and never takes a number twice", async () => {
    const { run, directory } = await game((request) => {
      const name = String(said(request).at(-1)).slice("--save=<".length, -1);
      return { answer: { files: [{ slot: "file-01", name }] }, files: { "file-01": `scene ${name}` } };
    });
    const call = () => run({ tool: "skills/uv_pack", file: CHAIR, arguments: {} });
    const [first, second] = [await call(), await call()];
    assert.deepEqual([first.version, second.version], ["chair-v001", "chair-v002"]);
    const blend = first.files.find(({ file }) => file.endsWith("chair-v001.blend")) ?? assert.fail("no .blend");
    assert.equal(blend.sha256, sha256("scene chair-v001.blend"));
    const record = first.files.find(({ file }) => file.endsWith("-provenance.json")) ?? assert.fail("no record");
    const kept = JSON.parse(await readFile(path.join(directory, record.file), "utf8"));
    assert.deepEqual([kept.tool, kept.file, kept.stem], ["skills/uv_pack", CHAIR, "chair-v001"]);
    assert.equal(await readFile(path.join(directory, CHAIR), "utf8"), "BLENDER-chair");
    const next = await run({ tool: "skills/uv_pack", file: blend.file, arguments: {} });
    assert.equal(next.version, "chair-v003", "a version's own number is not part of its name");
  });

  it("calls nothing passed that did not look: a missing collection, or a tool without a verdict", async () => {
    const missing = await game(() => ({ answer: { missing: ["LOW"], result: { pass: true } } }));
    const answer = await missing.run({ tool: "image-to-3d/review_render", file: CHAIR });
    assert.equal(answer.pass, false);
    assert.match(answer.notes.join(" "), /LOW.*not a pass/);
    const silent = await game();
    assert.ok(!("pass" in (await silent.run({ tool: "skills/env_report", file: CHAIR }))));
  });

  it("says which tools' results nobody has checked in a real Blender", async () => {
    const { run, call } = await game();
    const notes = async (tool: string) => (await run({ tool, file: CHAIR })).notes.join(" ");
    assert.match(await notes("skills/scene_audit"), /Nobody has checked/);
    assert.doesNotMatch(await notes("skills/qa_check"), /Nobody has checked/);
    const { tools } = (await call("list-tools")) as unknown as {
      tools: Array<{ id: string; untested?: string; proven?: string }>;
    };
    assert.ok(tools.find(({ id }) => id === "skills/scene_audit")?.untested);
    assert.match(tools.find(({ id }) => id === "skills/qa_check")?.proven ?? "", /^Blender \d.*\d{4}-\d\d-\d\d$/);
    assert.ok(tools.every(({ untested, proven }) => Boolean(untested) !== Boolean(proven)));
  });

  it("keeps no copy of the scene when the call only asks what is there", async () => {
    const { run, jobs } = await game();
    const asks: Array<[string, Record<string, unknown>]> = [
      ["skills/bake_action", { list: true }],
      ["skills/garment", { body: "Body", check: "Shirt" }],
      ["skills/retarget", { source: "A", target: "B", "show-map": true }],
      ["skills/shapekeys", { mesh: "Face", report: true }],
    ];
    for (const [tool, values] of asks) await run({ tool, file: CHAIR, arguments: values });
    for (const job of jobs) assert.ok(!said(unpack(job)).some((piece) => piece.startsWith("--save")));
    await run({ tool: "skills/retarget", file: CHAIR, arguments: { source: "A", target: "B" } });
    assert.ok(said(unpack(jobs.at(-1) ?? assert.fail())).some((piece) => piece.startsWith("--save")));
  });

  it("gives a failed run a code that says why, and delivers nothing", async () => {
    const failures: Array<[Run, string]> = [
      [{ answer: { exit: 1, result: { error: "no such object" } } }, "tool-failed"],
      [{ job: { state: "failed", reason: "timeout" } }, "timed-out"],
      [{ job: { state: "cancelled" } }, "stopped"],
      [{ job: { state: "failed", stderr: "crashed" } }, "blender-failed"],
    ];
    for (const [outcome, code] of failures) {
      const { run, directory } = await game(() => outcome);
      await assert.rejects(run({ tool: "skills/uv_pack", file: CHAIR, arguments: {} }), { code });
      assert.ok(!existsSync(path.join(directory, "assets/blender-production")));
    }
  });

  it("refuses an answer that names a file outside its own slots or folder", async () => {
    const names = ["../out.blend", "/out.blend", "C:/out.blend", "a/../../out.blend", ".env", "a\\b.blend", "nul.png"];
    const answers = [
      ...names.map((name) => ({ slot: "file-01", name })),
      { slot: "result.json", name: "a.json" },
      { slot: "../file-01", name: "a.blend" },
      { slot: "file-02", name: "a.blend" },
    ];
    for (const file of answers) {
      const { run, directory, root } = await game(() => ({ answer: { files: [file] }, files: { "file-01": "x" } }));
      await assert.rejects(run({ tool: "skills/uv_pack", file: CHAIR, arguments: {} }), JSON.stringify(file));
      assert.deepEqual(await readdir(directory), ["assets"]);
      assert.ok(!existsSync(path.join(root, "out.blend")));
    }
  });

  it("runs one Blender at a time, and a stopped call in the queue never starts", async () => {
    const { call, jobs } = await game();
    const stop = new AbortController();
    const first = call("run-tool", { tool: "skills/qa_check", file: CHAIR });
    const queued = call("run-tool", { tool: "skills/qa_check", file: CHAIR }, stop.signal);
    stop.abort();
    await assert.rejects(queued);
    await first;
    assert.equal(jobs.length, 1);
  });
});

describe("what run-tool refuses before anything runs", () => {
  const uv = (values: unknown) => ({ tool: "skills/uv_pack", file: CHAIR, arguments: values });
  const on = (file: string) => ({ tool: "skills/qa_check", file });
  const REFUSED: Array<[string, Record<string, unknown>]> = [
    ["no tool", { tool: "", file: CHAIR }],
    ["an unknown tool", { tool: "skills/run_in_blender", file: CHAIR }],
    ["a tool by its path", { tool: "vendor/blender-skills/skills/blender-asset-qa/scripts/qa_check.py", file: CHAIR }],
    ["a name every object has", { tool: "constructor", file: CHAIR }],
    ["an absolute path", on("C:/Windows/win.ini")],
    ["a path out of the game", on("../outside.blend")],
    ["a path that comes back in", on("assets/../assets/chair.blend")],
    ["a network path", on("//server/share/a.blend")],
    ["backslashes", on("assets\\chair.blend")],
    ["a stream of a file", on("assets/chair.blend:hidden.blend")],
    ["a device name", on("assets/con.blend")],
    ["a dotfile", on("assets/.hidden.blend")],
    ["a missing file", on("assets/none.blend")],
    ["a folder", on("assets/folder.blend")],
    ["a kind it does not open", on("assets/notes.txt")],
    ["a companion out of the game", { ...on(CHAIR), inputs: "../../secret.png" }],
    ["a script as a companion", { ...on(CHAIR), inputs: "assets/evil.py" }],
    ["no scene where one is needed", { tool: "skills/qa_check" }],
    ["an unknown argument", uv({ python: "import os" })],
    ["an argument every object has", uv({ constructor: "x" })],
    ["the scene's own argument", { tool: "image-to-3d/validate", file: CHAIR, arguments: { blend: "a.blend" } }],
    ["a save path", uv({ save: "C:/x.blend" })],
    ["a splat tool with no scan", { tool: "skills/splat", arguments: { "header-only": true } }],
    [
      "a splat tool with a scan and an object",
      { tool: "skills/splat", arguments: { file: "assets/a.ply", object: "A" } },
    ],
    ["a format Godot can't read", { tool: "skills/export_asset", file: CHAIR, arguments: { draco: true } }],
    ["an output path", { tool: "skills/review_shots", file: CHAIR, arguments: { out: "../x.png" } }],
    ["exporter properties", { tool: "skills/export_asset", file: CHAIR, arguments: { set: ["filepath=C:/x"] } }],
    ["another engine's export", { tool: "skills/export_asset", file: CHAIR, arguments: { preset: "unity" } }],
    ["text that reads as a switch", uv({ objects: ["--save=C:/x.blend"] })],
    ["text that is a path", uv({ objects: ["../../x"] })],
    ["text with a line break", uv({ objects: ["a\nb"] })],
    ["a number as text", { tool: "skills/review_shots", file: CHAIR, arguments: { res: "256; calc" } }],
    ["a number past its limit", { tool: "skills/review_shots", file: CHAIR, arguments: { res: 100000 } }],
    ["arguments as a list", uv(["--objects"])],
    ["a result name with a path", { ...uv({}), name: "../x" }],
    ["a node that loads a file", { tool: "skills/gn_builder", file: CHAIR, arguments: { spec: "assets/load.json" } }],
    ["a node file with a path", { tool: "skills/gn_builder", file: CHAIR, arguments: { spec: "assets/path.json" } }],
  ];

  for (const [what, args] of REFUSED)
    it(`${what}, with no job and no record`, async () => {
      const { run, asked, directory, root } = await game();
      const write = (file: string, text: string) => writeFile(path.join(directory, "assets", file), text);
      await mkdir(path.join(directory, "assets/folder.blend"));
      await write("notes.txt", "x");
      await write("evil.py", "x");
      await write("load.json", JSON.stringify({ name: "N", nodes: { a: ["GeometryNodeImportSTL"] } }));
      await write("path.json", JSON.stringify({ name: "N", nodes: { a: ["ShaderNodeValue", { text: "C:/x" }] } }));
      await writeFile(path.join(root, "outside.blend"), "x");
      await assert.rejects(run(args));
      assert.deepEqual(asked, []);
    });

  it("a file reached through a linked folder, with no job", async () => {
    const { run, asked, directory, root } = await game();
    await mkdir(path.join(root, "elsewhere"));
    await writeFile(path.join(root, "elsewhere/a.blend"), "x");
    await symlink(path.join(root, "elsewhere"), path.join(directory, "assets/linked"), "junction");
    await assert.rejects(run(on("assets/linked/a.blend")), /link/);
    assert.deepEqual(asked, []);
  });

  it("a splat tool with nothing to work on, in words that say what to pass", async () => {
    const { run } = await game();
    await assert.rejects(run({ tool: "skills/splat", arguments: { "header-only": true } }), /file \(a \.ply or \.spz/);
  });

  it("a call outside a game", async () => {
    const plugin = await activate({} as never);
    const context = { signal: new AbortController().signal, host: assert.fail } as unknown as PluginContext;
    await assert.rejects(async () => plugin.tool?.("run-tool", { tool: "skills/qa_check" }, context), /game/);
  });
});

describe("Blender Production's other tools", () => {
  it("read a finished job again without running it, and only in its own game", async () => {
    const { call, run, jobs, records } = await game();
    const { jobId } = await run({ tool: "skills/qa_check", file: CHAIR });
    const again = (await call("retrieve", { id: jobId })) as unknown as Record<string, unknown>;
    assert.deepEqual([again.jobId, again.tool, jobs.length], [jobId, "skills/qa_check", 1]);
    records.set(jobId, { project: "another", answer: { secret: true } });
    assert.ok(!("secret" in (await call("retrieve", { id: jobId }))));
    await assert.rejects(call("retrieve", { id: "nothing" }), /No recorded/);
  });

  it("say what to tell the person when Blender is missing", async () => {
    const { call } = await game(undefined, { id: "blender", state: "missing", detail: "Blender was not found." });
    const status = (await call("status")) as unknown as { next: string };
    assert.match(status.next, /not found.*blender__install/s);
  });

  it("describe a tool without what the plugin decides itself", async () => {
    const { call } = await game();
    const described = (await call("list-tools", { tool: "skills/export_asset" })) as unknown as {
      arguments: Record<string, { choices?: string[]; help?: string }>;
    };
    assert.deepEqual(Object.keys(described.arguments), agentArguments("skills/export_asset"));
    for (const own of ["out", "set", "draco"]) assert.ok(!(own in described.arguments), own);
    assert.deepEqual(described.arguments.preset?.choices, ["godot", "gltf"]);
    assert.match(described.arguments.batch?.help ?? "", /one file per topmost object/);
  });
});
