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
/** The fixtures' scripts and the files each makes: the neutral figure, the walking pair, and the pair with a sword and faulty clips. */
const FIXTURES = [
  { id: "neutral", script: "neutral.py", beside: [], outputs: ["figure.blend", "script.blend"] },
  { id: "walker", script: "walker.py", beside: [], outputs: ["walker.blend"] },
  { id: "clips", script: "clips.py", beside: ["walker.py"], outputs: ["clips.blend"] },
] as const;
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
  /** The plugin's own storage. */
  storage: string;
  run: (args: Record<string, unknown>) => Promise<ToolAnswer>;
  runScript: (args: Record<string, unknown>) => Promise<ToolAnswer>;
  /** How many Blenders its jobs started, the fixtures' included. */
  starts: () => number;
  /** The delivered file whose path ends so. */
  made: (answer: ToolAnswer, ending: string) => string;
  dispose: () => Promise<void>;
}

/** The plugin's manifest with one more job for each fixture. */
function withFixtureJobs(manifest: PluginManifest): PluginManifest {
  const [first] = manifest.nativeJobs ?? [];
  if (!first) throw new Error("the plugin declares no job");
  const wrapper = first.args.findIndex((arg) => typeof arg === "object" && arg.name === "wrapper.py");
  const jobs = FIXTURES.map(
    ({ id, script, beside, outputs }): PluginNativeJob => ({
      ...first,
      id,
      args: [
        ...first.args.slice(0, wrapper),
        { source: "package", name: script },
        "--",
        { source: "output", name: outputs[0] },
        // A job gets a copy of the package's files its arguments name, and of no other.
        ...beside.map((name) => ({ source: "package", name }) as const),
      ],
      values: {},
      outputs: [...outputs],
    }),
  );
  return { ...manifest, nativeJobs: [...(manifest.nativeJobs ?? []), ...jobs] };
}

/**
 * Build the plugin, start the sandbox and make the neutral game: assets/figure.blend and
 * assets/script.blend, and those of `also`: assets/walker.blend, assets/clips.blend.
 */
export async function liveProduction({ also = [] as string[] } = {}): Promise<LiveProduction> {
  const root = await tmpDir("bprod-");
  const folder = (name: string) => path.join(root, name);
  const game = folder("game");
  const services = new PluginServices(folder("data"), {}, async () => null);
  const storage = services.root(PLUGIN);
  for (const dir of [storage, folder("resources"), folder("work"), folder("runtimes"), path.join(game, "assets")])
    await mkdir(dir, { recursive: true });
  await buildPlugins(ROOT, folder("resources"), { dependencies: false });
  const pkg = path.join(folder("resources"), "plugins", PLUGIN);
  for (const { script } of FIXTURES)
    await cp(path.join(ROOT, "tests/fixtures", PLUGIN, script), path.join(pkg, script));
  const manifest = withFixtureJobs(validateManifest(JSON.parse(await readFile(path.join(pkg, "plugin.json"), "utf8"))));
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
  let starts = 0;
  const host = (method: string, args: unknown = {}) => {
    if (!JOB_METHODS.test(method)) return services.call(PLUGIN, method, args, binding);
    if (method === "native.run") starts++;
    return native.call(manifest, pkg, storage, method, args, binding, invocation, () => {});
  };
  const dispose = () => sandbox.dispose();
  try {
    for (const { id } of FIXTURES.filter((fixture) => fixture.id === "neutral" || also.includes(fixture.id))) {
      const made = (await host("native.run", { job: id, inputs: {}, values: {} })) as PluginNativeResult;
      if (made.state !== "completed") throw new Error(made.stderr || made.stdout || made.reason);
      for (const file of made.files) await copyFile(path.join(made.output, file), path.join(game, "assets", file));
    }
    const { activate } = await import(pathToFileURL(path.join(pkg, "backend.mjs")).href);
    const plugin = await activate({ call: host });
    const context = { ...binding, signal, callId: 1, host };
    return {
      game,
      storage,
      dispose,
      starts: () => starts,
      run: (args) => plugin.tool("run-tool", args, context),
      runScript: (args) => plugin.tool("run-script", args, context),
      made: (answer, ending) => answer.files.find(({ file }) => file.endsWith(ending))?.file ?? "",
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
