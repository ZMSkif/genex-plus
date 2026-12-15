/** What `list-tools` answers: the catalogue as an agent needs it, without what the plugin decides itself. */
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
const SCENE_KINDS = SCENE_EXTENSIONS.join(", ");

const MESSAGE = {
  UnknownTool: (id: string) => `There is no tool ${quoted(id)}: call list-tools without it for the list.`,
  UnknownPack: (pack: string) => `There is no pack ${quoted(pack)}: use ${PACKS.join(", ")}.`,
  Scene: {
    [SceneNeed.Needed]: `file is required: ${SCENE_KINDS}`,
    [SceneNeed.Optional]: `file is optional: ${SCENE_KINDS}`,
    [SceneNeed.None]: "takes no file: name its files in arguments",
  },
  Saves: "delivers the edited scene as a new .blend unless save is false",
  CanSave: "keeps no scene unless save is true",
  Untested: "nobody has checked its results inside Genex: check what it makes with particular care",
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
