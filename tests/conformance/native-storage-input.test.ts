/**
 * `storageInputs` of a native job: the declared inputs that come from the plugin's own storage and
 * not from the game. Blender Production's add-ons are why: they are checked and kept there, and a job
 * gets a copy of the ones it names. The other inputs still come from the game alone.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginManifest, PluginNativeResult } from "../../src/shared/plugins.ts";
import { validateManifest } from "../../src/substrate/plugins/manifest.ts";
import { PluginNativeServices } from "../../src/substrate/plugins/native.ts";
import type { NativeJobSandbox } from "../../src/substrate/plugins/native-process.ts";
import { tmpDir } from "../helpers/tmp.ts";

/** A manifest whose one job takes `model` and `pack`, with `storageInputs` as given. */
const manifest = (storageInputs?: unknown) => ({
  apiVersion: 3,
  id: "storage-input",
  version: "1.0.0",
  name: "Storage",
  publisher: "Test",
  description: "A job with a file of the plugin's own.",
  backend: "backend.mjs",
  capabilities: ["native-runtime", "settings"],
  tools: [],
  skills: [],
  panels: [],
  actions: [],
  settings: [{ key: "program", label: "Program", type: "string", default: "" }],
  nativeRuntimes: [
    {
      id: "node",
      label: "Node",
      candidates: ["setting:program"],
      version: { args: ["--version"], pattern: "v(\\d+\\.\\d+\\.\\d+)", minimum: "20.0.0" },
    },
  ],
  nativeJobs: [
    {
      id: "run",
      runtime: "node",
      args: [
        { source: "input", name: "model" },
        { source: "input", name: "pack" },
      ],
      inputs: ["model", "pack"],
      values: {},
      outputs: ["made.txt"],
      timeoutMs: 1000,
      maxOutputBytes: 1000,
      maxAssetBytes: 1000,
      ...(storageInputs === undefined ? {} : { storageInputs }),
    },
  ],
});

/** A game and a plugin storage, each with a file of the same name, and a run that says what the job read. */
async function scene(checked: PluginManifest) {
  const root = await tmpDir("storage-input-");
  const [work, game, storage] = ["work", "game", "storage"].map((name) => path.join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [work, path.join(game, "packs"), path.join(storage, "packs"), path.join(root, "beside")])
    await mkdir(dir, { recursive: true });
  await writeFile(path.join(game, "packs/a.zip"), "the game's");
  await writeFile(path.join(storage, "packs/a.zip"), "the plugin's");
  await writeFile(path.join(storage, "packs/.hidden"), "hidden");
  await writeFile(path.join(root, "beside/a.zip"), "outside");
  const read: string[][] = [];
  const sandbox: NativeJobSandbox = {
    allowRead: () => {},
    run: async (request) => {
      const staged = (await readdir(work, { recursive: true }))
        .filter((file) => /(model|pack)\.zip$/.test(file))
        .sort();
      read.push(await Promise.all(staged.map((file) => readFile(path.join(work, file), "utf8"))));
      await writeFile(path.join(request.policy?.allowWrite?.[0] ?? "", "made.txt"), "made");
      return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false } as never;
    },
  };
  const service = new PluginNativeServices(root, [], {
    settings: async () => ({ program: process.execPath }),
    windows: { sandbox: () => sandbox as never, work, runtimes: path.join(root, "runtimes") },
  });
  const run = (inputs: Record<string, unknown>) =>
    service.call(
      checked,
      root,
      storage,
      "native.run",
      { job: "run", inputs, values: {} },
      { project: "game", directory: game },
      { method: "tool", name: "run", signal: new AbortController().signal },
      () => {},
    ) as Promise<PluginNativeResult>;
  return { root, storage, read, run };
}

const PACK = "packs/a.zip";

describe("a native job's storageInputs", () => {
  it("take the named input from the plugin's storage and the others from the game", async () => {
    const { run, read } = await scene(validateManifest(manifest(["pack"])));
    const job = await run({ model: PACK, pack: PACK });
    assert.equal(job.state, "completed", job.reason);
    assert.deepEqual(read, [["the game's", "the plugin's"]]);
    assert.deepEqual([job.inputs?.model?.file, job.inputs?.pack?.file], [PACK, `storage:${PACK}`]);
  });

  it("without the declaration every input is the game's", async () => {
    const { run, read } = await scene(validateManifest(manifest()));
    await run({ model: PACK, pack: PACK });
    assert.deepEqual(read, [["the game's", "the game's"]]);
  });

  it("refuse every path that is no plain file of the storage, before the program starts", async () => {
    const { run, read, root, storage } = await scene(validateManifest(manifest(["pack"])));
    await symlink(path.join(root, "beside"), path.join(storage, "linked"), "junction");
    const hostile: unknown[] = [
      "../beside/a.zip",
      "packs/../../beside/a.zip",
      path.join(root, "beside/a.zip"),
      path.join(storage, PACK),
      "linked/a.zip",
      "packs\\a.zip",
      "packs/.hidden",
      "packs/a.zip/",
      "packs//a.zip",
      "packs",
      "packs/none.zip",
      "packs/a.zip\0",
      "//server/share/a.zip",
      "",
      ".",
      undefined,
      null,
      7,
      [PACK],
    ];
    for (const pack of hostile) await assert.rejects(run({ model: PACK, pack }), JSON.stringify(pack));
    assert.deepEqual(read, []);
  });

  it("must be inputs the job declares, each once", () => {
    for (const bad of ["pack", {}, [], ["none"], ["pack", "pack"], [1], [null], ["../pack"]])
      assert.throws(() => validateManifest(manifest(bad)), /storageInputs/, JSON.stringify(bad));
  });
});
