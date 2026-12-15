/**
 * A game's scenarios: small JSON files in its project's `playtests/` folder, each a play a machine
 * can repeat (`docs/plugins.md`, the Godot section, and the `godot-testing` skill document them).
 * Everything here is checked before Godot starts: the file's name and place, each field, each key,
 * node path and number. What comes out is the plan Genex's scenario script (`genex_scenario.gd`)
 * reads, so nothing a file holds reaches Godot unchecked.
 */
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import { createFileInDir, ensureDirBelow, isJsonObject, readFileInDir } from "../../substrate/fsx.ts";
import { realInside } from "./cutout.ts";
import { ProjectError, projectScene } from "./game-project.ts";
import { isPlayKey } from "./play-input.ts";
import { Priority } from "./test-priority.ts";

/** The folder in the Godot project that keeps its scenarios, its pictures and the last report. */
export const PLAYTESTS_FOLDER = "playtests";
/** The file there that names the pictures to compare; it is no scenario (`visual.ts`). */
export const VISUAL_FILE = "visual.json";
/** The file that tells Godot to leave a folder alone: what is in it is no part of the game. */
const NOT_GAME_FILE = ".gdignore";
/** The window a scenario plays at when it names no size. */
export const USUAL_SIZE = "1280x720";
/** The sides a window may have, in pixels. */
export const SIDE = { least: 160, most: 3840 } as const;

const MAX_FILE_BYTES = 64 * 1024;
const MAX_SCENARIOS = 50;
const MAX_SIZES = 4;
const MAX_STEPS = 80;
const MAX_CHECKS = 40;
const MAX_RESTARTS = 3;
const MAX_KEYS = 4;
const MAX_TEXT = 300;
/** The longest one step may take and a whole scenario may play, in game seconds. */
const MAX_STEP_SECONDS = 60;
export const MAX_SCENARIO_SECONDS = 180;
const TAP_SECONDS = 0.1;
const DRAG_SECONDS = 0.3;
const UNTIL_SECONDS = 5;
const MAX_DICE = 2 ** 31 - 1;
/** The copies of the game one scenario starts, and what each may be started with. */
const PLAYERS = { least: 2, most: 4 } as const;
const MAX_PLAYER_ARGS = 16;
const MAX_ARG_CHARS = 200;
/** The longest a player stays away between its leaving and its coming back, in seconds. */
const MAX_AWAY_SECONDS = 30;
/** What Genex puts the run's free port in place of, in a player's start arguments. */
export const PORT_WORD = "{port}";

/** A scenario's or picture's name: what its file is called, on every system. */
const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const WINDOWS_DEVICES = /^(con|prn|aux|nul|com\d|lpt\d)$/;
/** A node in the scene, "." for the scene itself, or one from the root (an autoload): Godot's own path words. */
const NODE = /^(\.|(\/root\/)?[\p{L}\p{N}_@%][\p{L}\p{N}_@% ./-]{0,159})$/u;
const PROPERTY = /^[A-Za-z_][A-Za-z0-9_]{0,59}(:[A-Za-z_][A-Za-z0-9_]{0,29})?$/;
const PLAYER_NAME = /^[a-z][a-z0-9_-]{0,19}$/;
/** A start argument: one line, without the quotes and backslashes Windows would read in its own way. */
const ARGUMENT = /^[^\p{C}"\\]+$/u;
const WORD = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const SIZE = /^(\d{3,4})x(\d{3,4})$/;

/** What part of the game a scenario covers. Never rename a value: scenario files hold them. */
export const Covers = {
  Mechanics: "mechanics",
  Menus: "menus",
  Saves: "saves",
  Economy: "economy",
  Progression: "progression",
  States: "states",
  Interface: "interface",
  Multiplayer: "multiplayer",
} as const;
export type Covers = (typeof Covers)[keyof typeof Covers];

/** What a step does, as the scenario script reads it. */
export const StepKind = {
  Press: "press",
  Hold: "hold",
  Release: "release",
  Click: "click",
  Tap: "tap",
  Drag: "drag",
  Wait: "wait",
  Until: "until",
  Check: "check",
  Remember: "remember",
  Restart: "restart",
  /** One player of several: the copies after it start now. */
  Ready: "ready",
} as const;
export type StepKind = (typeof StepKind)[keyof typeof StepKind];

/** What a check looks at, and how a property is compared. */
export const CheckKind = { Property: "property", Exists: "exists", Scene: "scene" } as const;
export const Compare = { Equals: "equals", Above: "above", Below: "below", Changes: "changes" } as const;
export type Compare = (typeof Compare)[keyof typeof Compare];

/** A value kept earlier by a `remember` step, with a number added when asked. */
type Remembered = { remembered: string; plus?: number };
type CheckValue = boolean | number | string | number[] | Remembered;
/** One check, as the scenario script reads it. */
export type Check =
  | { kind: "property"; node: string; property: string; op: Compare; value: CheckValue }
  | { kind: "exists"; node: string; value: boolean }
  | { kind: "scene"; value: string };

/** Where a pointer goes: a node's middle, or shares of the window's width and height. */
type Place = string | [number, number];
/** One step, as the scenario script reads it. */
export type Step =
  | { do: "press"; keys: string[]; seconds: number }
  | { do: "hold" | "release"; keys: string[] }
  | { do: "click" | "tap"; at: Place }
  | { do: "drag"; from: Place; to: Place; seconds: number; touch: boolean }
  | { do: "wait"; seconds: number }
  | { do: "until"; check: Check; within: number }
  | { do: "check"; check: Check }
  | { do: "remember"; node: string; property: string; as: string }
  | { do: "restart"; away: number }
  | { do: "ready" };

/** One copy of the game in a scenario with players: how it is started, what it does and what it must see. */
export type Player = { name: string; args: string[]; scene: string; steps: Step[]; checks: Check[] };

/** A scenario, checked. */
export type Scenario = {
  name: string;
  about: string;
  covers: Covers;
  /** The scene it starts, as `res://…`; "" is the project's main scene. */
  scene: string;
  sizes: string[];
  dice: number;
  /** How bad it is when it fails (`test-priority.ts`). */
  priority: Priority;
  /** The scenario passes whatever errors the game prints; they are still told. */
  allowErrors: boolean;
  steps: Step[];
  checks: Check[];
  /** The copies of the game that play together, in the order they start; empty for one that plays alone. */
  players: Player[];
};

const MESSAGE = {
  NoFolder: `This game has no scenarios yet: write one in ${PLAYTESTS_FOLDER}/<name>.json (godot__skill godot-testing says how).`,
  BadName: (name: string) =>
    `"${name}" isn't a scenario's name: small letters, digits, - and _, at most 48, as its file ${PLAYTESTS_FOLDER}/<name>.json.`,
  NoScenario: (name: string, names: readonly string[]) =>
    `There is no ${PLAYTESTS_FOLDER}/${name}.json.${names.length ? ` The game's scenarios: ${names.join(", ")}.` : ""}`,
  Outside: `${PLAYTESTS_FOLDER} must be a folder of the project's own, and its files plain files, never links.`,
  TooMany: `A game keeps at most ${MAX_SCENARIOS} scenarios.`,
  NotJson: (why: string) => `the file isn't JSON (${why})`,
  Unknown: (where: string, key: string, known: readonly string[]) =>
    `${where} has no field "${key}"; it takes ${known.join(", ")}`,
  Object: (where: string) => `${where} must be an object`,
  Text: (where: string) => `${where} must be text of at most ${MAX_TEXT} characters`,
  OneOf: (where: string, values: readonly string[]) => `${where} must be one of ${values.join(", ")}`,
  List: (where: string, most: number) => `${where} must be a list of at most ${most}`,
  Seconds: (where: string, most: number) => `${where} must be seconds, above 0 and at most ${most}`,
  Number: (where: string) => `${where} must be a whole number from 0 to ${MAX_DICE}`,
  Flag: (where: string) => `${where} must be true or false`,
  Size: (where: string) =>
    `${where} must be a window's width and height, as "1280x720", each ${SIDE.least} to ${SIDE.most}`,
  Step: (where: string) =>
    `${where} must do one thing: press, hold, release, click, tap, drag, wait, until, check, remember or restart`,
  OnlyPlayers: (where: string) => `${where} is only for a scenario with players`,
  Players: `players must be a list of ${PLAYERS.least} to ${PLAYERS.most} copies of the game`,
  PlayerName: (where: string) =>
    `${where} must be a name of its own: small letters, digits, - and _, starting with a letter, at most 20`,
  PlayerSteps: (key: string) => `a scenario with players keeps ${key} in each player, not beside them`,
  Argument: (where: string) =>
    `${where} must be text of at most ${MAX_ARG_CHARS} characters on one line, without " or a backslash`,
  Port: (where: string) =>
    `${where} must hold ${PORT_WORD}, as "--port=${PORT_WORD}": Genex gives each run a free port, and the copies reach each other on no other`,
  Key: (where: string, key: string) =>
    `${where} names the key "${key}", which Genex can't press; it takes the keys run-scene does`,
  Node: (where: string) =>
    `${where} must be a node's path in the scene, as "HUD/Score", "." for the scene, or "/root/<autoload>"`,
  Property: (where: string) => `${where} must be a property's name, as "text" or "position:x"`,
  Place: (where: string) =>
    `${where} must be a node's path, or [across, down] as shares of the window, each 0 to 1 ([0.5, 0.5] is its middle)`,
  Check: (where: string) =>
    `${where} needs a node and property with one of equals, above, below or changes; or a node with exists; or a scene`,
  Value: (where: string) =>
    `${where} must be a number, text, true or false, a list of 2 to 4 numbers, or {"remembered": "<name>", "plus": <number>}`,
  Measure: (where: string) => `${where} must be a number or {"remembered": "<name>", "plus": <number>}`,
  NotKept: (where: string, name: string) => `${where} uses "${name}", which no earlier remember step keeps`,
  Word: (where: string) => `${where} must be a word: letters, digits and _, at most 40`,
  TooLong: (where: string) =>
    `${where}its steps may take at most ${MAX_SCENARIO_SECONDS} seconds together, until steps at their longest`,
  Restarts: (where: string) => `${where}it restarts the game more than ${MAX_RESTARTS} times`,
  ChecksNothing: "it checks nothing: add checks, or an until or check step",
} as const;

/** Why a scenario was refused: the words the agent reads. */
export class ScenarioError extends Error {}

const fail = (why: string): never => {
  throw new ScenarioError(why);
};

type Fields = Record<string, unknown>;

/** `value` as an object holding only `known` fields. */
export function fieldsOf(value: unknown, where: string, known: readonly string[]): Fields {
  if (!isJsonObject(value)) return fail(MESSAGE.Object(where));
  for (const key of Object.keys(value)) if (!known.includes(key)) fail(MESSAGE.Unknown(where, key, known));
  return value;
}

/** A list of at most `most`, empty when left out. */
export function listOf(value: unknown, where: string, most: number): unknown[] {
  if (value === undefined) return [];
  return Array.isArray(value) && value.length <= most ? value : fail(MESSAGE.List(where, most));
}

/** Seconds above 0 and at most `most`, else `usual` when left out. */
export function secondsOf(value: unknown, where: string, usual: number | null, most = MAX_STEP_SECONDS): number {
  if (value === undefined && usual !== null) return usual;
  const fits = typeof value === "number" && Number.isFinite(value) && value > 0 && value <= most;
  return fits ? value : fail(MESSAGE.Seconds(where, most));
}

/** A window's size as `1280x720`, each side in {@link SIDE}. */
export function sizeOf(value: unknown, where: string): string {
  const found = typeof value === "string" ? SIZE.exec(value) : null;
  const sides = found ? [Number(found[1]), Number(found[2])] : [];
  const fits = sides.length === 2 && sides.every((side) => side >= SIDE.least && side <= SIDE.most);
  return fits ? sides.join("x") : fail(MESSAGE.Size(where));
}

/** One of a vocabulary's values, else `usual` when left out. */
function oneOf<T extends string>(value: unknown, where: string, table: Record<string, T>, usual: T): T {
  if (value === undefined) return usual;
  const known = Object.values(table);
  return known.find((one) => one === value) ?? fail(MESSAGE.OneOf(where, known));
}

/** Text of one line or more, or "" when left out. */
export function textOf(value: unknown, where: string): string {
  if (value === undefined) return "";
  return typeof value === "string" && value.length <= MAX_TEXT ? value.trim() : fail(MESSAGE.Text(where));
}

/** True or false, false when left out. */
function flagOf(value: unknown, where: string): boolean {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : fail(MESSAGE.Flag(where));
}

const plainNode = (value: unknown): value is string =>
  typeof value === "string" && NODE.test(value) && !value.split("/").includes("..");

const nodeOf = (value: unknown, where: string): string => (plainNode(value) ? value : fail(MESSAGE.Node(where)));

const propertyOf = (value: unknown, where: string): string =>
  typeof value === "string" && PROPERTY.test(value) ? value : fail(MESSAGE.Property(where));

/** The keys a step names: one, or a few pressed together, lowercase. */
function keysOf(value: unknown, where: string): string[] {
  const named = Array.isArray(value) ? value : [value];
  if (named.length === 0 || named.length > MAX_KEYS) return fail(MESSAGE.List(where, MAX_KEYS));
  return named.map((key) => {
    const asked = String(key).toLowerCase();
    return typeof key === "string" && isPlayKey(asked) ? asked : fail(MESSAGE.Key(where, String(key)));
  });
}

function placeOf(value: unknown, where: string): Place {
  if (plainNode(value)) return value;
  const shares = Array.isArray(value) && value.length === 2 ? value : [];
  const fits = shares.length === 2 && shares.every((n) => typeof n === "number" && n >= 0 && n <= 1);
  return fits ? [shares[0], shares[1]] : fail(MESSAGE.Place(where));
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A value an earlier step kept, which `kept` must hold. */
function rememberedOf(value: Fields, where: string, kept: ReadonlySet<string>): Remembered {
  const { remembered, plus } = fieldsOf(value, where, ["remembered", "plus"]);
  if (typeof remembered !== "string" || (plus !== undefined && !isNumber(plus))) return fail(MESSAGE.Value(where));
  if (!kept.has(remembered)) return fail(MESSAGE.NotKept(where, remembered));
  return plus === undefined ? { remembered } : { remembered, plus };
}

/** What a property is compared with: `equals` takes any value, `above` and `below` a number, `changes` true or false. */
function comparedWith(op: Compare, value: unknown, where: string, kept: ReadonlySet<string>): CheckValue {
  if (op === Compare.Changes) return flagOf(value, where);
  if (isJsonObject(value)) return rememberedOf(value, where, kept);
  if (isNumber(value)) return value;
  if (op !== Compare.Equals) return fail(MESSAGE.Measure(where));
  if (typeof value === "boolean") return value;
  if (typeof value === "string" && value.length <= MAX_TEXT) return value;
  const list = Array.isArray(value) && value.length >= 2 && value.length <= 4 && value.every(isNumber);
  return list ? value : fail(MESSAGE.Value(where));
}

const COMPARES = Object.values(Compare);
const CHECK_FIELDS = ["node", "property", "exists", "scene", ...COMPARES] as const;

/** What a check needs of the file it is in: the project (its scenes), the values kept so far, and whether several play. */
type Known = { project: string; kept: ReadonlySet<string>; several: boolean };

/** The scene a file names, as `res://…`, once it is there. */
async function sceneOf(project: string, value: unknown, where: string): Promise<string> {
  if (typeof value !== "string") return fail(MESSAGE.Text(where));
  return projectScene(project, value).catch((error: unknown) =>
    error instanceof ProjectError ? fail(`${where}: ${error.message}`) : Promise.reject(error),
  );
}

async function checkOf(value: unknown, where: string, known: Known): Promise<Check> {
  const asked = fieldsOf(value, where, CHECK_FIELDS);
  const keys = Object.keys(asked);
  if (asked.scene !== undefined) {
    if (keys.length > 1) return fail(MESSAGE.Check(where));
    const scene = await sceneOf(known.project, asked.scene, `${where}.scene`);
    return scene ? { kind: CheckKind.Scene, value: scene } : fail(MESSAGE.Check(where));
  }
  const node = nodeOf(asked.node, `${where}.node`);
  if (asked.exists !== undefined) {
    if (keys.length > 2) return fail(MESSAGE.Check(where));
    return { kind: CheckKind.Exists, node, value: flagOf(asked.exists, `${where}.exists`) };
  }
  const [op, ...more] = COMPARES.filter((one) => asked[one] !== undefined);
  if (!op || more.length > 0) return fail(MESSAGE.Check(where));
  const property = propertyOf(asked.property, `${where}.property`);
  return {
    kind: CheckKind.Property,
    node,
    property,
    op,
    value: comparedWith(op, asked[op], `${where}.${op}`, known.kept),
  };
}

/** The fields each kind of step takes beside its own name. */
const STEP_FIELDS: Record<StepKind, readonly string[]> = {
  [StepKind.Press]: ["for"],
  [StepKind.Hold]: [],
  [StepKind.Release]: [],
  [StepKind.Click]: [],
  [StepKind.Tap]: [],
  [StepKind.Drag]: ["to", "for", "touch"],
  [StepKind.Wait]: [],
  [StepKind.Until]: ["within"],
  [StepKind.Check]: [],
  [StepKind.Remember]: ["property", "as"],
  [StepKind.Restart]: ["away"],
  [StepKind.Ready]: [],
};

async function stepOf(value: unknown, where: string, known: Known & { kept: Set<string> }): Promise<Step> {
  const kinds = Object.values(StepKind).filter((kind) => isJsonObject(value) && value[kind] !== undefined);
  const [kind] = kinds;
  if (!kind || kinds.length > 1) return fail(MESSAGE.Step(where));
  const asked = fieldsOf(value, where, [kind, ...STEP_FIELDS[kind]]);
  const at = `${where}.${kind}`;
  switch (kind) {
    case StepKind.Press:
      return { do: kind, keys: keysOf(asked.press, at), seconds: secondsOf(asked.for, `${where}.for`, TAP_SECONDS) };
    case StepKind.Hold:
    case StepKind.Release:
      return { do: kind, keys: keysOf(asked[kind], at) };
    case StepKind.Click:
    case StepKind.Tap:
      return { do: kind, at: placeOf(asked[kind], at) };
    case StepKind.Drag:
      return dragOf(asked, where);
    case StepKind.Wait:
      return { do: kind, seconds: secondsOf(asked.wait, at, null) };
    case StepKind.Until:
      return {
        do: kind,
        check: await checkOf(asked.until, at, known),
        within: secondsOf(asked.within, `${where}.within`, UNTIL_SECONDS),
      };
    case StepKind.Check:
      return { do: kind, check: await checkOf(asked.check, at, known) };
    case StepKind.Remember:
      return rememberOf(asked, where, known.kept);
    case StepKind.Restart:
      return restartOf(asked, where, known.several);
    case StepKind.Ready:
      if (!known.several) return fail(MESSAGE.OnlyPlayers(at));
      return asked.ready === true ? { do: kind } : fail(MESSAGE.Flag(at));
  }
}

function restartOf(asked: Fields, where: string, several: boolean): Step {
  if (asked.restart !== true) return fail(MESSAGE.Flag(`${where}.restart`));
  if (asked.away === undefined) return { do: StepKind.Restart, away: 0 };
  if (!several) return fail(MESSAGE.OnlyPlayers(`${where}.away`));
  return { do: StepKind.Restart, away: secondsOf(asked.away, `${where}.away`, null, MAX_AWAY_SECONDS) };
}

const dragOf = (asked: Fields, where: string): Step => ({
  do: StepKind.Drag,
  from: placeOf(asked.drag, `${where}.drag`),
  to: placeOf(asked.to, `${where}.to`),
  seconds: secondsOf(asked.for, `${where}.for`, DRAG_SECONDS),
  touch: flagOf(asked.touch, `${where}.touch`),
});

function rememberOf(asked: Fields, where: string, kept: Set<string>): Step {
  const { as } = asked;
  if (typeof as !== "string" || !WORD.test(as)) return fail(MESSAGE.Word(`${where}.as`));
  kept.add(as);
  return {
    do: StepKind.Remember,
    node: nodeOf(asked.remember, `${where}.remember`),
    property: propertyOf(asked.property, `${where}.property`),
    as,
  };
}

/** The most game seconds a step can take. */
export function stepSeconds(step: Step): number {
  if (step.do === StepKind.Until) return step.within;
  if (step.do === StepKind.Restart) return TAP_SECONDS + step.away;
  return "seconds" in step ? step.seconds : TAP_SECONDS;
}

/** The most game seconds a scenario can take. */
export const scenarioSeconds = (steps: readonly Step[]): number =>
  steps.reduce((sum, step) => sum + stepSeconds(step), 0);

const SCENARIO_FIELDS = [
  "about",
  "covers",
  "scene",
  "sizes",
  "dice",
  "priority",
  "allowErrors",
  "steps",
  "checks",
  "players",
] as const;
const PLAYER_FIELDS = ["name", "args", "scene", "steps", "checks"] as const;

/** The steps and checks of one start of the game, the scenario's own or a player's (`where` names it). */
async function playOf(asked: Fields, where: string, project: string, several: boolean) {
  const known = { project, kept: new Set<string>(), several };
  const steps: Step[] = [];
  for (const [index, step] of listOf(asked.steps, `${where}steps`, MAX_STEPS).entries())
    steps.push(await stepOf(step, `${where}steps[${index}]`, known));
  const checks: Check[] = [];
  for (const [index, check] of listOf(asked.checks, `${where}checks`, MAX_CHECKS).entries())
    checks.push(await checkOf(check, `${where}checks[${index}]`, known));
  const named = where && `${where.slice(0, -1)}: `;
  if (scenarioSeconds(steps) > MAX_SCENARIO_SECONDS) fail(MESSAGE.TooLong(named));
  if (steps.filter((step) => step.do === StepKind.Restart).length > MAX_RESTARTS) fail(MESSAGE.Restarts(named));
  return { steps, checks };
}

const looksAtAnything = ({ steps, checks }: Pick<Player, "steps" | "checks">): boolean =>
  checks.length > 0 || steps.some((step) => step.do === StepKind.Check || step.do === StepKind.Until);

/** A copy's own start arguments, one of them with the port. */
function argumentsOf(value: unknown, where: string): string[] {
  const args = listOf(value, where, MAX_PLAYER_ARGS).map((arg, index) => {
    const plain = typeof arg === "string" && arg.length <= MAX_ARG_CHARS && ARGUMENT.test(arg);
    return plain ? arg : fail(MESSAGE.Argument(`${where}[${index}]`));
  });
  return args.some((arg) => arg.includes(PORT_WORD)) ? args : fail(MESSAGE.Port(where));
}

/** The copies of the game a scenario starts together; none when the file names none. `scene` is what one that names none plays. */
async function playersOf(asked: Fields, project: string, scene: string): Promise<Player[]> {
  if (asked.players === undefined) return [];
  for (const key of ["steps", "checks"]) if (asked[key] !== undefined) fail(MESSAGE.PlayerSteps(key));
  const named = listOf(asked.players, "players", PLAYERS.most);
  if (named.length < PLAYERS.least) return fail(MESSAGE.Players);
  const players: Player[] = [];
  for (const [index, value] of named.entries()) {
    const where = `players[${index}]`;
    const own = fieldsOf(value, where, PLAYER_FIELDS);
    const { name } = own;
    const fits = typeof name === "string" && PLAYER_NAME.test(name) && !players.some((other) => other.name === name);
    players.push({
      name: fits ? name : fail(MESSAGE.PlayerName(`${where}.name`)),
      args: argumentsOf(own.args, `${where}.args`),
      scene: own.scene === undefined ? scene : await sceneOf(project, own.scene, `${where}.scene`),
      ...(await playOf(own, `${where}.`, project, true)),
    });
  }
  return players;
}

/** A scenario's JSON, checked against the project; throws what to fix, by field. */
export async function readScenario(project: string, name: string, value: unknown): Promise<Scenario> {
  const asked = fieldsOf(value, "the scenario", SCENARIO_FIELDS);
  const play = await playOf(asked, "", project, false);
  const scene = await sceneOf(project, asked.scene ?? "", "scene");
  const players = await playersOf(asked, project, scene);
  if (![play, ...players].some(looksAtAnything)) fail(MESSAGE.ChecksNothing);
  const sizes = listOf(asked.sizes, "sizes", MAX_SIZES).map((size, index) => sizeOf(size, `sizes[${index}]`));
  const dice = asked.dice ?? 1;
  const plain = typeof dice === "number" && Number.isInteger(dice) && dice >= 0 && dice <= MAX_DICE;
  return {
    name,
    about: textOf(asked.about, "about"),
    covers: oneOf(asked.covers, "covers", Covers, players.length ? Covers.Multiplayer : Covers.Mechanics),
    scene,
    sizes: sizes.length ? [...new Set(sizes)] : [USUAL_SIZE],
    dice: plain ? dice : fail(MESSAGE.Number("dice")),
    priority: oneOf(asked.priority, "priority", Priority, Priority.P1),
    allowErrors: flagOf(asked.allowErrors, "allowErrors"),
    ...play,
    players,
  };
}

/** Whether `name` can name a scenario or a picture. */
export const isPlaytestName = (name: string): boolean => NAME.test(name) && !WINDOWS_DEVICES.test(name);

/** The project's playtests folder, once it is a real folder of the project's own; null when there is none. */
export async function playtestsFolder(project: string): Promise<string | null> {
  const folder = path.join(project, PLAYTESTS_FOLDER);
  const found = await lstat(folder).catch(() => null);
  if (!found) return null;
  if (!found.isDirectory() || !(await realInside(project, folder))) throw new ScenarioError(MESSAGE.Outside);
  return folder;
}

/** The playtests folder, or one in it, made for a file Genex writes there, with the mark that keeps Godot from importing it. */
export async function ownPlaytests(project: string, ...inside: string[]): Promise<string> {
  const folder = await ensureDirBelow(project, [PLAYTESTS_FOLDER]);
  await createFileInDir(folder, NOT_GAME_FILE, "").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  return inside.length ? ensureDirBelow(project, [PLAYTESTS_FOLDER, ...inside]) : folder;
}

/** A JSON file of the playtests folder: a plain file, small, never a link. */
export async function readPlaytestJson(folder: string, file: string): Promise<unknown> {
  const found = await lstat(path.join(folder, file)).catch(() => null);
  if (!found?.isFile()) throw new ScenarioError(MESSAGE.Outside);
  const text = (await readFileInDir(folder, file, MAX_FILE_BYTES)).toString("utf8");
  try {
    return JSON.parse(text.replace(/^﻿/, ""));
  } catch (error) {
    throw new ScenarioError(MESSAGE.NotJson(errorMessage(error)));
  }
}

/** The names of the game's scenarios, in order. */
export async function scenarioNames(project: string): Promise<string[]> {
  const folder = await playtestsFolder(project);
  if (!folder) return [];
  const names = (await readdir(folder))
    .filter((file) => file.endsWith(".json") && file !== VISUAL_FILE)
    .map((file) => file.slice(0, -".json".length))
    .sort();
  if (names.length > MAX_SCENARIOS) throw new ScenarioError(MESSAGE.TooMany);
  return names;
}

/** A scenario that could not be read, with why. */
export type Refused = { name: string; why: string };

/** The scenarios a call names (all of them when it names none), read and checked; a broken file refuses only itself. */
export async function loadScenarios(
  project: string,
  name: string,
): Promise<{ scenarios: Scenario[]; refused: Refused[] }> {
  if (name && !isPlaytestName(name)) throw new ScenarioError(MESSAGE.BadName(name));
  const names = await scenarioNames(project);
  if (name && !names.includes(name)) throw new ScenarioError(MESSAGE.NoScenario(name, names));
  if (names.length === 0) throw new ScenarioError(MESSAGE.NoFolder);
  const folder = path.join(project, PLAYTESTS_FOLDER);
  const scenarios: Scenario[] = [];
  const refused: Refused[] = [];
  for (const one of name ? [name] : names) {
    try {
      if (!isPlaytestName(one)) throw new ScenarioError(MESSAGE.BadName(one));
      scenarios.push(await readScenario(project, one, await readPlaytestJson(folder, `${one}.json`)));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      refused.push({ name: one, why: error.message });
    }
  }
  return { scenarios, refused };
}
