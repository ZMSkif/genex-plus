/**
 * A scenario played: `scenario-file.ts`'s checked plan handed to Genex's scenario script
 * (`genex_scenario.gd`) in headless Godot jobs, one for each start of the game (a `restart` step ends
 * one and starts the next, with the game's own saves), and what the script said read back as steps,
 * checks and failures that name the node and the value found. The plan and what was said lie in a
 * folder of the run's own in the project's `.godot` cache while it lasts: a job's printed output is
 * cut to its end, and a game that closes or hangs still leaves what it did there.
 */
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { SECOND_MS } from "../../shared/duration.ts";
import { createFileInDir, ensureDirBelow, isJsonObject } from "../../substrate/fsx.ts";
import type { GodotInstall } from "./find-godot.ts";
import { isError, problemLines, readProblems } from "./godot-output.ts";
import {
  type GodotCall,
  GodotJob,
  type GodotJobScope,
  type GodotRunner,
  GodotScript,
  readStaged,
} from "./godot-run.ts";
import { PLAY_FPS } from "./play-input.ts";
import {
  type Check,
  CheckKind,
  Compare,
  type Scenario,
  scenarioSeconds,
  type Step,
  StepKind,
} from "./scenario-file.ts";

/** Genex's scenario script, shipped beside the backend in `scripts/`. */
export const SCENARIO_SCRIPT = "genex_scenario.gd";
/** Where a run's plan and what it said wait: Godot's own cache folder in the project. */
const RUNS_FOLDER = [".godot", "genex-scenarios"] as const;
/** The folder a run's saves lie in, under Godot's user data: never the player's own. */
const SAVES_FOLDER = "Genex/plays";
/** A play's own user:// folder, its name starting with the second it was made (`genex_play.gd` sweeps old ones by it). */
export const playSaves = (): string => `${SAVES_FOLDER}/${Math.floor(Date.now() / SECOND_MS)}-${randomUUID()}`;
const RES = "res://";
/** A start of the game, and what each game second may take on a slow computer. */
const START_MS = 30 * SECOND_MS;
const SECOND_BUDGET_MS = 3 * SECOND_MS;
/** The least of a call's time a start is given. */
export const LEAST_START_MS = 20 * SECOND_MS;
/** The errors one scenario's answer names. */
const MAX_ERRORS = 10;
/** What Godot says of itself as any game closes: no fault of the game's play. */
const CLOSING_WORDS = /at exit|^BUG: Unreferenced static string/;

/** Why a step or check failed, as the script says it. */
const Why = {
  NoNode: "no-node",
  NoProperty: "no-property",
  Hidden: "hidden",
  Disabled: "disabled",
  NoPlace: "no-place",
  OffScreen: "off-screen",
  NotNumber: "not-number",
  NotRemembered: "not-remembered",
  Value: "value",
} as const;

/** How a scenario ended. Never rename a value: answers carry them. */
export const ScenarioEnd = {
  Passed: "passed",
  Failed: "failed",
  /** Its checks passed and the game printed errors. */
  Errors: "errors",
  /** The scene it starts does not load. */
  NotStarted: "not started",
  /** The game ended while it was played. */
  Closed: "closed",
  /** The game stopped answering. */
  Hung: "hung",
} as const;
export type ScenarioEnd = (typeof ScenarioEnd)[keyof typeof ScenarioEnd];

/** What playing one scenario at one size found. */
export type Played = {
  scenario: Scenario;
  size: string;
  end: ScenarioEnd;
  /** Each step and check with its moment, as lines an agent reads. */
  steps: string[];
  checks: string[];
  failures: string[];
  errors: string[];
  notes: string[];
};

const MESSAGE = {
  NotNode: (node: string) => `there is no node ${node} in the scene now`,
  NoProperty: (node: string, property: string) => `${node} has no property ${property}`,
  Hidden: (node: string) => `${node} is hidden`,
  Disabled: (node: string) => `${node} is disabled`,
  NoPlace: (node: string) => `${node} has no place on the screen to point at`,
  OffScreen: (node: string, at: string) => `${node} is past the window's edge, at ${at}`,
  NotNumber: (what: string, found: string) => `${what} is ${found}, which is no number to compare`,
  NotRemembered: "the value it compares with was never kept",
  Found: (what: string, found: string) => `${what} is ${found}`,
  Same: (what: string, found: string) => `${what} is still ${found}`,
  Moved: (what: string, first: string, found: string) => `${what} went from ${first} to ${found}`,
  Late: (seconds: number) => `not within ${seconds}s`,
  Wanted: (found: string, wanted: string) => `${found}, wanted ${wanted}`,
  NotStarted: (scene: string) =>
    `${scene || "The project's main scene"} did not load: project.godot names no main scene, or it has an error (godot__check names it).`,
  NothingSaid: "Godot stopped before the scene started: godot__check names what is wrong.",
  Closed: (step: string) => `The game closed itself ${step}: it called quit(), or it crashed.`,
  Hung: (step: string) => `The game stopped answering ${step} and was stopped.`,
  During: (what: string) => `during "${what}"`,
  AfterSteps: "after its last step",
  Untimed: "This Godot (older than 4.5) does not say when an error happened, so errors have no moment.",
  SavesCut: "The game's saves were more than Genex carries over a restart (500 files, 64 MB): some are missing.",
  NotReached: (steps: number, checks: number) =>
    `Not reached: ${[steps ? `${steps} steps` : "", checks ? `${checks} checks` : ""].filter(Boolean).join(" and ")}.`,
} as const;

/** A line the script said. */
type Said = Record<string, unknown> & { type: string; frame: number };

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const at = (frame: number): string => `${(frame / PLAY_FPS).toFixed(1)}s`;

/** A check as words: `HUD/Score:text equals "3"`. */
export function checkWords(check: Check): string {
  if (check.kind === CheckKind.Scene) return `the scene is ${check.value}`;
  if (check.kind === CheckKind.Exists) return `${check.node} ${check.value ? "exists" : "does not exist"}`;
  const { value } = check;
  const what = `${check.node}:${check.property}`;
  if (check.op === Compare.Changes) return `${what} ${value ? "changes" : "stays the same"}`;
  return `${what} ${check.op} ${valueWords(value)}`;
}

function valueWords(value: unknown): string {
  if (!isJsonObject(value)) return JSON.stringify(value);
  const plus = typeof value.plus === "number" ? ` ${value.plus < 0 ? "-" : "+"} ${Math.abs(value.plus)}` : "";
  return `the kept ${text(value.remembered)}${plus}`;
}

const placeWords = (place: string | [number, number]): string =>
  typeof place === "string" ? place : `${Math.round(place[0] * 100)}%, ${Math.round(place[1] * 100)}%`;

/** A step as words: `press right for 1.5s`. */
export function stepWords(step: Step): string {
  switch (step.do) {
    case StepKind.Press:
      return `press ${step.keys.join("+")} for ${step.seconds}s`;
    case StepKind.Hold:
    case StepKind.Release:
      return `${step.do} ${step.keys.join("+")}`;
    case StepKind.Click:
    case StepKind.Tap:
      return `${step.do} ${placeWords(step.at)}`;
    case StepKind.Drag:
      return `drag ${placeWords(step.from)} to ${placeWords(step.to)}`;
    case StepKind.Wait:
      return `wait ${step.seconds}s`;
    case StepKind.Until:
      return `until ${checkWords(step.check)}`;
    case StepKind.Check:
      return `check ${checkWords(step.check)}`;
    case StepKind.Remember:
      return `remember ${step.node}:${step.property} as ${step.as}`;
    case StepKind.Restart:
      return step.away > 0 ? `leave for ${step.away}s and come back` : "restart the game";
    case StepKind.Ready:
      return "ready for the next player";
  }
}

/** Why a step or check failed, in words that name the node and the value found. */
function failureWords(said: Said): string {
  const [node, property, found] = [text(said.node), text(said.property), text(said.found)];
  const what = property ? `${node}:${property}` : node || "the scene";
  switch (said.why) {
    case Why.NoNode:
      return MESSAGE.NotNode(node);
    case Why.NoProperty:
      return MESSAGE.NoProperty(node, property);
    case Why.Hidden:
      return MESSAGE.Hidden(node);
    case Why.Disabled:
      return MESSAGE.Disabled(node);
    case Why.NoPlace:
      return MESSAGE.NoPlace(node);
    case Why.OffScreen:
      return MESSAGE.OffScreen(node, found);
    case Why.NotNumber:
      return MESSAGE.NotNumber(what, found);
    case Why.NotRemembered:
      return MESSAGE.NotRemembered;
    default:
      return valueFailure(said, what, found);
  }
}

/** A failed comparison: the value found, what it was at first for `changes`, and what was wanted for a kept value. */
function valueFailure(said: Said, what: string, found: string): string {
  if (typeof said.first === "string")
    return said.first === found ? MESSAGE.Same(what, found) : MESSAGE.Moved(what, said.first, found);
  const told = MESSAGE.Found(what, found || "none");
  return typeof said.wanted === "string" ? MESSAGE.Wanted(told, said.wanted) : told;
}

/** Each start's steps: a `restart` ends one. The step keeps its place in the scenario. */
export function startsOf(steps: readonly Step[]): Array<Array<Step & { index: number }>> {
  const starts: Array<Array<Step & { index: number }>> = [[]];
  for (const [index, step] of steps.entries()) {
    if (step.do === StepKind.Restart) starts.push([]);
    else starts.at(-1)?.push({ ...step, index });
  }
  return starts;
}

/** A start's job: headless, at the play script's fixed rate, reading and writing only in the project. */
export function scenarioCall(
  project: string,
  scripts: string,
  run: { folder: string; part: number; seconds: number },
): GodotCall {
  const script = path.join(scripts, SCENARIO_SCRIPT);
  const player = path.join(scripts, GodotScript.Play);
  return {
    job: GodotJob.Scenario,
    args: [
      "--headless",
      "--path",
      project,
      "--fixed-fps",
      String(PLAY_FPS),
      "-s",
      script,
      "--",
      `run=${run.folder}`,
      `part=${run.part}`,
      `player=${player}`,
    ],
    cwd: project,
    reads: [scripts],
    writes: [project],
    stagedInputs: [script, player],
    timeoutMs: START_MS + Math.ceil(run.seconds) * SECOND_BUDGET_MS,
    gpu: false,
  };
}

/** What the script said of one start, line by line; a last line cut off by a crash is left out. */
export async function readSaid(project: string, folder: string, part: number): Promise<Said[]> {
  const file = path.join(folder, `said-${part}.jsonl`);
  const bytes = await readStaged(project, folder, file).catch(() => null);
  return (bytes?.toString("utf8") ?? "").split("\n").flatMap((line) => {
    try {
      const said: unknown = JSON.parse(line);
      return isJsonObject(said) && typeof said.type === "string" && typeof said.frame === "number"
        ? [{ ...said, type: said.type, frame: said.frame }]
        : [];
    } catch {
      return [];
    }
  });
}

/** A run's own folder in the project's cache, and its removal. */
export async function runFolder(project: string) {
  const id = randomUUID();
  const folder = await ensureDirBelow(project, [...RUNS_FOLDER, id]);
  return {
    id,
    folder,
    res: `${RES}${RUNS_FOLDER.join("/")}/${id}`,
    remove: () => rm(folder, { recursive: true, force: true }),
  };
}

/** What playing needs: how Godot runs, Genex's scripts, and the time the call leaves (read again at each start). */
export type ScenarioDeps = { run: GodotRunner; scripts: string; left: () => number };

/** One start of the game as it went: what was said, what Godot printed, and whether it was stopped at its deadline. */
export type Start = { said: Said[]; output: string; timedOut: boolean };

/** Plays one scenario at one size, start after start, until it ends or one start doesn't reach its end. */
export async function playScenario(
  deps: ScenarioDeps,
  install: GodotInstall,
  project: string,
  asked: { scenario: Scenario; size: string },
  job: GodotJobScope,
): Promise<Played> {
  const { scenario, size } = asked;
  const run = await runFolder(project);
  try {
    const parts = startsOf(scenario.steps);
    const starts: Start[] = [];
    let frame = 0;
    for (const [part, steps] of parts.entries()) {
      const plan = {
        scene: scenario.scene,
        size: size.split("x").map(Number),
        dice: scenario.dice,
        saves: playSaves(),
        frame,
        last: part === parts.length - 1,
        steps,
        checks: scenario.checks,
      };
      await createFileInDir(run.folder, `plan-${part}.json`, JSON.stringify(plan));
      const call = scenarioCall(project, deps.scripts, { folder: run.res, part, seconds: scenarioSeconds(steps) });
      const timeoutMs = Math.max(LEAST_START_MS, Math.min(call.timeoutMs, deps.left()));
      const { output, timedOut } = await deps.run(install.binary, { ...call, timeoutMs }, job);
      job.signal.throwIfAborted();
      const said = await readSaid(project, run.folder, part);
      starts.push({ said, output, timedOut });
      frame = said.at(-1)?.frame ?? frame;
      const went = said.some((one) => one.type === "done") && !said.some((one) => one.type === "step" && !one.ok);
      if (!went) break;
    }
    return playedOf(scenario, size, starts);
  } finally {
    await run.remove();
  }
}

/** A step or check that was said, as a line with its moment; null for any other line. */
function saidLine(scenario: Scenario, one: Said): { step: boolean; ok: boolean; line: string } | null {
  const index = Number(one.index);
  const step = one.type === "step" ? scenario.steps[index] : undefined;
  const check = one.type === "check" ? scenario.checks[index] : undefined;
  if (!step && !check) return null;
  const words = step ? stepWords(step) : check && checkWords(check);
  const late = one.late && step?.do === StepKind.Until ? ` ${MESSAGE.Late(step.within)}` : "";
  const went = one.ok ? `ok${foundWords(one)}` : `FAILED${late}: ${failureWords(one)}`;
  return { step: step !== undefined, ok: one.ok === true, line: `${at(one.frame)} ${words}: ${went}` };
}

/** What a play's answer adds: what it never reached, saves cut short, errors with no moment. */
function notesOf(scenario: Scenario, said: readonly Said[], told: { steps: number; checks: number; errors: number }) {
  const restarts = scenario.steps.filter((step) => step.do === StepKind.Restart).length;
  const steps = scenario.steps.length - restarts - told.steps;
  const checks = scenario.checks.length - told.checks;
  const untimed = told.errors > 0 && said.some((one) => one.timesErrors === false);
  return [
    ...(steps + checks > 0 ? [MESSAGE.NotReached(steps, checks)] : []),
    ...(said.some((one) => one.type === "saves-cut") ? [MESSAGE.SavesCut] : []),
    ...(untimed ? [MESSAGE.Untimed] : []),
  ];
}

/** A scenario's answer from what each start said. */
export function playedOf(scenario: Scenario, size: string, starts: readonly Start[]): Played {
  const said = starts.flatMap((start) => start.said);
  const lines = said.flatMap((one) => saidLine(scenario, one) ?? []);
  const steps = lines.filter(({ step }) => step).map(({ line }) => line);
  const checks = lines.filter(({ step }) => !step).map(({ line }) => line);
  const failed = lines.filter(({ ok }) => !ok).map(({ line }) => line);
  const errors = errorLines(starts);
  const stopped = stopOf(scenario, starts);
  return {
    scenario,
    size,
    end: stopped?.end ?? endOf(failed, scenario.allowErrors ? [] : errors),
    steps,
    checks,
    failures: [...(stopped ? [stopped.why] : []), ...failed],
    errors,
    notes: notesOf(scenario, said, { steps: steps.length, checks: checks.length, errors: errors.length }),
  };
}

const foundWords = (said: Said): string => (text(said.found) && said.node ? ` (${text(said.found)})` : "");

function endOf(failures: readonly string[], errors: readonly string[]): ScenarioEnd {
  if (failures.length > 0) return ScenarioEnd.Failed;
  return errors.length > 0 ? ScenarioEnd.Errors : ScenarioEnd.Passed;
}

/** Why the last start ended before its own end, or null when it got there. */
function stopOf(scenario: Scenario, starts: readonly Start[]): { end: ScenarioEnd; why: string } | null {
  const last = starts.at(-1);
  if (!last || last.said.some((one) => one.type === "done")) return null;
  const noScene = last.said.find((one) => one.type === "no-scene");
  if (noScene) return { end: ScenarioEnd.NotStarted, why: MESSAGE.NotStarted(text(noScene.scene)) };
  if (last.timedOut) return { end: ScenarioEnd.Hung, why: MESSAGE.Hung(whereOf(scenario, last)) };
  if (!last.said.some((one) => one.type === "start")) return { end: ScenarioEnd.NotStarted, why: MESSAGE.NothingSaid };
  return { end: ScenarioEnd.Closed, why: MESSAGE.Closed(whereOf(scenario, last)) };
}

/** The step that was going on when a start stopped. */
function whereOf(scenario: Scenario, start: Start): string {
  const begun = start.said.filter((one) => one.type === "begin").at(-1);
  const ended = start.said.some((one) => one.type === "step" && one.index === begun?.index);
  const step = begun && !ended ? scenario.steps[Number(begun.index)] : undefined;
  return step ? MESSAGE.During(stepWords(step)) : MESSAGE.AfterSteps;
}

/** The errors Godot printed, each with the moment the script heard it at, by file and line. */
function errorLines(starts: readonly Start[]): string[] {
  const lines = starts.flatMap(({ said, output }) => {
    const heard = said.filter((one) => one.type === "error");
    return readProblems(output)
      .filter((problem) => isError(problem) && !CLOSING_WORDS.test(problem.message))
      .map((problem) => {
        const moment = heard.find((one) => {
          const words = text(one.message);
          return words !== "" && problem.message.startsWith(words.slice(0, problem.message.length));
        });
        return `${moment ? `${at(moment.frame)} ` : ""}${problemLines([problem])[0] ?? problem.message}`;
      });
  });
  return [...new Set(lines)].slice(0, MAX_ERRORS);
}
