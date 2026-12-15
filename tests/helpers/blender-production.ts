/**
 * Blender Production as the app runs it, for the tests that start a real Blender: the built package,
 * its jobs in the process sandbox through `PluginNativeServices`, its deliveries through
 * `PluginServices`, and a game folder holding a neutral figure made by the same route.
 */
import { copyFile, cp, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import type { PluginManifest, PluginNativeJob, PluginNativeResult } from "../../src/shared/plugins.ts";
import { validateManifest } from "../../src/substrate/plugins/manifest.ts";
import { PluginNativeServices } from "../../src/substrate/plugins/native.ts";
import { PluginServices } from "../../src/substrate/plugins/services.ts";
import { ProcessSandbox } from "../../src/substrate/spawn.ts";
import { tmpDir } from "./tmp.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const PLUGIN = "blender-production";
const NEUTRAL = "neutral.py";
const JOB_METHODS = /^(native|runtime)\./;

/** What `run-tool` answers. */
export interface ToolAnswer {
  jobId: string;
  version?: string;
  pass?: boolean;
  result: Record<string, unknown> | null;
  reports?: Record<string, unknown>;
  log?: string[];
  files: Array<{ file: string; sha256: string }>;
  notes: string[];
  images: Array<{ label: string; data: string }>;
}

/** The plugin at work on a neutral game. */
export interface LiveProduction {
  game: string;
  run: (args: Record<string, unknown>) => Promise<ToolAnswer>;
  /** The delivered file whose path ends so. */
  made: (answer: ToolAnswer, ending: string) => string;
  dispose: () => Promise<void>;
}

/** The plugin's manifest with one more job, which makes the neutral figure. */
function withNeutralJob(manifest: PluginManifest): PluginManifest {
  const [first] = manifest.nativeJobs ?? [];
  if (!first) throw new Error("the plugin declares no job");
  const script = first.args.findIndex((arg) => typeof arg === "object" && arg.name === "wrapper.py");
  const neutral: PluginNativeJob = {
    ...first,
    id: "neutral",
    args: [
      ...first.args.slice(0, script),
      { source: "package", name: NEUTRAL },
      "--",
      { source: "output", name: "figure.blend" },
    ],
    values: {},
    outputs: ["figure.blend", "script.blend"],
  };
  return { ...manifest, nativeJobs: [...(manifest.nativeJobs ?? []), neutral] };
}

/** Build the plugin, start the sandbox and make the neutral game: assets/figure.blend and assets/script.blend. */
export async function liveProduction(): Promise<LiveProduction> {
  const root = await tmpDir("bprod-");
  const folder = (name: string) => path.join(root, name);
  const game = folder("game");
  const services = new PluginServices(folder("data"), {}, async () => null);
  const storage = services.root(PLUGIN);
  for (const dir of [storage, folder("resources"), folder("work"), folder("runtimes"), path.join(game, "assets")])
    await mkdir(dir, { recursive: true });
  await buildPlugins(ROOT, folder("resources"), { dependencies: false });
  const pkg = path.join(folder("resources"), "plugins", PLUGIN);
  await cp(path.join(ROOT, "tests/fixtures", PLUGIN, NEUTRAL), path.join(pkg, NEUTRAL));
  const manifest = withNeutralJob(validateManifest(JSON.parse(await readFile(path.join(pkg, "plugin.json"), "utf8"))));
  const sandbox = await ProcessSandbox.create({
    writableRoots: [game, folder("work")],
    scratchDir: folder("scratch"),
    secretPaths: [],
    readableRoots: [folder("runtimes")],
  });
  const native = new PluginNativeServices(root, [], {
    settings: async () => ({}),
    windows: { sandbox: () => sandbox, work: folder("work"), runtimes: folder("runtimes") },
  });
  const binding = { project: "neutral", directory: game };
  const { signal } = new AbortController();
  const invocation = { method: "tool", name: "run-tool", signal } as const;
  const host = (method: string, args: unknown = {}) =>
    JOB_METHODS.test(method)
      ? native.call(manifest, pkg, storage, method, args, binding, invocation, () => {})
      : services.call(PLUGIN, method, args, binding);
  const dispose = () => sandbox.dispose();
  try {
    const made = (await host("native.run", { job: "neutral", inputs: {}, values: {} })) as PluginNativeResult;
    if (made.state !== "completed") throw new Error(made.stderr || made.stdout || made.reason);
    for (const file of made.files) await copyFile(path.join(made.output, file), path.join(game, "assets", file));
    const { activate } = await import(pathToFileURL(path.join(pkg, "backend.mjs")).href);
    const plugin = await activate({ call: host });
    return {
      game,
      dispose,
      run: (args) => plugin.tool("run-tool", args, { ...binding, signal, callId: 1, host }),
      made: (answer, ending) => answer.files.find(({ file }) => file.endsWith(ending))?.file ?? "",
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
