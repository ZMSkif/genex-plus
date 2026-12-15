/**
 * The agent's `measure-performance`: a scene of the game's project played in real time in a window
 * off every screen (`genex_play.gd` with Genex's meter, `genex_measure.gd`), and what its frames
 * took and cost. A run has a warm-up that is thrown away and a few windows of samples, so its own
 * spread says how far to trust it. This module checks the call, writes the job and reads what the
 * meter printed; `performance-report.ts` turns that into the answer and `performance-history.ts`
 * keeps it.
 */
import path from "node:path";
import { MINUTE_MS, SECOND_MS } from "../../shared/duration.ts";
import { isJsonObject } from "../../substrate/fsx.ts";
import { type GodotCall, GodotJob, GodotScript, OFF_SCREEN } from "./godot-run.ts";
import { type KeyPress, keysArg, keysEnd, MAX_PLAY_SECONDS, PLAY_FPS, readKeys } from "./play-input.ts";

/** Genex's meter, shipped beside the backend in `scripts/`; the play script loads it. */
export const MEASURE_SCRIPT = "genex_measure.gd";
/** How many windows the measured seconds are split into: enough to tell a spread. */
export const WINDOWS = 5;
/** The seconds measured, and the warm-up before them, as whole numbers. */
const SECONDS = { least: 5, most: 40, usual: 10 } as const;
const WARMUP = { least: 0, most: 30, usual: 3 } as const;
/** What a target may ask: frames a second, draw calls a frame, megabytes of video memory. */
const TARGET_FPS = { least: 1, most: 1000 } as const;
const TARGET_DRAW_CALLS = { least: 1, most: 1_000_000 } as const;
const TARGET_VIDEO_MEMORY_MB = { least: 1, most: 1_000_000 } as const;
/** A big game may take a minute to load its first scene, before a real-time play as long as the call asks. */
const START_MS = 2 * MINUTE_MS;
/** A baseline's name: words an agent can say again. */
const BASELINE_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
/** The most distinct values one window's list may hold: past it the line isn't the meter's. */
const MAX_VALUES = 100_000;
/** The most characters of a name (a graphics card's, Godot's version) kept. */
const NAME_CHARS = 120;
/** What the game may have had on that hides a frame's cost, as the meter names it. */
const UNDONE: ReadonlySet<string> = new Set(["fpsCap", "vsync", "lowProcessorMode", "windowMode", "windowSize"]);
const WINDOW_LINE = /^GENEX_PERF_WINDOW (\{.*\})$/;
const INFO_LINE = /^GENEX_PERF_INFO (\{.*\})$/;
const FAILED_LINE = /^GENEX_PERF_FAILED (.+)$/m;
const NO_SCENE_LINE = /^GENEX_NO_SCENE (.+)$/m;

const MESSAGE = {
  BadNumber: (key: string, least: number, most: number) => `${key} is a whole number from ${least} to ${most}.`,
  BadName: (key: string) =>
    `${key} is a baseline's name: 1 to 40 letters, digits, spaces, dots, dashes or underscores, such as "before lods".`,
  KeysTooLong: (length: number, total: number) =>
    `keys last ${length} seconds and the play only ${total} (warmup and seconds together): raise them, at most ${MAX_PLAY_SECONDS} together.`,
  TooLong: `warmup and seconds are at most ${MAX_PLAY_SECONDS} together.`,
  Nothing: "The run made no measurement",
  NoScene: (scene: string) => `The run made no measurement: Godot couldn't load ${scene}. Call godot__check.`,
  TimedOut: "the game didn't play to its end in time",
} as const;

/** Why a run measured nothing: the words the agent reads. */
export class MeasureError extends Error {}

/** Values and how often each came: times in microseconds, counts as they are. */
export type Tally = ReadonlyArray<readonly [number, number]>;

/** One window of samples as the meter told it; null where Godot had no number. */
export type PerfWindow = {
  frame: Tally;
  process: Tally;
  physics: Tally;
  draw: Tally;
  gpu: Tally;
  drawCalls: Tally;
  primitives: Tally;
  objects: Tally;
  videoMemory: number | null;
  textureMemory: number | null;
  staticMemory: number | null;
  nodes: number | null;
  orphans: number | null;
};

/** The machine and the run, as the meter told them. */
export type PerfInfo = {
  godot: string;
  gpu: string;
  cpu: string;
  renderer: string;
  driver: string;
  debugBuild: boolean;
  size: string;
  refreshRate: number | null;
  physicsRate: number | null;
  viewports: number | null;
  undone: string[];
  scene: string;
  started: { engineMs: number | null; sceneMs: number | null; firstFrameMs: number | null };
};

/** What the meter printed, read: at least one window. */
export type PerfRun = { info: PerfInfo; windows: PerfWindow[] };

/** What the numbers should stay under. */
export type Budgets = { targetFps: number | null; maxDrawCalls: number | null; maxVideoMemoryMb: number | null };

/** What the agent asked for, checked; the scene and the window's size are the backend's to check. */
export type MeasureRequest = {
  seconds: number;
  warmup: number;
  keys: KeyPress[];
  budgets: Budgets;
  saveAs: string | null;
  compareWith: string | null;
};

type Bounds = { readonly least: number; readonly most: number };

const given = (value: unknown) => value !== undefined && value !== "";

/** A whole number the call names within its bounds, or null when it names none. */
function wholeArg(args: Record<string, unknown>, key: string, { least, most }: Bounds): number | null {
  if (!given(args[key])) return null;
  const value = Number(args[key]);
  if (!Number.isInteger(value) || value < least || value > most) throw new Error(MESSAGE.BadNumber(key, least, most));
  return value;
}

/** A baseline's name, or null when the call names none. */
function nameArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  if (!given(value)) return null;
  if (typeof value !== "string" || !BASELINE_NAME.test(value.trim())) throw new Error(MESSAGE.BadName(key));
  return value.trim();
}

/** The call's arguments, checked: throws the words that say what to fix. */
export function measureRequest(args: Record<string, unknown>): MeasureRequest {
  const seconds = wholeArg(args, "seconds", SECONDS) ?? SECONDS.usual;
  const warmup = wholeArg(args, "warmup", WARMUP) ?? WARMUP.usual;
  const keys = readKeys(typeof args.keys === "string" ? args.keys : "");
  const total = seconds + warmup;
  if (total > MAX_PLAY_SECONDS) throw new Error(MESSAGE.TooLong);
  const last = (keysEnd(keys) - 1) / PLAY_FPS;
  if (last > total) throw new Error(MESSAGE.KeysTooLong(Math.ceil(last), total));
  return {
    seconds,
    warmup,
    keys,
    budgets: {
      targetFps: wholeArg(args, "targetFps", TARGET_FPS),
      maxDrawCalls: wholeArg(args, "maxDrawCalls", TARGET_DRAW_CALLS),
      maxVideoMemoryMb: wholeArg(args, "maxVideoMemoryMb", TARGET_VIDEO_MEMORY_MB),
    },
    saveAs: nameArg(args, "saveAs"),
    compareWith: nameArg(args, "compareWith"),
  };
}

/**
 * The measuring job: real time (never --fixed-fps, where frame rates don't exist), in a window off
 * every screen, with vsync off. The meter is named to the play script, which loads it.
 */
export function measureCall(
  project: string,
  scripts: string,
  asked: MeasureRequest & { scene: string; size: string },
): GodotCall {
  const play = path.join(scripts, GodotScript.Play);
  const meter = path.join(scripts, MEASURE_SCRIPT);
  return {
    job: GodotJob.Measure,
    args: [
      "--position",
      OFF_SCREEN,
      "--resolution",
      asked.size,
      "--disable-vsync",
      "--path",
      project,
      "-s",
      play,
      "--",
      `scene=${asked.scene}`,
      `keys=${keysArg(asked.keys)}`,
      `measure=${meter}`,
      `warmup=${asked.warmup}`,
      `seconds=${asked.seconds}`,
      `windows=${WINDOWS}`,
    ],
    cwd: project,
    reads: [scripts],
    writes: [project],
    stagedInputs: [play, meter],
    timeoutMs: START_MS + (asked.warmup + asked.seconds) * SECOND_MS,
    gpu: true,
  };
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const countOr = (value: unknown): number | null => (isCount(value) ? value : null);
const nameOf = (value: unknown): string => (typeof value === "string" ? value.slice(0, NAME_CHARS) : "");

/** A list of `[value, count]` pairs, or null when it isn't one; nothing told is an empty list. */
function tallyOf(value: unknown): Tally | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_VALUES) return null;
  const fits = value.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every(isCount) && pair[1] > 0);
  return fits ? (value as Tally) : null;
}

/** One window of the meter's, or null when the line isn't one: every list whole, and frames in it. */
function windowOf(said: unknown): PerfWindow | null {
  if (!isJsonObject(said)) return null;
  const frame = tallyOf(said.frame);
  const process = tallyOf(said.process);
  const physics = tallyOf(said.physics);
  const draw = tallyOf(said.draw);
  const gpu = tallyOf(said.gpu);
  const drawCalls = tallyOf(said.drawCalls);
  const primitives = tallyOf(said.primitives);
  const objects = tallyOf(said.objects);
  if (!frame?.length || !process || !physics || !draw || !gpu || !drawCalls || !primitives || !objects) return null;
  return {
    frame,
    process,
    physics,
    draw,
    gpu,
    drawCalls,
    primitives,
    objects,
    videoMemory: countOr(said.videoMemory),
    textureMemory: countOr(said.textureMemory),
    staticMemory: countOr(said.staticMemory),
    nodes: countOr(said.nodes),
    orphans: countOr(said.orphans),
  };
}

/** The machine's line, or null when it names no machine. */
function infoOf(said: unknown): PerfInfo | null {
  if (!isJsonObject(said) || !nameOf(said.gpu) || !nameOf(said.renderer)) return null;
  const started = isJsonObject(said.started) ? said.started : {};
  const undone = Array.isArray(said.undone) ? said.undone.filter((name) => UNDONE.has(name)) : [];
  return {
    godot: nameOf(said.godot),
    gpu: nameOf(said.gpu),
    cpu: nameOf(said.cpu),
    renderer: nameOf(said.renderer),
    driver: nameOf(said.driver),
    debugBuild: said.debugBuild === true,
    size: `${countOr(said.width) ?? 0}x${countOr(said.height) ?? 0}`,
    refreshRate: countOr(said.refreshRate),
    physicsRate: countOr(said.physicsRate),
    viewports: countOr(said.viewports),
    undone,
    scene: nameOf(started.scene),
    started: {
      engineMs: countOr(started.engineMs),
      sceneMs: countOr(started.sceneMs),
      firstFrameMs: countOr(started.firstFrameMs),
    },
  };
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Why the meter told nothing: its own words, the scene Godot couldn't load, the time, or Godot's first problems. */
function whyNothing(output: string, timedOut: boolean, problems: readonly string[]): string {
  const scene = NO_SCENE_LINE.exec(output)?.[1];
  if (scene) return MESSAGE.NoScene(scene.trim());
  const failed = FAILED_LINE.exec(output)?.[1];
  if (failed) return `${MESSAGE.Nothing}: ${failed.trim()}.`;
  const why = timedOut ? [MESSAGE.TimedOut, ...problems] : problems;
  return why.length
    ? `${MESSAGE.Nothing}: ${why.join(" | ")}`
    : `${MESSAGE.Nothing}. Call godot__run-scene to see why.`;
}

/** What the meter printed; throws {@link MeasureError} when it measured nothing. `problems` are Godot's own lines. */
export function readRun(output: string, timedOut: boolean, problems: readonly string[]): PerfRun {
  let info: PerfInfo | null = null;
  const windows: PerfWindow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const window = WINDOW_LINE.exec(line);
    const read = window ? windowOf(parsed(window[1] ?? "")) : null;
    if (read) windows.push(read);
    const said = INFO_LINE.exec(line);
    if (said) info = infoOf(parsed(said[1] ?? "")) ?? info;
  }
  if (!info || windows.length === 0) throw new MeasureError(whyNothing(output, timedOut, problems));
  return { info, windows: windows.slice(0, WINDOWS) };
}
