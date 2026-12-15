/**
 * One call of `run-tool` as the job runs it: the tool from the closed catalogue, each argument checked
 * against what the script's own parser declares and what `policy.ts` allows, and the command line
 * made from them. Nothing here touches the disk except through `game-files.ts`.
 */
import path from "node:path";
import { checkGameFiles, type NamedFile, quoted } from "./game-files.ts";
import {
  ANY_NUMBER,
  CATALOG,
  type CatalogTool,
  isPluginsOwn,
  NUMBER_LIMITS,
  POLICY,
  SAVE_FLAG,
  SCENE_EXTENSIONS,
  SCENE_FLAG,
  SceneNeed,
  type ToolOption,
  ToolPack,
  type ToolPolicy,
} from "./policy.ts";

/** The most files one job reads (plugin.json's largest job). */
export const MAX_INPUTS = 16;
const MAX_TEXT_CHARS = 200;
const MAX_LIST = 64;
/** Files a job may be handed beside the ones its arguments name: what a scene or a model points at. */
export const COMPANION_KINDS = [
  ...[".blend", ".glb", ".gltf", ".bin", ".fbx", ".obj", ".mtl", ".usd", ".usda", ".usdc", ".usdz"],
  ...[".png", ".jpg", ".jpeg", ".webp", ".tga", ".exr", ".hdr", ".tif", ".tiff", ".json"],
] as const;
/** Text that could be read as a switch, or as a path out of the job. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point: they are refused.
const UNSAFE_TEXT = /^-|^\/\/|[\x00-\x1f\x7f\\]|^[A-Za-z]:|(^|\/)\.\.(\/|$)/;
/** The collection the image-to-3d tools read when the call names none. */
const DEFAULT_COLLECTION = "LOW";

const MESSAGE = {
  UnknownTool: (id: string) => `There is no tool ${quoted(id)}: call blender-production__list-tools for the list.`,
  NeedsScene: (id: string) =>
    `${id} works on a scene: pass file, the .blend (or .glb, .gltf, .fbx, .obj) in this game to open.`,
  NoScene: (id: string) => `${id} opens no scene: leave file out and pass its files in arguments.`,
  UnknownArgument: (id: string, flag: string, known: string) =>
    `${id} has no argument ${quoted(flag)}. It takes: ${known}.`,
  PluginsOwn: (flag: string) =>
    `Leave ${flag} out: the plugin sets it (file names the scene, name the results, save keeps the scene).`,
  Refused: (flag: string, why: string) => `${flag} can't be used here: ${why}.`,
  OneOf: (id: string, why: string) => `${id} needs something to work on: ${why}.`,
  Required: (id: string, flag: string) => `${id} needs the argument ${flag}.`,
  Switch: (flag: string) => `${flag} is a switch: pass true, or leave it out.`,
  Number: (flag: string, whole: boolean) => `${flag} takes ${whole ? "a whole number" : "a number"}.`,
  Range: (flag: string, min: number, max: number) => `${flag} must be from ${min} to ${max}.`,
  Text: (flag: string) =>
    `${flag} takes plain text of at most ${MAX_TEXT_CHARS} characters, not starting with a dash and with no path in it.`,
  Choice: (flag: string, choices: string) => `${flag} must be one of: ${choices}.`,
  Pattern: (flag: string, rule: string) => `${flag} takes ${rule}.`,
  Count: (flag: string, count: string) => `${flag} takes ${count}.`,
  CannotSave: (id: string) => `${id} changes no scene, so there is nothing to save: leave save out.`,
  TooManyFiles: `A job reads at most ${MAX_INPUTS} files.`,
} as const;

/** One piece of the command line: text as it is, or a path the wrapper puts in. */
export type Token =
  | string
  | { scene: string }
  | { pack: string }
  | { flag?: string; in: string }
  | { flag?: string; out: string };

/** The request the wrapper reads. */
export interface WrapperRequest {
  tool: string;
  script: string;
  argv: Token[];
  open: string | null;
  sort: boolean;
  inputs: string[];
  collections: string[];
  /** Whether the job's last file is a pack of add-ons from the plugin's storage. */
  pack?: boolean;
  /** A shipped script that draws the scene once the tool is done, with its arguments and the picture's name. */
  look?: { script: string; argv: string[]; out: string };
  echo: { tool: string; stem: string; arguments: Record<string, unknown>; file: string | null };
}

/** What a call asks for, as the tool's parameters carry it. */
export interface RunArguments {
  tool: string;
  file: string | null;
  inputs: string[];
  values: Record<string, unknown>;
  save: boolean | undefined;
}

function checkNumber(flag: string, option: ToolOption, value: unknown): string {
  const whole = option.type === "int";
  const valid = typeof value === "number" && Number.isFinite(value) && (!whole || Number.isInteger(value));
  if (!valid) throw new Error(MESSAGE.Number(flag, whole));
  const [min, max] = NUMBER_LIMITS[flag] ?? ANY_NUMBER;
  if (value < min || value > max) throw new Error(MESSAGE.Range(flag, min, max));
  // argparse reads -0.5 as a number and -5e-7 as a switch.
  return whole
    ? String(value)
    : value
        .toFixed(10)
        .replace(/\.?0+$/, "")
        .replace(/^-0$/, "0");
}

function checkText(flag: string, policy: ToolPolicy, value: unknown): string {
  if (typeof value !== "string" || !value || value.length > MAX_TEXT_CHARS || UNSAFE_TEXT.test(value))
    throw new Error(MESSAGE.Text(flag));
  const rule = policy.patterns?.[flag];
  if (rule && !rule[0].test(value)) throw new Error(MESSAGE.Pattern(flag, rule[1]));
  return value;
}

/** One value of an argument as the command line spells it. */
function checkValue(flag: string, option: ToolOption, policy: ToolPolicy, value: unknown): string {
  const said =
    option.type === "int" || option.type === "float"
      ? checkNumber(flag, option, value)
      : checkText(flag, policy, value);
  const choices = policy.choices?.[flag] ?? option.choices?.map(String);
  if (choices && !choices.includes(said)) throw new Error(MESSAGE.Choice(flag, choices.join(", ")));
  return said;
}

/** An argument's values as a list, as many as the parser takes. */
function checkCount(flag: string, option: ToolOption, value: unknown): unknown[] {
  const list = Array.isArray(value) ? value : [value];
  const { nargs } = option;
  if (typeof nargs === "number" && list.length !== nargs) throw new Error(MESSAGE.Count(flag, `${nargs} values`));
  if (nargs === undefined && list.length !== 1) throw new Error(MESSAGE.Count(flag, "one value"));
  if (!list.length || list.length > MAX_LIST) throw new Error(MESSAGE.Count(flag, `1 to ${MAX_LIST} values`));
  return list;
}

/** What building a command line collects on the way. */
interface Building {
  id: string;
  tool: CatalogTool;
  policy: ToolPolicy;
  argv: Token[];
  files: NamedFile[];
}

/** A file argument: each value a game path of the kind it takes, or one of its words. */
function addFiles(building: Building, flag: string, values: unknown[], kinds: readonly string[], listed: boolean) {
  const words = building.policy.words?.[flag] ?? [];
  if (listed) building.argv.push(`--${flag}`);
  for (const value of values) {
    if (typeof value !== "string") throw new Error(MESSAGE.Text(flag));
    if (words.includes(value)) {
      building.argv.push(`--${flag}=${value}`);
      continue;
    }
    building.files.push({ file: value, kinds });
    building.argv.push(listed ? { in: value } : { flag: `--${flag}=`, in: value });
  }
}

/** Add one argument of the call to the command line. */
function addArgument(building: Building, flag: string, value: unknown): void {
  const { id, tool, policy, argv } = building;
  const option = Object.hasOwn(tool.options, flag) ? tool.options[flag] : undefined;
  if (!option) throw new Error(MESSAGE.UnknownArgument(id, flag, agentArguments(id).join(", ") || "none"));
  if (isPluginsOwn(id, flag)) throw new Error(MESSAGE.PluginsOwn(flag));
  const refused = policy.refused?.[flag];
  if (refused) throw new Error(MESSAGE.Refused(flag, refused));
  const isRequestedOutput = policy.outputs?.[flag] !== undefined;
  if (option.type === "switch" || isRequestedOutput) {
    if (typeof value !== "boolean") throw new Error(MESSAGE.Switch(flag));
    if (value && !isRequestedOutput) argv.push(`--${flag}`);
    return;
  }
  const values = checkCount(flag, option, value);
  const listed = option.nargs !== undefined;
  const kinds = policy.files?.[flag];
  if (kinds) {
    addFiles(building, flag, values, kinds, listed);
    return;
  }
  const said = values.map((item) => checkValue(flag, option, policy, item));
  if (listed) argv.push(`--${flag}`, ...said);
  else argv.push(`--${flag}=${said[0]}`);
}

/** The arguments an agent may pass a tool: the parser's, without those the plugin sets or refuses. */
export function agentArguments(id: string): string[] {
  const refused = POLICY[id]?.refused ?? {};
  return Object.keys(CATALOG[id]?.options ?? {}).filter((flag) => !isPluginsOwn(id, flag) && !(flag in refused));
}

/** `argument_name`, `--argument-name` and `argument-name` are one argument. */
const flagOf = (key: string) => key.replace(/^--/, "").replaceAll("_", "-");

/** Whether the edited scene is kept: as the call says, else as the tool's policy does. */
function keepsScene(id: string, policy: ToolPolicy, values: Record<string, unknown>, save?: boolean): boolean {
  const { saves } = policy;
  if (saves === undefined && save) throw new Error(MESSAGE.CannotSave(id));
  if (saves === undefined) return false;
  return save ?? (typeof saves === "function" ? saves(values) : saves);
}

function checkScene(id: string, policy: ToolPolicy, file: string | null): NamedFile[] {
  if (policy.scene === SceneNeed.Needed && !file) throw new Error(MESSAGE.NeedsScene(id));
  if (policy.scene === SceneNeed.None && file) throw new Error(MESSAGE.NoScene(id));
  return file ? [{ file, kinds: SCENE_EXTENSIONS }] : [];
}

/** The collections a tool was told to read, and the one it reads by itself: those tools say nothing about one that is missing. */
function collectionsRead(id: string, values: Record<string, unknown>): string[] {
  if (!id.startsWith(`${ToolPack.ImageTo3d}/`) || POLICY[id]?.scene !== SceneNeed.Needed) return [];
  const named = [values.collections, values.low, values.high].filter((v): v is string => typeof v === "string");
  const names = named.flatMap((list) => list.split(",")).map((name) => name.trim());
  return names.length ? names.filter(Boolean) : [DEFAULT_COLLECTION];
}

/** The tool and its policy, when the catalogue has both. */
function knownTool(id: string): { tool: CatalogTool; policy: ToolPolicy } {
  const tool = Object.hasOwn(CATALOG, id) ? CATALOG[id] : undefined;
  const policy = Object.hasOwn(POLICY, id) ? POLICY[id] : undefined;
  if (!tool || !policy) throw new Error(MESSAGE.UnknownTool(id));
  return { tool, policy };
}

/** Add what the plugin decides itself: the scene to open and every path the tool writes. */
function addPluginsOwn(building: Building, values: Record<string, unknown>, stem: string, save?: boolean): void {
  const { id, tool, policy, argv } = building;
  if (SCENE_FLAG in tool.options) argv.push({ scene: `--${SCENE_FLAG}=` });
  for (const [flag, name] of Object.entries(policy.outputs ?? {})) {
    const out = name(stem, values);
    if (out !== null) argv.push({ flag: `--${flag}=`, out });
  }
  if (keepsScene(id, policy, values, save)) argv.push({ flag: `--${SAVE_FLAG}=`, out: `${stem}.blend` });
}

/** The job's files, each once, after checking every one and what the policy says their contents may hold. */
async function checkedInputs(
  building: Building,
  values: Record<string, unknown>,
  directory: string,
): Promise<string[]> {
  const inputs = await checkGameFiles(directory, building.files);
  if (inputs.length > MAX_INPUTS) throw new Error(MESSAGE.TooManyFiles);
  for (const [flag, check] of Object.entries(building.policy.contents ?? {})) {
    const file = values[flag];
    if (typeof file === "string") await check(path.join(directory, file));
  }
  return inputs;
}

/** Check a call and build its request, the job's files in the order of its slots. Refuses before anything runs. */
export async function buildRequest(call: RunArguments, directory: string, stem: string): Promise<WrapperRequest> {
  const id = call.tool;
  const { tool, policy } = knownTool(id);
  const building: Building = { id, tool, policy, argv: [], files: checkScene(id, policy, call.file) };
  const values = Object.fromEntries(Object.entries(call.values).map(([key, value]) => [flagOf(key), value]));
  for (const [flag, value] of Object.entries(values)) addArgument(building, flag, value);
  const forgotten = agentArguments(id).find((flag) => tool.options[flag]?.required && !(flag in values));
  if (forgotten) throw new Error(MESSAGE.Required(id, forgotten));
  const [either, why] = policy.oneOf ?? [[], ""];
  if (either.length && either.filter((flag) => flag in values).length !== 1) throw new Error(MESSAGE.OneOf(id, why));
  addPluginsOwn(building, values, stem, call.save);
  for (const file of call.inputs) building.files.push({ file, kinds: COMPANION_KINDS });
  return {
    tool: id,
    script: tool.script,
    argv: building.argv,
    open: call.file,
    sort: id.startsWith(`${ToolPack.ImageTo3d}/`),
    inputs: await checkedInputs(building, values, directory),
    collections: collectionsRead(id, values),
    echo: { tool: id, stem, arguments: values, file: call.file },
  };
}
