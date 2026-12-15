/** What `list-tools` answers: the catalogue as an agent needs it, without what the plugin decides itself. */
import type { AddonCopy } from "./addon-copies.ts";
import { ADDONS, AddonRuns, addonRuns, BUILT_IN_ADDONS, isKnownAddon, knownAddons } from "./addons.ts";
import { quoted } from "./game-files.ts";
import {
  CATALOG,
  POLICY,
  PROVEN,
  SAVE_FLAG,
  SCENE_EXTENSIONS,
  SceneNeed,
  type ToolOption,
  ToolPack,
} from "./policy.ts";
import { agentArguments } from "./request.ts";

const PACKS = Object.values(ToolPack);
/** The word in place of a pack that asks for the add-ons `run-script` takes. */
export const ADDON_PACK = "addons";
const SCENE_KINDS = SCENE_EXTENSIONS.join(", ");

const MESSAGE = {
  UnknownTool: (id: string) => `There is no tool ${quoted(id)}: call list-tools without it for the list.`,
  UnknownPack: (pack: string) => `There is no pack ${quoted(pack)}: use ${[...PACKS, ADDON_PACK].join(", ")}.`,
  Scene: {
    [SceneNeed.Needed]: `file is required: ${SCENE_KINDS}`,
    [SceneNeed.Optional]: `file is optional: ${SCENE_KINDS}`,
    [SceneNeed.None]: "takes no file: name its files in arguments",
  },
  Saves: "delivers the edited scene as a new .blend unless save is false",
  CanSave: "keeps no scene unless save is true",
  Untested: "nobody has checked its results inside Genex: check what it makes with particular care",
  Addons:
    "run-script takes these ids in addons. One without ready is not on this computer: only the person adds it, in Settings, Plugins, Blender Production, Add-ons. There they can also search the whole of extensions.blender.org for one that is not in this list. You may propose a set; never ask for more than the task needs.",
  OneTool: "Pass tool for one tool's arguments before its first run.",
} as const;

/** How many tools there are to run. */
export const toolCount = () => Object.keys(POLICY).length;

/** When the tool's result was last looked at, or the mark of one nobody has checked. */
const provenMark = (id: string) =>
  Object.hasOwn(PROVEN, id) ? { proven: PROVEN[id] } : { untested: MESSAGE.Untested };

/** Every tool with its purpose, or one pack's. */
export function listTools(pack: string) {
  if (pack && !PACKS.some((known) => known === pack)) throw new Error(MESSAGE.UnknownPack(pack));
  const ids = Object.keys(POLICY).filter((id) => !pack || id.startsWith(`${pack}/`));
  const tools = ids.map((id) => ({ id, purpose: CATALOG[id]?.purpose, ...provenMark(id) }));
  return { tools, next: MESSAGE.OneTool };
}

/** Every add-on a script may name, with the version that is ready on this computer. */
export function listAddons(copies: Readonly<Record<string, AddonCopy>>, installed: Readonly<Record<string, string>>) {
  const addons = knownAddons().flatMap(([id, { name, group, line }]) => {
    const ready = copies[id]?.version ?? installed[id];
    // Beyond the catalogue only what the person added counts, not all a search of theirs found.
    if (!ready && !Object.hasOwn(ADDONS, id)) return [];
    return [{ id, name, group, line, ...addonRuns(id), ...(ready ? { ready } : {}) }];
  });
  return { addons, comeWithBlender: BUILT_IN_ADDONS, next: MESSAGE.Addons };
}

/** The ids of the add-ons a script can use now: ready on this computer, and not known to fail in a job. */
export function usableAddons(copies: Readonly<Record<string, AddonCopy>>, installed: Readonly<Record<string, string>>) {
  const ready = Object.keys({ ...installed, ...copies }).filter(isKnownAddon);
  const cannotRun: readonly string[] = [AddonRuns.WindowOnly, AddonRuns.NeedsProject];
  return ready.filter((id) => !cannotRun.includes(addonRuns(id).runs)).sort();
}

/** One argument as `run-tool` takes it. */
function describeOption(id: string, flag: string, option: ToolOption) {
  const files = POLICY[id]?.files?.[flag];
  const words = POLICY[id]?.words?.[flag];
  const rule = POLICY[id]?.patterns?.[flag]?.[1];
  const choices = POLICY[id]?.choices?.[flag];
  const help = POLICY[id]?.explained?.[flag];
  const isAskedOutput = POLICY[id]?.outputs?.[flag] !== undefined;
  const { nargs, type, ...rest } = option;
  return {
    type: isAskedOutput ? "switch" : type,
    ...(nargs === undefined ? {} : { list: typeof nargs === "number" ? nargs : true }),
    ...rest,
    ...(help ? { help } : {}),
    ...(choices ? { choices } : {}),
    ...(files ? { files: files.join(", ") } : {}),
    ...(words ? { or: words.join(", ") } : {}),
    ...(rule ? { takes: rule } : {}),
  };
}

/** One tool with its arguments, what it starts from and whether it keeps the scene. */
export function describeTool(id: string) {
  const tool = Object.hasOwn(CATALOG, id) ? CATALOG[id] : undefined;
  const policy = Object.hasOwn(POLICY, id) ? POLICY[id] : undefined;
  if (!tool || !policy) throw new Error(MESSAGE.UnknownTool(id));
  const options = agentArguments(id).map((flag) => [flag, describeOption(id, flag, tool.options[flag])]);
  const keeps = policy.saves === false ? MESSAGE.CanSave : MESSAGE.Saves;
  return {
    id,
    purpose: tool.purpose,
    ...provenMark(id),
    scene: MESSAGE.Scene[policy.scene],
    ...(policy.saves === undefined ? {} : { [SAVE_FLAG]: keeps }),
    arguments: Object.fromEntries(options),
    ...(policy.oneOf ? { needs: policy.oneOf[1] } : {}),
    ...(policy.refused ? { refused: policy.refused } : {}),
  };
}
