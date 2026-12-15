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
import { activate, productionBackend } from "../../src/plugins/blender-production/backend.ts";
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
  look?: { script: string; out: string };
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

  const packs: string[] = [];
  const storage = path.join(root, "storage");

  const nativeRun = async (job: Job) => {
    jobs.push(job);
    if (job.inputs.pack) packs.push(await readFile(path.join(storage, job.inputs.pack), "utf8"));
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
    "storage.root": () => storage,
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
  const offline = async () => assert.fail("a job's tools reach no network and start no Blender themselves");
  const plugin = productionBackend({
    platform: "win32",
    home: path.join(root, "home"),
    system: "win32-x64",
    fetch: offline,
    isRunning: offline,
    start: offline,
  });
  const call = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) =>
    (plugin.tool ?? assert.fail("no tools"))(name, args as never, context(signal)) as Promise<Answer>;
  const runTool = (args: Record<string, unknown>) => call("run-tool", args);
  const runScript = (args: Record<string, unknown>) => call("run-script", args);
  return { directory, root, storage, jobs, packs, asked, records, call, run: runTool, runScript };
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
    assert.match(await notes("skills/lightning"), /Nobody has checked/);
    assert.doesNotMatch(await notes("skills/qa_check"), /Nobody has checked/);
    const { tools } = (await call("list-tools")) as unknown as {
      tools: Array<{ id: string; untested?: string; proven?: string }>;
    };
    assert.ok(tools.find(({ id }) => id === "skills/lightning")?.untested);
    assert.match(tools.find(({ id }) => id === "skills/qa_check")?.proven ?? "", /^Blender \d.*\d{4}-\d\d-\d\d$/);
    assert.match(tools.find(({ id }) => id === "skills/composite")?.proven ?? "", /, only bloom$/);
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

describe("run-tool's arguments sent as text", () => {
  it("are read as the object they spell, as some agents send one", async () => {
    const { run, jobs } = await game();
    await run({ tool: "skills/uv_pack", file: CHAIR, arguments: JSON.stringify({ objects: ["Seat", "Back"] }) });
    const [job] = jobs;
    assert.deepEqual(said(unpack(job ?? assert.fail("no job"))).slice(0, 3), ["--objects", "Seat", "Back"]);
  });

  it("are refused with how to write them when they spell no object", async () => {
    const { run } = await game();
    for (const text of ["res 1024", "[1]", "3", "null"])
      await assert.rejects(run({ tool: "skills/uv_pack", file: CHAIR, arguments: text }), /takes an object/, text);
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

describe("Blender Production's run-script", () => {
  const SCRIPT = "assets/src/step.py";
  const LOD = "lod_gen";
  const PERSONS = "home/AppData/Roaming/Blender Foundation/Blender/5.3/extensions/blender_org";

  /** A game with the script, LODGen in the person's Blender, and Genex's checked copy of it when asked for. */
  async function scripted(options: { copy?: boolean; installed?: string[] } = {}) {
    const g = await game();
    const write = async (file: string, text: string) => {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text);
    };
    await write(path.join(g.directory, SCRIPT), "result = {}");
    for (const id of options.installed ?? [LOD]) {
      const at = path.join(g.root, PERSONS, id);
      await write(path.join(at, "blender_manifest.toml"), `id = "${id}"\nversion = "1.0.0"\n`);
      await write(path.join(at, "__init__.py"), "persons = True");
    }
    if (options.copy) {
      const zip = path.join(g.storage, "addons", `${LOD}.zip`);
      await write(zip, "checked archive");
      const copy = { version: "1.2.0", sha256: sha256("checked archive"), bytes: 15, at: "2026-12-15" };
      await write(path.join(g.storage, "addons/copies.json"), JSON.stringify({ [LOD]: copy }));
    }
    return { ...g, write };
  }

  it("runs the game's script on its model, keeps the scene and draws it afterwards", async () => {
    const { runScript, jobs } = await scripted();
    const answer = await runScript({ script: SCRIPT, file: CHAIR });
    const [job] = jobs;
    const request = unpack(job ?? assert.fail());
    assert.equal(job?.job, "files-4");
    assert.equal(request.open, CHAIR);
    assert.deepEqual(said(request), [
      `--script=<${SCRIPT}>`,
      `--label=${SCRIPT}`,
      "--out=<chair-v001/>",
      "--save=<chair-v001.blend>",
    ]);
    assert.match(request.look?.script ?? "", /review_shots\.py$/);
    assert.equal(request.look?.out, "chair-v001-review.png");
    assert.equal(answer.version, "chair-v001");
    await runScript({ script: SCRIPT, save: false, review: false, name: "crate" });
    const plain = unpack(jobs[1] ?? assert.fail());
    assert.deepEqual([plain.look, said(plain).at(-1)], [undefined, "--out=<crate-v001/>"]);
  });

  it("hands the job Genex's checked copy before the person's add-on, and keeps no pack afterwards", async () => {
    for (const copy of [true, false]) {
      const { runScript, jobs, packs, storage } = await scripted({ copy });
      const answer = await runScript({ script: SCRIPT, file: CHAIR, addons: `${LOD}, rigify` });
      assert.equal(jobs[0]?.job, "addons-4");
      const line = said(unpack(jobs[0] ?? assert.fail())).join(" ");
      assert.match(line, new RegExp(`--addons ${LOD} --builtins rigify`));
      const [head = "", ...rest] = (packs[0] ?? "").split("\n");
      const files = (JSON.parse(head) as Array<{ path: string }>).map((file) => file.path);
      assert.deepEqual(files, copy ? [`${LOD}.zip`] : [`${LOD}/__init__.py`, `${LOD}/blender_manifest.toml`]);
      assert.equal(rest.join("\n").startsWith(copy ? "checked archive" : "persons = True"), true);
      assert.deepEqual((answer as unknown as { addons: object }).addons, { [LOD]: copy ? "1.2.0" : "1.0.0" });
      assert.doesNotMatch(answer.notes.join(" "), /in a job yet/);
      assert.deepEqual(await readdir(path.join(storage, "packs")), []);
    }
  });

  it("says so when nobody has run an add-on in a job yet", async () => {
    const { runScript } = await scripted({ installed: ["bool_tool"] });
    const answer = await runScript({ script: SCRIPT, file: CHAIR, addons: "bool_tool" });
    assert.match(answer.notes.join(" "), /Nobody has run Bool Tool in a job yet/);
  });

  it("uses only jobs and inputs the manifest declares, the pack from the plugin's storage", async () => {
    const manifest = JSON.parse(await readFile("src/plugins/blender-production/plugin.json", "utf8")) as PluginManifest;
    const { runScript, jobs, write, directory } = await scripted();
    const pictures = Array.from({ length: 14 }, (_, i) => `assets/${i}.png`);
    for (const file of pictures) await write(path.join(directory, file), "png");
    for (const count of [0, 14])
      await runScript({ script: SCRIPT, addons: LOD, inputs: pictures.slice(0, count).join(",") });
    for (const { job, inputs } of jobs) {
      const recipe = manifest.nativeJobs?.find(({ id }) => id === job) ?? assert.fail(job);
      assert.deepEqual(Object.keys(inputs), recipe.inputs);
      assert.deepEqual(recipe.storageInputs, ["pack"]);
      assert.equal(recipe.inputs.at(-1), "pack", "the wrapper takes the last file as the pack");
    }
    assert.deepEqual(
      jobs.map(({ job }) => job),
      ["addons-4", "addons-15"],
    );
    await write(path.join(directory, "assets/more.png"), "png");
    const inputs = [...pictures, "assets/more.png"].join(",");
    await assert.rejects(runScript({ script: SCRIPT, addons: LOD, inputs }), /at most 15 files/);
  });

  const refused: Array<[string, Record<string, unknown>, RegExp]> = [
    ["a missing add-on", { addons: "zeeks_auto_uv_unwrap" }, /Settings, Plugins, Blender Production, Add-ons/],
    ["an add-on that needs a window", { addons: "thebetterbaker" }, /window's timer/],
    ["an add-on that needs the whole project", { addons: "goblend" }, /starts Godot/],
    ["an add-on outside the catalogue", { addons: "stranger" }, /no add-on "stranger"/],
    ["an add-on by a path", { addons: "../../x" }, /no add-on/],
    ["a name every object has", { addons: "__proto__" }, /no add-on/],
    ["a script that is no script", { script: CHAIR }, /\.py file/],
    ["a script out of the game", { script: "../outside.py" }, /no path in this game/],
    ["a script by its full path", { script: "C:/Windows/x.py" }, /no path in this game/],
    ["no script", { script: "" }, /\.py file/],
    ["a companion out of the game", { inputs: "../secret.json" }, /no path in this game/],
    ["a key file as a companion", { inputs: "assets/credentials.json" }, /no path in this game/],
    ["a result name with a path", { name: "../x" }, /name takes letters/],
  ];
  for (const [what, args, why] of refused)
    it(`refuses ${what}, with no job, no number taken and no pack`, async () => {
      const { runScript, jobs, records, storage, root, write } = await scripted({
        installed: [LOD, "thebetterbaker", "goblend"],
      });
      await write(path.join(root, "outside.py"), "x");
      await assert.rejects(runScript({ script: SCRIPT, ...args }), why);
      assert.deepEqual([jobs.length, records.size, existsSync(path.join(storage, "packs"))], [0, 0, false]);
    });

  it("refuses a copy of Genex's that changed after it was checked", async () => {
    const { runScript, jobs, storage } = await scripted({ copy: true });
    await writeFile(path.join(storage, "addons", `${LOD}.zip`), "changed archive");
    await assert.rejects(runScript({ script: SCRIPT, addons: LOD }), /copy-changed/);
    assert.equal(jobs.length, 0);
  });

  it("tells an agent which add-ons are ready, and that only the person adds one", async () => {
    const { call } = await scripted({ copy: true });
    const list = (await call("list-tools", { pack: "addons" })) as unknown as {
      addons: Array<{ id: string; ready?: string; runs: string }>;
      next: string;
    };
    assert.deepEqual(
      list.addons.filter(({ ready }) => ready).map(({ id, ready }) => [id, ready]),
      [[LOD, "1.2.0"]],
    );
    assert.match(list.next, /only the person adds it/);
  });

  it("names in status the add-ons a script can use now, leaving out those that need a window", async () => {
    const { call } = await scripted({
      copy: true,
      installed: [LOD, "zeeks_auto_uv_unwrap", "thebetterbaker", "not_in_the_catalogue"],
    });
    const { addons } = (await call("status")) as unknown as { addons: string[] };
    assert.deepEqual(addons, [LOD, "zeeks_auto_uv_unwrap"]);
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
