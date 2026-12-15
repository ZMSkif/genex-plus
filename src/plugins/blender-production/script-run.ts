/**
 * `run-script`: an agent's own bpy script on a model of the game, with the add-ons it names. The job gets
 * copies of them in one pack: Genex's checked archives first, else the person's installed ones, which
 * are only read. `tools/run_script.py` runs the script inside Blender.
 */
import { loadOthers } from "./other-addons.ts";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { checkedCopy, readCopies } from "./addon-copies.ts";
import {
  addonOf,
  type AddonSource,
  AddonRuns,
  addonRuns,
  chooseAddons,
  installedAddons,
  officialAddons,
  packAddons,
} from "./addons.ts";
import { checkGameFiles, type NamedFile } from "./game-files.ts";
import { type OwnBlenderDeps, ownBlender } from "./own-blender.ts";
import { CATALOG, SCENE_EXTENSIONS } from "./policy.ts";
import { COMPANION_KINDS, MAX_INPUTS, type Token, type WrapperRequest } from "./request.ts";

/** What its results are recorded as; it is no entry of `list-tools`. */
export const SCRIPT_TOOL = "genex/run-script";
const RUNNER = "tools/run_script.py";
const SCRIPT_KIND = ".py";
/** The shipped script that draws the scene afterwards, and what it is asked for. */
const REVIEW_TOOL = "skills/review_shots";
const REVIEW_ARGUMENTS = ["--res=512", "--mode=material"];
/** Where the plugin's storage keeps a pack while its job runs. */
const PACK_FOLDER = "packs";

const MESSAGE = {
  NeedsScript: "script takes the path of a .py file in this game.",
  TooManyFiles: (most: number) =>
    `A job with these arguments reads at most ${most} files, the script and the model included.`,
  Unproven: (names: string) =>
    `Nobody has run ${names} in a job yet: if an operator does nothing or asks for a window, do the step with run-tool or plain bpy.`,
} as const;

/** What a call of `run-script` asks for. */
export interface ScriptArguments {
  script: string;
  file: string | null;
  inputs: string[];
  addons: string[];
  save: boolean;
  review: boolean;
}

/** The Blender a job runs in, the plugin's storage and this computer. */
export interface ScriptContext {
  directory: string;
  storage: string;
  blender: { path?: string; version?: string } | null;
  deps: Pick<OwnBlenderDeps, "platform" | "home">;
}

/** The named add-ons with where each one's copy comes from, and the ones that come with Blender. */
interface Chosen {
  builtIn: string[];
  sources: Map<string, AddonSource>;
}

/** The add-ons a job can have now: Genex's copies and the person's own, by id with their versions. */
export async function readyAddons(context: Omit<ScriptContext, "directory">) {
  await loadOthers(context.storage);
  const own = await ownBlender(context.blender, context.deps);
  const folder = own && officialAddons(own.folder);
  return { copies: await readCopies(context.storage), folder, installed: folder ? await installedAddons(folder) : {} };
}

/** Find each named add-on; refuses one that is unknown, can't run in a job or is nowhere on this computer. */
async function findAddons(names: readonly string[], context: ScriptContext): Promise<Chosen> {
  const sources = new Map<string, AddonSource>();
  if (!names.length) return { builtIn: [], sources };
  const { copies, folder, installed } = await readyAddons(context);
  const versions = Object.fromEntries(Object.entries(copies).map(([id, { version }]) => [id, version]));
  const { builtIn, official } = chooseAddons(names, { ...installed, ...versions }, context.blender?.version ?? "");
  for (const id of official) {
    const copy = copies[id];
    if (copy) sources.set(id, { archive: await checkedCopy(context.storage, id, copy), version: copy.version });
    else if (folder) sources.set(id, { folder });
  }
  return { builtIn, sources };
}

/** The script's command line, with the paths the wrapper puts in. */
function commandLine(call: ScriptArguments, chosen: Chosen, stem: string): Token[] {
  const { builtIn, sources } = chosen;
  return [
    { flag: "--script=", in: call.script },
    `--label=${call.script}`,
    { flag: "--out=", out: `${stem}/` },
    ...(sources.size ? [{ pack: "--pack=" }, "--addons", ...sources.keys()] : []),
    ...(builtIn.length ? ["--builtins", ...builtIn] : []),
    ...(call.save ? [{ flag: "--save=", out: `${stem}.blend` }] : []),
  ];
}

/** Check a call and find its add-ons, before anything is copied or runs. */
export async function checkScript(call: ScriptArguments, context: ScriptContext) {
  if (path.posix.extname(call.script).toLowerCase() !== SCRIPT_KIND) throw new Error(MESSAGE.NeedsScript);
  const named: NamedFile[] = [
    { file: call.script, kinds: [SCRIPT_KIND] },
    ...(call.file ? [{ file: call.file, kinds: SCENE_EXTENSIONS }] : []),
    ...call.inputs.map((file) => ({ file, kinds: [...COMPANION_KINDS, SCRIPT_KIND] })),
  ];
  const inputs = await checkGameFiles(context.directory, named);
  const chosen = await findAddons(call.addons, context);
  const most = chosen.sources.size ? MAX_INPUTS - 1 : MAX_INPUTS;
  if (inputs.length > most) throw new Error(MESSAGE.TooManyFiles(most));
  return { inputs, chosen };
}

/** A checked call as the wrapper's request, under the results' name. */
export function scriptRequest(
  call: ScriptArguments,
  checked: Awaited<ReturnType<typeof checkScript>>,
  stem: string,
): WrapperRequest {
  const { inputs, chosen } = checked;
  const look = CATALOG[REVIEW_TOOL]?.script;
  return {
    tool: SCRIPT_TOOL,
    script: RUNNER,
    argv: commandLine(call, chosen, stem),
    open: call.file,
    sort: false,
    inputs,
    collections: [],
    ...(chosen.sources.size ? { pack: true } : {}),
    ...(call.review && look ? { look: { script: look, argv: REVIEW_ARGUMENTS, out: `${stem}-review.png` } } : {}),
    echo: { tool: SCRIPT_TOOL, stem, arguments: { script: call.script, addons: call.addons }, file: call.file },
  };
}

/**
 * Copy the add-ons into a pack in the plugin's storage, do the work with its path there, and delete it.
 * Without add-ons the work gets no pack.
 */
export async function withPack<T>(
  sources: ReadonlyMap<string, AddonSource>,
  storage: string,
  work: (pack: string | null, versions: Record<string, string>) => Promise<T>,
): Promise<T> {
  if (!sources.size) return work(null, {});
  const pack = `${PACK_FOLDER}/${randomUUID()}.pack`;
  const file = path.join(storage, pack);
  try {
    return await work(pack, await packAddons(sources, file));
  } finally {
    await rm(file, { force: true });
  }
}

/** What to say of the add-ons nobody has tried in a job. */
export function addonNotes(ids: Iterable<string>): string[] {
  const untried = [...ids]
    .filter((id) => addonRuns(id).runs === AddonRuns.Unknown)
    .map((id) => addonOf(id)?.name ?? id);
  return untried.length ? [MESSAGE.Unproven(untried.join(", "))] : [];
}
