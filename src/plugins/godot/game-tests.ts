/**
 * The agent's tools over the game's own playtests: `play-scenario` (one scenario or all of them),
 * `compare-stills` (pictures against their baselines) and `test-report`, which runs the check, the
 * game's own tests, the scenarios and the pictures and puts what they found into one answer and one
 * file in the game, each finding with its priority and how to see it again, and what nothing tested.
 */
import { MINUTE_MS, SECOND_MS } from "../../shared/duration.ts";
import { errorMessage } from "../../shared/errors.ts";
import { HOOK_IMAGES_MAX } from "../../shared/plugin-hooks.ts";
import type { PluginContext } from "../../plugin-sdk/index.d.ts";
import { type GodotInstall, versionName } from "./find-godot.ts";
import { type GodotProblem, isError, problemLines } from "./godot-output.ts";
import type { GodotJobScope, GodotRunner } from "./godot-run.ts";
import { findTestFramework } from "./godot-tests.ts";
import {
  Covers,
  loadScenarios,
  ownPlaytests,
  type Refused,
  type Scenario,
  scenarioNames,
  sizeOf,
  StepKind,
  USUAL_SIZE,
} from "./scenario-file.ts";
import { type PlayedTogether, playTogether } from "./scenario-players.ts";
import { LEAST_START_MS, type Played, playScenario, ScenarioEnd } from "./scenario-run.ts";
import { Finding, Priority, RULES } from "./test-priority.ts";
import { type Found, type Report, reportText, writeReport } from "./test-report-file.ts";
import { chosenViews, type Compared, compareView, readViews, ViewEnd } from "./visual.ts";

/** A call's whole time (plugin.json's `timeoutMs`, nine minutes) less what its answer takes. */
const CALL_MS = 9 * MINUTE_MS - 15 * SECOND_MS;
/** How long the report's own start of the main scene plays. */
const START_SECONDS = 2;
/** The most warnings the report names. */
const MAX_WARNINGS = 10;

/** The parts of a report. Never rename a value: calls name them. */
export const ReportPart = { Check: "check", Tests: "tests", Scenarios: "scenarios", Pictures: "pictures" } as const;
export type ReportPart = (typeof ReportPart)[keyof typeof ReportPart];

const MESSAGE = {
  NoTime: "Genex stopped here: the call's time was used up.",
  TimeUp: (what: string) => `${what}: no time was left in the call, run it by itself`,
  Scenarios: (played: number, passed: number) => `${passed} of ${played} plays passed.`,
  Pictures: (same: number, all: number) => `${same} of ${all} pictures are as their baseline.`,
  Kept: (count: number) =>
    `Kept ${count} pictures as the baseline. Look at each one: later pictures are compared with it.`,
  BadPart: `only is one or more of ${Object.values(ReportPart).join(", ")}, comma-separated.`,
  CheckStopped: "Godot's check stopped before its end.",
  CheckRan: (errors: number, warnings: number) => `Godot's check: ${errors} errors, ${warnings} warnings`,
  TestsRan: (summary: string) => `The game's own tests: ${summary}`,
  StartRan: `The main scene's first ${START_SECONDS} seconds`,
  ScenarioRan: (name: string, size: string, end: string) => `Scenario ${name} at ${size}: ${end}`,
  ViewRan: (name: string, size: string, words: string) => `Picture ${name} at ${size}: ${words}`,
  Past: (what: string) => `${what} is past the screen's edge`,
  Under: (what: string) => `${what} are on top of each other`,
  MoreWarnings: (more: number) => `${more} more warnings`,
  Not: {
    Part: (part: string) => `${part}: left out of this report`,
    Tests: "Unit tests: the project has neither GUT nor gdUnit4",
    Scenarios: "Playing the game through: it has no scenarios (playtests/<name>.json)",
    Covers: (kinds: readonly string[]) => `No scenario covers ${kinds.join(", ")}`,
    Upright: "No scenario plays at an upright phone's size",
    Touch: "No scenario uses touch",
    Pad: "No scenario uses a gamepad",
    Pictures: "How it looks: it names no pictures to compare (playtests/visual.json)",
    Baseline: (view: string) => `The look of ${view}: it has no baseline to compare with`,
    Players: "Play between several players: no scenario has players",
    Always:
      "Never part of this report: play over the internet or through an online service, lag and lost packets, speed and memory, real phones, sound, and whether it is fun",
  },
} as const;

/** What the tools take from the backend. */
export type GameTestsBase = {
  run: GodotRunner;
  scripts: string;
  /** Whether this is a Windows computer, the only one where copies of a game reach each other (`scenario-players.ts`). */
  windows: boolean;
  now: () => number;
  /** The open game's project, its Godot, the scope its jobs run under and the plugin's storage. */
  open(
    context: PluginContext,
  ): Promise<{ project: string; install: GodotInstall; job: GodotJobScope; storage: string }>;
  /** An import, so a play finds the project's classes and pictures. */
  importProject(install: GodotInstall, project: string, job: GodotJobScope): Promise<unknown>;
  check(
    install: GodotInstall,
    project: string,
    job: GodotJobScope,
  ): Promise<{ problems: GodotProblem[]; checked: number | null; timedOut: boolean }>;
  /** The game's own tests, as the `test` tool answers them. */
  test(context: PluginContext, job: GodotJobScope): Promise<{ ok: boolean; summary: string; failures?: string[] }>;
};

type Args = Record<string, unknown>;
/** One call at work: the opened game, and the time the call has left. */
type Call = Awaited<ReturnType<GameTestsBase["open"]>> & { base: GameTestsBase; left: () => number };

async function openCall(base: GameTestsBase, context: PluginContext): Promise<Call> {
  const until = base.now() + CALL_MS;
  const opened = await base.open(context);
  const budget = { until, now: base.now, least: LEAST_START_MS, refusal: MESSAGE.NoTime };
  return { ...opened, job: { ...opened.job, budget }, base, left: () => until - base.now() };
}

const textArg = (args: Args, key: string): string => (typeof args[key] === "string" ? args[key].trim() : "");

/** Plays scenarios at their sizes, one after another; those the call has no time for are named instead. */
async function playAll(call: Call, scenarios: readonly Scenario[], size: string | null) {
  const played: Played[] = [];
  const notPlayed: string[] = [];
  for (const scenario of scenarios)
    for (const at of size ? [size] : scenario.sizes) {
      const name = `${scenario.name} at ${at}`;
      if (call.left() < LEAST_START_MS) {
        notPlayed.push(MESSAGE.TimeUp(name));
        continue;
      }
      const result = await playOne(call, scenario, at);
      if ("played" in result) played.push(result.played);
      else notPlayed.push(`${name}: ${result.notPlayed}`);
    }
  return { played, notPlayed };
}

/** One scenario at one size: a single copy of the game, or its players' copies together. */
async function playOne(call: Call, scenario: Scenario, size: string): Promise<PlayedTogether> {
  const deps = { run: call.base.run, scripts: call.base.scripts, left: call.left, windows: call.base.windows };
  const asked = { scenario, size };
  if (scenario.players.length > 0) return playTogether(deps, call.install, call.project, asked, call.job);
  return { played: await playScenario(deps, call.install, call.project, asked, call.job) };
}

const isPassed = (played: Played): boolean => played.end === ScenarioEnd.Passed;

/** One play as the answer tells it: everything when it was asked for by name or didn't pass, else only how it ended. */
function playAnswer(played: Played, whole: boolean) {
  const { scenario, size, end, steps, checks, failures, errors, notes } = played;
  const head = { scenario: scenario.name, size, result: end };
  if (!whole && isPassed(played)) return head;
  return {
    ...head,
    ...(failures.length ? { failures } : {}),
    ...(errors.length ? { errors } : {}),
    steps,
    checks,
    ...(notes.length ? { notes } : {}),
  };
}

const refusedWords = ({ name, why }: Refused): string => `${name}: ${why}`;

/** The agent's `play-scenario`: one scenario, or all the game has, each at its sizes. */
export async function playScenarios(base: GameTestsBase, args: Args, context: PluginContext) {
  const call = await openCall(base, context);
  const size = args.size === undefined || args.size === "" ? null : sizeOf(args.size, "size");
  const name = textArg(args, "name");
  const { scenarios, refused } = await loadScenarios(call.project, name);
  if (scenarios.length > 0) await base.importProject(call.install, call.project, call.job);
  const { played, notPlayed } = await playAll(call, scenarios, size);
  const passed = played.filter(isPassed).length;
  return {
    ok: passed === played.length && refused.length + notPlayed.length === 0,
    summary: MESSAGE.Scenarios(played.length, passed),
    plays: played.map((one) => playAnswer(one, name !== "")),
    ...(refused.length ? { unreadable: refused.map(refusedWords) } : {}),
    ...(notPlayed.length ? { notPlayed } : {}),
  };
}

/** Takes and compares views, one after another; those the call has no time for are named instead. */
async function compareAll(call: Call, name: string, keep: boolean) {
  const views = chosenViews(await readViews(call.project), name);
  const compared: Compared[] = [];
  const notTaken: string[] = [];
  const deps = { run: call.base.run, scripts: call.base.scripts, storage: call.storage };
  for (const view of views) {
    if (call.left() < LEAST_START_MS) notTaken.push(MESSAGE.TimeUp(view.name));
    else compared.push(await compareView(deps, call.install, call.project, { view, keep }, call.job));
  }
  return { compared, notTaken };
}

const uiWords = ({ ui }: Compared): string[] => [
  ...ui.offscreen.map(MESSAGE.Past),
  ...ui.overlapping.map(MESSAGE.Under),
];

/** A view as the answer tells it. */
function viewAnswer(one: Compared) {
  const { view, end, changedPercent, words } = one;
  const ui = uiWords(one);
  return {
    view: view.name,
    size: view.size,
    result: end,
    ...(changedPercent === undefined ? {} : { changedPercent }),
    why: words,
    ...(ui.length ? { interface: ui } : {}),
  };
}

/** The agent's `compare-stills`: the game's named pictures against their baselines, or kept as them. */
export async function compareStills(base: GameTestsBase, args: Args, context: PluginContext) {
  const keep = args.keep === true;
  const call = await openCall(base, context);
  await base.importProject(call.install, call.project, call.job);
  const { compared, notTaken } = await compareAll(call, textArg(args, "view"), keep);
  const good = compared.filter(({ end }) => end === ViewEnd.Same || end === ViewEnd.Kept).length;
  return {
    ok: good === compared.length && notTaken.length === 0,
    summary: keep ? MESSAGE.Kept(good) : MESSAGE.Pictures(good, compared.length),
    views: compared.map(viewAnswer),
    ...(notTaken.length ? { notTaken } : {}),
    images: compared
      .flatMap(({ pictures }) => pictures)
      .slice(0, HOOK_IMAGES_MAX)
      .map(({ name, data }) => ({ mimeType: "image/png", data, label: name })),
  };
}

/** A part's findings, what ran, and what it left untested. */
type PartResult = { findings: Found[]; ran: string[]; notTested: string[] };

const found = (kind: Finding, what: string, repeat: string, priority?: Priority): Found => ({
  priority: priority ?? RULES[kind].priority,
  kind,
  what,
  repeat,
});

/** What the check found: each error, and the warnings, the rest of them counted. */
async function checkPart(call: Call): Promise<PartResult> {
  const repeat = "godot__check";
  const result = await call.base.check(call.install, call.project, call.job);
  const errors = problemLines(result.problems.filter(isError));
  const warnings = problemLines(result.problems.filter((problem) => !isError(problem)));
  const findings = errors.map((line) => found(Finding.BrokenFile, line, repeat));
  if (result.timedOut) findings.push(found(Finding.Hung, MESSAGE.CheckStopped, repeat));
  else if (result.checked === null) findings.push(found(Finding.Closed, MESSAGE.CheckStopped, repeat));
  findings.push(...warnings.slice(0, MAX_WARNINGS).map((line) => found(Finding.Warning, line, repeat)));
  const more = warnings.length - MAX_WARNINGS;
  if (more > 0) findings.push(found(Finding.Warning, MESSAGE.MoreWarnings(more), repeat));
  return { findings, ran: [MESSAGE.CheckRan(errors.length, warnings.length)], notTested: [] };
}

/** What the game's own tests found. */
async function testsPart(call: Call, context: PluginContext): Promise<PartResult> {
  if (!(await findTestFramework(call.project))) return { findings: [], ran: [], notTested: [MESSAGE.Not.Tests] };
  const { ok, summary, failures = [] } = await call.base.test(context, call.job);
  const named = ok || failures.length ? failures : [summary];
  const findings = named.map((failure) => found(Finding.TestFailed, failure, "godot__test"));
  return { findings, ran: [MESSAGE.TestsRan(summary)], notTested: [] };
}

/** The finding each end of a play is. */
const END_FINDING: Record<Exclude<ScenarioEnd, "passed">, Finding> = {
  [ScenarioEnd.Failed]: Finding.ScenarioFailed,
  [ScenarioEnd.Errors]: Finding.ErrorPrinted,
  [ScenarioEnd.NotStarted]: Finding.NotStartable,
  [ScenarioEnd.Closed]: Finding.Closed,
  [ScenarioEnd.Hung]: Finding.Hung,
};

/** What a play found: its failures as one finding (of the scenario's own priority), and the errors it printed as another. */
export function playFindings(played: Played, repeat: string): Found[] {
  const { scenario, size, end, failures, errors } = played;
  const named = (lines: readonly string[]) => `${scenario.name} at ${size}: ${lines.join("; ")}`;
  if (end === ScenarioEnd.Passed) return [];
  const kind = END_FINDING[end];
  if (kind === Finding.ErrorPrinted) return [found(kind, named(errors), repeat)];
  const own = kind === Finding.ScenarioFailed ? scenario.priority : undefined;
  const printed = errors.length ? [found(Finding.ErrorPrinted, named(errors), repeat)] : [];
  return [found(kind, named(failures), repeat, own), ...printed];
}

const playRepeat = ({ scenario, size }: Played) => `godot__play-scenario name=${scenario.name} size=${size}`;

/** The report's own first play: the main scene, two seconds, nothing pressed. */
const START: Scenario = {
  name: "the main scene",
  about: "",
  covers: Covers.States,
  scene: "",
  sizes: [USUAL_SIZE],
  dice: 1,
  priority: Priority.P0,
  allowErrors: false,
  steps: [{ do: StepKind.Wait, seconds: START_SECONDS }],
  checks: [],
  players: [],
};

/** What playing found: the main scene's start, then every scenario, and what none of them covers. */
async function scenariosPart(call: Call): Promise<PartResult> {
  const start = await playAll(call, [START], null);
  const findings = start.played.flatMap((one) => playFindings(one, "godot__run-scene"));
  if ((await scenarioNames(call.project)).length === 0)
    return { findings, ran: [MESSAGE.StartRan], notTested: [...start.notPlayed, MESSAGE.Not.Scenarios] };
  const { scenarios, refused } = await loadScenarios(call.project, "");
  const { played, notPlayed } = await playAll(call, scenarios, null);
  const broken = refused.map((one) =>
    found(Finding.BrokenScenario, refusedWords(one), `godot__play-scenario name=${one.name}`),
  );
  return {
    findings: [...findings, ...played.flatMap((one) => playFindings(one, playRepeat(one))), ...broken],
    ran: [MESSAGE.StartRan, ...played.map((one) => MESSAGE.ScenarioRan(one.scenario.name, one.size, one.end))],
    notTested: [
      ...start.notPlayed,
      ...notPlayed,
      ...uncovered(scenarios),
      ...(scenarios.some(({ players }) => players.length > 0) ? [] : [MESSAGE.Not.Players]),
    ],
  };
}

/** Whether a window's size is taller than wide. */
function isUpright(size: string): boolean {
  const [width = 0, height = 0] = size.split("x").map(Number);
  return height > width;
}

/** What no scenario does: kinds of play (several players are told of on their own), an upright window, touch and a gamepad. */
export function uncovered(scenarios: readonly Scenario[]): string[] {
  const missing = Object.values(Covers).filter(
    (kind) => kind !== Covers.Multiplayer && !scenarios.some((one) => one.covers === kind),
  );
  const steps = scenarios.flatMap((one) => [one, ...one.players]).flatMap((one) => one.steps);
  const touches = steps.some((step) => step.do === StepKind.Tap || (step.do === StepKind.Drag && step.touch));
  const pads = steps.some((step) => "keys" in step && step.keys.some((key) => /^(pad|r?stick)_/.test(key)));
  return [
    ...(missing.length ? [MESSAGE.Not.Covers(missing)] : []),
    ...(scenarios.some((one) => one.sizes.some(isUpright)) ? [] : [MESSAGE.Not.Upright]),
    ...(touches ? [] : [MESSAGE.Not.Touch]),
    ...(pads ? [] : [MESSAGE.Not.Pad]),
  ];
}

/** What one picture found: a change past its tolerance, a picture not taken, and the interface problems seen in it. */
function viewFindings(one: Compared): Found[] {
  const { name, size } = one.view;
  const repeat = `godot__compare-stills view=${name}`;
  const at = `${name} at ${size}`;
  return [
    ...(one.end === ViewEnd.Changed ? [found(Finding.PictureChanged, `${at}: ${one.words}`, repeat)] : []),
    ...(one.end === ViewEnd.NotTaken ? [found(Finding.BrokenScenario, `${at}: ${one.words}`, repeat)] : []),
    ...uiWords(one).map((words) => found(Finding.InterfaceOff, `${at}: ${words}`, repeat)),
  ];
}

/** What the pictures found. */
async function picturesPart(call: Call): Promise<PartResult> {
  if ((await readViews(call.project)).length === 0) return { findings: [], ran: [], notTested: [MESSAGE.Not.Pictures] };
  const { compared, notTaken } = await compareAll(call, "", false);
  const bare = compared.filter(({ end }) => end === ViewEnd.NoBaseline);
  return {
    findings: compared.flatMap(viewFindings),
    ran: compared.map((one) => MESSAGE.ViewRan(one.view.name, one.view.size, one.words)),
    notTested: [...notTaken, ...bare.map(({ view }) => MESSAGE.Not.Baseline(view.name))],
  };
}

const PARTS: Record<ReportPart, (call: Call, context: PluginContext) => Promise<PartResult>> = {
  [ReportPart.Check]: checkPart,
  [ReportPart.Tests]: testsPart,
  [ReportPart.Scenarios]: scenariosPart,
  [ReportPart.Pictures]: picturesPart,
};

/** One part of the report; what stops it is said as not tested, never lost with the others. */
async function runPart(part: ReportPart, call: Call, context: PluginContext): Promise<PartResult> {
  const without = (why: string): PartResult => ({ findings: [], ran: [], notTested: [why] });
  if (call.left() < LEAST_START_MS) return without(MESSAGE.TimeUp(part));
  return PARTS[part](call, context).catch((error: unknown) => {
    context.signal.throwIfAborted();
    return without(`${part}: ${errorMessage(error)}`);
  });
}

/** The parts a call asks for, all of them when it names none. */
function partsArg(value: unknown): ReportPart[] {
  const all = Object.values(ReportPart);
  if (value === undefined || value === "") return all;
  const asked = new Set(
    String(value)
      .split(",")
      .map((part) => part.trim().toLowerCase())
      .filter(Boolean),
  );
  const parts = all.filter((part) => asked.has(part));
  if (parts.length === 0 || parts.length !== asked.size) throw new Error(MESSAGE.BadPart);
  return parts;
}

/** The agent's `test-report`: every part in turn, its findings by priority, in the answer and in the game's report file. */
export async function testReport(base: GameTestsBase, args: Args, context: PluginContext) {
  const parts = partsArg(args.only);
  const call = await openCall(base, context);
  // Where the report goes is made first: a folder that can't be written is told before minutes of play.
  await ownPlaytests(call.project);
  if (!parts.includes(ReportPart.Check)) await base.importProject(call.install, call.project, call.job);
  const results: PartResult[] = [];
  for (const part of parts) results.push(await runPart(part, call, context));
  const left = Object.values(ReportPart).filter((part) => !parts.includes(part));
  const report: Report = {
    at: new Date(base.now()),
    godot: versionName(call.install.version),
    findings: results.flatMap(({ findings }) => findings).sort((a, b) => a.priority.localeCompare(b.priority)),
    ran: results.flatMap(({ ran }) => ran),
    notTested: [...left.map(MESSAGE.Not.Part), ...results.flatMap(({ notTested }) => notTested), MESSAGE.Not.Always],
  };
  const file = await writeReport(call.project, reportText(report));
  const count = (one: Priority) => report.findings.filter(({ priority }) => priority === one).length;
  return {
    ok: report.findings.length === 0,
    counts: Object.fromEntries(Object.values(Priority).map((one) => [one, count(one)])),
    findings: report.findings.map(({ priority, what, repeat }) => ({ priority, what, repeat })),
    ran: report.ran,
    notTested: report.notTested,
    file,
  };
}
