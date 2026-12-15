/**
 * What a measurement says: the numbers of a run (`performance.ts`) as an answer an agent can act
 * on. Frame times are told as median, 95th and 99th percentile and worst, with the rates they come
 * to; a number Godot didn't give is `unknown: <why>`, never 0. The run's own windows say how far to
 * trust it, and a comparison says better or worse only past the noise, which it names.
 */
import { differences, type PerfRecord, type Spreads } from "./performance-history.ts";
import { type Budgets, type MeasureRequest, type PerfInfo, type PerfRun, type Tally, WINDOWS } from "./performance.ts";

const MEGABYTE = 1024 * 1024;
const USEC_PER_MS = 1000;
const MS_PER_SECOND = 1000;
const MEDIAN = 0.5;
const P95 = 0.95;
const P99 = 0.99;
/** A frame is long past this many medians, and never when it would still make 60 a second. */
const LONG_FRAME_MEDIANS = 2;
const SMOOTH_MS = MS_PER_SECOND / 60;
/** Windows further apart than this, in percent and in milliseconds, make a run unreliable. */
const UNEVEN_PERCENT = 15;
const UNEVEN_MS = 0.15;
/** The same for their 95th percentiles, which another program on the graphics card moves before the medians. */
const UNEVEN_P95_PERCENT = 50;
const UNEVEN_P95_MS = 1;
/** A run needs this many frames in all for its percentiles to mean anything. */
const LEAST_FRAMES = 100;
/** The computer is busy when this share of its processor worked before the run. */
const BUSY_SHARE = 0.5;
/** The least noise a comparison allows, in percent and in each number's own unit: two runs of one game differ by that. */
const LEAST_NOISE_PERCENT = 8;
const LEAST_NOISE = { medianMs: 0.15, p95Ms: 0.3, gpuMs: 0.1, drawCalls: 2, videoMb: 2 } as const;
/** Drawing the same things costs the same calls and memory: their noise is small. */
const COUNTED_NOISE_PERCENT = 3;
/** A pace this near a screen's or a driver's rate, while the known work fills less than half the frame, is set outside Godot. */
const PACE_PERCENT = 3;
const PACED_WORK_SHARE = 0.5;
const PACES = [60, 30, 120, 144] as const;

/** How a compared number moved. Never rename a value: answers carry them. */
export const Verdict = { Better: "better", Worse: "worse", Noise: "within noise", Unsure: "can't tell" } as const;
export type Verdict = (typeof Verdict)[keyof typeof Verdict];

const MESSAGE = {
  Unknown: (why: string) => `unknown: ${why}`,
  NoGpuTime: (info: PerfInfo) =>
    `Godot gave no GPU time with the ${info.renderer} renderer (${info.driver}) on this computer`,
  NoCount: "this Godot doesn't count it",
  NoPhysics: "no physics step ran while it measured",
  NoBusy: "Genex couldn't read it",
  DebugBuild: "debug (the editor's own Godot, not an exported game)",
  ReleaseBuild: "release",
  ThisComputer:
    "These are this computer's numbers, of Godot's debug build in a window off the screen. A phone, or a weaker PC, is many times slower, and an exported game is a little faster: use them to compare before and after here, not as what players get.",
  Undone: (names: readonly string[]) =>
    `While measuring, Genex took off what the game had set that hides a frame's cost or moves its window (${names.join(", ")}): in play the game runs no faster than its own cap.`,
  Viewports: (count: number) => `GPU time is the sum of the game's ${count} viewports, each timed by Godot.`,
  OtherSize: (asked: string, drawn: string) => `Windows drew the window at ${drawn}, not the ${asked} asked for.`,
  Uneven: (percent: number) =>
    `the windows' medians are ${percent}% apart: the computer was busy, or the scene changes as it plays`,
  UnevenP95: (percent: number) =>
    `the windows' slowest frames (95th percentile) are ${percent}% apart: another program took the processor or the graphics card for a while, or the scene changes as it plays`,
  Busy: (percent: number) =>
    `${percent}% of the processor was busy before the game started: close other work, measure again`,
  FewFrames: (frames: number) => `only ${frames} frames were measured: ask for more seconds`,
  Ended: (windows: number) => `the game ended by itself: ${windows} of ${WINDOWS} windows were measured`,
  Paced: (rate: number) =>
    `frames come almost exactly ${rate} a second while the known work fills less than half of each: the graphics driver or the system paces them, so this isn't the frame's cost`,
  NoPrevious: "none: this is the first measurement of this scene, size, renderer and keys",
  NotSame: (what: readonly string[]) => `not compared: it was measured with another ${what.join(", ")}`,
  Unsure: (beforeReliable: boolean) =>
    `${Verdict.Unsure}: ${beforeReliable ? "this run" : "the earlier run"} is unreliable, measure again`,
  Noise: (percent: number, ms: number) => `frame times within ${percent}% (and ${ms} ms) of each other are the same`,
  Summary: (medianMs: number, fps: number, p95Ms: number, reliable: boolean) =>
    `Median frame ${medianMs} ms (${fps} FPS uncapped), 95% of frames within ${p95Ms} ms.${reliable ? "" : " This run is unreliable: see reliability, and measure again before you act on it."}`,
  Budget: {
    Fps: (fps: number) => `${fps} FPS (95% of frames within ${round(MS_PER_SECOND / fps)} ms)`,
    DrawCalls: (most: number) => `at most ${most} draw calls (95% of frames)`,
    VideoMemory: (most: number) => `at most ${most} MB of video memory`,
  },
} as const;

/** A number with two decimals at most: what a person reads. */
export function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The value `share` of a list lies at or under (nearest rank); null for an empty one. */
export function quantile(tally: Tally, share: number): number | null {
  const sorted = [...tally].sort((a, b) => a[0] - b[0]);
  const total = sorted.reduce((sum, [, count]) => sum + count, 0);
  let seen = 0;
  for (const [value, count] of sorted) {
    seen += count;
    if (seen >= share * total) return value;
  }
  return null;
}

/** Several windows' lists as one. */
const joined = (tallies: readonly Tally[]): Tally => tallies.flat();
const countOf = (tally: Tally) => tally.reduce((sum, [, count]) => sum + count, 0);

/** How far apart numbers lie, in percent of the middle one; 0 for fewer than two. */
export function spreadPercent(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
  const [least = 0] = sorted;
  return middle > 0 ? Math.round((100 * ((sorted.at(-1) ?? 0) - least)) / middle) : 0;
}

type Summed = { median: number; p95: number; worst: number };

/** A list's median, 95th percentile and worst in `unit`s; null when it is empty or Godot only ever said 0. */
function summed(tally: Tally, unit: number, zeroIsUnknown = false): Summed | null {
  const worst = quantile(tally, 1);
  if (worst === null || (zeroIsUnknown && worst === 0)) return null;
  const at = (share: number) => round((quantile(tally, share) ?? 0) / unit);
  return { median: at(MEDIAN), p95: at(P95), worst: at(1) };
}

/** Everything a run's windows come to, before any words. */
function digest(run: PerfRun) {
  const all = (key: "frame" | "process" | "physics" | "draw" | "gpu" | "drawCalls" | "primitives" | "objects") =>
    joined(run.windows.map((window) => window[key]));
  const perWindow = (key: "frame" | "gpu" | "drawCalls", share: number) =>
    run.windows.map((window) => quantile(window[key], share) ?? 0);
  const frame = all("frame");
  const last = run.windows.at(-1);
  const first = run.windows[0];
  return {
    frame,
    frames: countOf(frame),
    time: summed(frame, USEC_PER_MS) ?? { median: 0, p95: 0, worst: 0 },
    p99Ms: round((quantile(frame, P99) ?? 0) / USEC_PER_MS),
    process: summed(all("process"), USEC_PER_MS),
    physics: summed(all("physics"), USEC_PER_MS),
    draw: summed(all("draw"), USEC_PER_MS),
    gpu: summed(all("gpu"), USEC_PER_MS, true),
    drawCalls: summed(all("drawCalls"), 1),
    primitives: summed(all("primitives"), 1),
    objects: summed(all("objects"), 1),
    windowMedians: perWindow("frame", MEDIAN).map((us) => round(us / USEC_PER_MS)),
    windowP95s: perWindow("frame", P95).map((us) => round(us / USEC_PER_MS)),
    spreads: {
      medianMs: spreadPercent(perWindow("frame", MEDIAN)),
      p95Ms: spreadPercent(perWindow("frame", P95)),
      gpuMs: spreadPercent(perWindow("gpu", MEDIAN)),
      drawCalls: spreadPercent(perWindow("drawCalls", MEDIAN)),
    } satisfies Spreads,
    last,
    first,
  };
}
type Digest = ReturnType<typeof digest>;

/** The rate something outside Godot seems to hold the frames at, or null: told only when the GPU's own time is known. */
function pacedAt(info: PerfInfo, { time, process, gpu }: Digest): number | null {
  if (!gpu || !process || process.median + gpu.median > time.median * PACED_WORK_SHARE) return null;
  const near = (rate: number) => Math.abs((time.median * rate) / MS_PER_SECOND - 1) * 100 <= PACE_PERCENT;
  const screen = info.refreshRate ? [info.refreshRate, info.refreshRate / 2] : [];
  const rate = [...PACES, ...screen].find(near);
  return rate === undefined ? null : Math.round(rate);
}

/** Why a run can't be trusted, in the agent's words; empty when it can. */
function doubts(run: PerfRun, read: Digest, busy: number | null): string[] {
  const apart = Math.max(...read.windowMedians) - Math.min(...read.windowMedians);
  const uneven = read.spreads.medianMs > UNEVEN_PERCENT && apart > UNEVEN_MS;
  const apartP95 = Math.max(...read.windowP95s) - Math.min(...read.windowP95s);
  const unevenP95 = read.spreads.p95Ms > UNEVEN_P95_PERCENT && apartP95 > UNEVEN_P95_MS;
  const paced = pacedAt(run.info, read);
  return [
    ...(uneven ? [MESSAGE.Uneven(read.spreads.medianMs)] : []),
    ...(unevenP95 ? [MESSAGE.UnevenP95(read.spreads.p95Ms)] : []),
    ...(busy !== null && busy > BUSY_SHARE ? [MESSAGE.Busy(Math.round(busy * 100))] : []),
    ...(read.frames < LEAST_FRAMES ? [MESSAGE.FewFrames(read.frames)] : []),
    ...(run.windows.length < WINDOWS ? [MESSAGE.Ended(run.windows.length)] : []),
    ...(paced !== null ? [MESSAGE.Paced(paced)] : []),
  ];
}

const megabytes = (bytes: number | null | undefined) => (bytes ? round(bytes / MEGABYTE) : null);
const orUnknown = <T>(value: T | null | undefined, why: string): T | string => value ?? MESSAGE.Unknown(why);

/** Each budget the call named, what was measured, and whether it is met; unknown when the number is. */
function budgetLines(budgets: Budgets, read: Digest) {
  const video = megabytes(read.last?.videoMemory);
  const { targetFps, maxDrawCalls, maxVideoMemoryMb } = budgets;
  const line = (budget: string, measured: number | null, most: number) => ({
    budget,
    measured: orUnknown(measured, MESSAGE.NoCount),
    met: measured === null ? MESSAGE.Unknown(MESSAGE.NoCount) : measured <= most,
  });
  return [
    ...(targetFps ? [line(MESSAGE.Budget.Fps(targetFps), read.time.p95, MS_PER_SECOND / targetFps)] : []),
    ...(maxDrawCalls ? [line(MESSAGE.Budget.DrawCalls(maxDrawCalls), read.drawCalls?.p95 ?? null, maxDrawCalls)] : []),
    ...(maxVideoMemoryMb ? [line(MESSAGE.Budget.VideoMemory(maxVideoMemoryMb), video, maxVideoMemoryMb)] : []),
  ];
}

type Change = { was: number; now: number; changePercent: number; verdict: Verdict };

/** One number then and now: a change only past the noise, in percent and in its own unit. */
function change(was: number, now: number, noisePercent: number, least: number): Change {
  const moved = now - was;
  const changePercent = was > 0 ? Math.round((100 * moved) / was) : 0;
  const small = Math.abs(moved) <= least || Math.abs(moved) <= (was * noisePercent) / 100;
  const verdict = moved > 0 ? Verdict.Worse : Verdict.Better;
  return { was, now, changePercent, verdict: small ? Verdict.Noise : verdict };
}

/** Two measurements of the same test: each number, and the frame's verdict (its median's, else its 95th percentile's). */
export function compare(before: PerfRecord, now: PerfRecord) {
  const noise = (key: keyof Spreads, least: number) => Math.max(least, before.spreads[key], now.spreads[key]);
  const timed = (key: "medianMs" | "p95Ms") =>
    change(before[key], now[key], noise(key, LEAST_NOISE_PERCENT), LEAST_NOISE[key]);
  const maybe = (key: "gpuMs" | "drawCalls" | "videoMb", percent: number) => {
    const [was, is] = [before[key], now[key]];
    return was === null || is === null ? {} : { [key]: change(was, is, percent, LEAST_NOISE[key]) };
  };
  const medianMs = timed("medianMs");
  const p95Ms = timed("p95Ms");
  const changes: Record<string, Change> = {
    medianMs,
    p95Ms,
    ...maybe("gpuMs", noise("gpuMs", LEAST_NOISE_PERCENT)),
    ...maybe("drawCalls", noise("drawCalls", COUNTED_NOISE_PERCENT)),
    ...maybe("videoMb", COUNTED_NOISE_PERCENT),
  };
  const moved = medianMs.verdict === Verdict.Noise ? p95Ms.verdict : medianMs.verdict;
  const unsure = !(before.reliable && now.reliable);
  return {
    // The numbers stay in `changes`; a run that can't be trusted proves nothing either way.
    verdict: unsure ? MESSAGE.Unsure(before.reliable) : moved,
    noise: MESSAGE.Noise(noise("medianMs", LEAST_NOISE_PERCENT), LEAST_NOISE.medianMs),
    changes,
    measured: before.at,
    commit: before.commit,
    reliable: before.reliable,
    ...(before.godot === now.godot ? {} : { godot: before.godot }),
  };
}

/** The measurement as the history keeps it. */
export function recordOf(
  run: PerfRun,
  asked: MeasureRequest & { size: string; keysText: string },
  at: { at: string; commit: string | null; busy: number | null },
): PerfRecord {
  const read = digest(run);
  return {
    at: at.at,
    baseline: asked.saveAs,
    commit: at.commit,
    scene: run.info.scene,
    size: asked.size,
    renderer: run.info.renderer,
    gpu: run.info.gpu,
    godot: run.info.godot,
    keys: asked.keysText,
    seconds: asked.seconds,
    warmup: asked.warmup,
    reliable: doubts(run, read, at.busy).length === 0,
    medianMs: read.time.median,
    p95Ms: read.time.p95,
    worstMs: read.time.worst,
    gpuMs: read.gpu?.median ?? null,
    drawCalls: read.drawCalls?.median ?? null,
    videoMb: megabytes(read.last?.videoMemory),
    spreads: read.spreads,
  };
}

/** The comparison with a baseline, or what keeps the two from being the same test. */
export function againstBaseline(baseline: PerfRecord, now: PerfRecord) {
  const other = differences(baseline, now);
  return other.length ? MESSAGE.NotSame(other) : compare(baseline, now);
}

/** What the agent should know besides the numbers. */
function notesOf(info: PerfInfo, asked: { size: string }): string[] {
  return [
    MESSAGE.ThisComputer,
    ...(info.undone.length ? [MESSAGE.Undone(info.undone)] : []),
    ...((info.viewports ?? 1) > 1 ? [MESSAGE.Viewports(info.viewports ?? 1)] : []),
    ...(info.size === asked.size ? [] : [MESSAGE.OtherSize(asked.size, info.size)]),
  ];
}

/** The measurement's answer: frames, what they cost, the machine, how far to trust it, budgets and the comparison with before. */
export function report(
  run: PerfRun,
  asked: MeasureRequest & { size: string },
  record: PerfRecord,
  around: { busy: number | null; previous: PerfRecord | null },
) {
  const read = digest(run);
  const { info } = run;
  const why = doubts(run, read, around.busy);
  const longerThanMs = round(Math.max(LONG_FRAME_MEDIANS * read.time.median, SMOOTH_MS));
  const long = countOf(read.frame.filter(([us]) => us / USEC_PER_MS > longerThanMs));
  const fps = (ms: number) => (ms > 0 ? Math.round(MS_PER_SECOND / ms) : 0);
  const budgets = budgetLines(asked.budgets, read);
  return {
    scene: info.scene,
    frame: {
      medianMs: read.time.median,
      p95Ms: read.time.p95,
      p99Ms: read.p99Ms,
      worstMs: read.time.worst,
      fps: fps(read.time.median),
      fpsIn95PercentOfFrames: fps(read.time.p95),
      longFrames: { count: long, longerThanMs, of: read.frames },
    },
    cpuMs: {
      process: orUnknown(read.process, MESSAGE.NoCount),
      physicsStep: orUnknown(read.physics, MESSAGE.NoPhysics),
      physicsStepsPerSecond: orUnknown(info.physicsRate, MESSAGE.NoCount),
      drawing: orUnknown(read.draw, MESSAGE.NoCount),
    },
    gpuMs: orUnknown(read.gpu, MESSAGE.NoGpuTime(info)),
    draws: {
      drawCalls: orUnknown(read.drawCalls, MESSAGE.NoCount),
      primitives: orUnknown(read.primitives, MESSAGE.NoCount),
      objects: orUnknown(read.objects, MESSAGE.NoCount),
    },
    memoryMb: {
      video: orUnknown(megabytes(read.last?.videoMemory), MESSAGE.NoCount),
      textures: orUnknown(megabytes(read.last?.textureMemory), MESSAGE.NoCount),
      static: orUnknown(megabytes(read.last?.staticMemory), MESSAGE.NoCount),
    },
    nodes: {
      count: orUnknown(read.last?.nodes, MESSAGE.NoCount),
      atFirst: orUnknown(read.first?.nodes, MESSAGE.NoCount),
      orphans: orUnknown(read.last?.orphans, MESSAGE.NoCount),
    },
    startupMs: {
      engine: orUnknown(info.started.engineMs, MESSAGE.NoCount),
      sceneLoad: orUnknown(info.started.sceneMs, MESSAGE.NoCount),
      untilFirstFrame: orUnknown(info.started.firstFrameMs, MESSAGE.NoCount),
    },
    machine: {
      gpu: info.gpu,
      cpu: info.cpu,
      renderer: info.renderer,
      driver: info.driver,
      size: info.size,
      godot: info.godot,
      build: info.debugBuild ? MESSAGE.DebugBuild : MESSAGE.ReleaseBuild,
      // Every Godot job of the plugin's runs in Genex's sandbox; there is no way around it.
      sandboxed: true,
    },
    reliability: {
      reliable: why.length === 0,
      spreadPercent: read.spreads.medianMs,
      windowMediansMs: read.windowMedians,
      processorBusyBefore: around.busy === null ? MESSAGE.Unknown(MESSAGE.NoBusy) : `${Math.round(around.busy * 100)}%`,
      why,
    },
    ...(budgets.length ? { budgets } : {}),
    previous: around.previous ? compare(around.previous, record) : MESSAGE.NoPrevious,
    notes: notesOf(info, asked),
    summary: MESSAGE.Summary(read.time.median, fps(read.time.median), read.time.p95, why.length === 0),
  };
}
