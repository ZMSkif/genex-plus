/**
 * `scratchEnv` of a native job: variables the host points at fresh folders of the job's own, for a
 * program that otherwise keeps its state in the person's profile. Blender is why: a script that
 * resets its preferences empties the packages of the add-ons in whatever user folder it runs with.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import type { PluginManifest, PluginNativeResult } from "../../src/shared/plugins.ts";
import { validateManifest } from "../../src/substrate/plugins/manifest.ts";
import { PluginNativeServices } from "../../src/substrate/plugins/native.ts";
import type { NativeJobSandbox } from "../../src/substrate/plugins/native-process.ts";
import { tmpDir } from "../helpers/tmp.ts";

const VARIABLE = "BLENDER_USER_RESOURCES";

/** Every name a job may not have: no variable at all, the host's own, or one that steers a runtime or the linker. */
const REFUSED: unknown[] = [
  VARIABLE,
  {},
  [],
  [""],
  [1],
  [null],
  ["a=b"],
  ["A B"],
  ["A\nB"],
  ["../A"],
  ["1A"],
  ["A".repeat(65)],
  [VARIABLE, VARIABLE],
  Array.from({ length: 9 }, (_, i) => `A${i}`),
  ...["PATH", "Path", "HOME", "APPDATA", "LocalAppData", "USERPROFILE", "TMP", "TEMP", "TMPDIR", "SystemRoot"].map(
    (n) => [n],
  ),
  ...["NODE_OPTIONS", "PYTHONPATH", "PYTHONHOME", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_DIR"].map((n) => [n]),
  ...["BASH_ENV", "ENV", "SHELL", "USER", "LANG", "CFFIXED_USER_HOME", "GENEX_TOKEN", "MSYS2_ARG"].map((n) => [n]),
];

/** A manifest whose one job names `scratchEnv`, on the Node these tests run. */
const manifest = (scratchEnv: unknown) => ({
  apiVersion: 3,
  id: "scratch-env",
  version: "1.0.0",
  name: "Scratch",
  publisher: "Test",
  description: "A job with folders of its own.",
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
      args: [{ source: "output", name: "made.txt" }],
      inputs: [],
      values: {},
      outputs: ["made.txt"],
      timeoutMs: 1000,
      maxOutputBytes: 1000,
      maxAssetBytes: 1000,
      scratchEnv,
    },
  ],
});

/** Run the job twice with a stand-in sandbox; answers each run's environment and its folder's state then. */
async function runs(checked: PluginManifest) {
  const root = await tmpDir("scratch-env-");
  const [work, game] = [path.join(root, "work"), path.join(root, "game")];
  for (const dir of [work, game]) await mkdir(dir);
  const seen: Array<{ env: Record<string, string>; isFolder: boolean }> = [];
  const sandbox: NativeJobSandbox = {
    allowRead: () => {},
    run: async (request) => {
      const env = request.env ?? {};
      const isFolder = await stat(env[VARIABLE] ?? "").then(
        (found) => found.isDirectory(),
        () => false,
      );
      seen.push({ env, isFolder });
      const output = request.policy?.allowWrite?.[0] ?? "";
      await writeFile(path.join(output, "made.txt"), "made");
      return { code: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false } as never;
    },
  };
  const service = new PluginNativeServices(root, [], {
    settings: async () => ({ program: process.execPath }),
    windows: { sandbox: () => sandbox as never, work, runtimes: path.join(root, "runtimes") },
  });
  for (let turn = 0; turn < 2; turn++) {
    const job = (await service.call(
      checked,
      root,
      path.join(root, "storage"),
      "native.run",
      { job: "run", inputs: {}, values: {} },
      { project: "game", directory: game },
      { method: "tool", name: "run", signal: new AbortController().signal },
      () => {},
    )) as PluginNativeResult;
    assert.equal(job.state, "completed", job.reason);
  }
  return { seen, work };
}

describe("a native job's scratchEnv", () => {
  it("points each variable at an existing folder inside the job's own scratch, a new one for every job", async () => {
    const { seen, work } = await runs(validateManifest(manifest([VARIABLE])));
    const folders = seen.map(({ env }) => env[VARIABLE] ?? "");
    for (const [index, folder] of folders.entries()) {
      assert.ok(folder.startsWith(work + path.sep), folder);
      assert.ok(seen[index]?.isFolder, "it is there before the program starts");
    }
    assert.notEqual(folders[0], folders[1]);
  });

  it("refuses names that are no variable or that the host decides, and too many", () => {
    for (const bad of REFUSED) assert.throws(() => validateManifest(manifest(bad)), /scratchEnv/, JSON.stringify(bad));
  });

  it("is what every Local Blender job runs with", async () => {
    const file = "src/plugins/blender/plugin.json";
    const { nativeJobs = [] } = validateManifest(JSON.parse(await readFile(file, "utf8")));
    assert.ok(nativeJobs.length > 0);
    for (const job of nativeJobs) assert.deepEqual(job.scratchEnv, [VARIABLE], job.id);
  });
});
