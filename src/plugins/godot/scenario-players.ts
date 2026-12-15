/**
 * A scenario with players: two to four copies of the game on one computer, each with its own start
 * arguments, saves, steps and checks, that meet over this computer's own network address. Genex's
 * launcher (`genex_players.gd`) starts them all inside one sandbox job and ends every one; each plays
 * its plan with the scenario script in real time, not faster as a single copy does, since a
 * connection's waits are real.
 *
 * Windows only. srt-win lets the sandbox user connect to loopback ports 60080-60089 and no others, for TCP
 * and UDP, so a run plays on a free port of that range, which the game takes as a start argument.
 * On a Mac Genex's native jobs have no network at all, this computer's own included, so there the
 * scenario is named as not played.
 */
import path from "node:path";
import { SECOND_MS } from "../../shared/duration.ts";
import { createFileInDir, ensureDirBelow, isJsonObject } from "../../substrate/fsx.ts";
import { SRT_PROXY_PORT_RANGE } from "../../substrate/sandbox-unavailable.ts";
import type { GodotInstall } from "./find-godot.ts";
import { COLOUR, type GodotCall, GodotJob, type GodotJobScope, GodotScript, readStaged } from "./godot-run.ts";
import { type Player, type Scenario, scenarioSeconds, StepKind } from "./scenario-file.ts";
import {
  type Played,
  playedOf,
  playSaves,
  readSaid,
  runFolder,
  SCENARIO_SCRIPT,
  type ScenarioDeps,
  ScenarioEnd,
  type Start,
  startsOf,
} from "./scenario-run.ts";

/** Genex's launcher of the copies, shipped beside the backend in `scripts/`. */
export const PLAYERS_SCRIPT = "genex_players.gd";
/** The launcher's own project: the run's folder, so that nothing of the game runs in the launcher. */
const LAUNCHER_PROJECT =
  'config_version=5\n\n[application]\n\nconfig/name="Genex players"\n\n[debug]\n\nfile_logging/enable_file_logging.pc=false\n';
/** What all the copies' starts take beside their steps, the most a run lasts, and the least worth starting. */
const START_SECONDS = 30;
const MAX_RUN_SECONDS = 240;
/** What the launcher has past its limit: its own ten seconds of grace, its start and its end. */
const CLOSE_SECONDS = 25;
/** How bad each end is, worst first: the copy that failed first usually explains the others. */
const WORST: readonly ScenarioEnd[] = [
  ScenarioEnd.NotStarted,
  ScenarioEnd.Closed,
  ScenarioEnd.Hung,
  ScenarioEnd.Failed,
  ScenarioEnd.Errors,
  ScenarioEnd.Passed,
];

const MESSAGE = {
  WindowsOnly:
    "copies of a game can reach each other only on Windows: on a Mac Genex runs Godot with no network at all, this computer's own included",
  NoPort: (low: number, high: number) =>
    `none of the ports ${low} to ${high}, the only ones Genex's sandbox leaves open between programs, is free now: close another game or Genex, then try again`,
  NeverStarted: (before: string) => `It was never started: ${before} did not get far enough for others to join.`,
} as const;

/** What the launcher says at its end: the run's port, and the copies (by number) it stopped or never started. */
type Ended = { port: number; stopped: unknown[]; never: unknown[] };

/** A scenario with players as it was played, or why it could not be. */
export type PlayedTogether = { played: Played } | { notPlayed: string };

/** The seconds the copies have together: each may have to wait for the steps of those before it. */
function limitSeconds(players: readonly Player[], leftMs: number): number {
  const steps = players.reduce((sum, player) => sum + scenarioSeconds(player.steps), 0);
  const asked = Math.min(MAX_RUN_SECONDS, START_SECONDS + Math.ceil(steps));
  return Math.max(1, Math.min(asked, Math.floor(leftMs / SECOND_MS) - CLOSE_SECONDS));
}

/** The launcher's job: headless, in the run's folder as its project, with the scripts the copies run. */
function playersCall(project: string, scripts: string, run: { folder: string; res: string; limit: number }): GodotCall {
  const launcher = path.join(scripts, PLAYERS_SCRIPT);
  const scenario = path.join(scripts, SCENARIO_SCRIPT);
  const player = path.join(scripts, GodotScript.Play);
  return {
    job: GodotJob.Players,
    args: [
      "--headless",
      "--path",
      run.folder,
      "-s",
      launcher,
      "--",
      `project=${project}`,
      `run=${run.res}`,
      `scenario=${scenario}`,
      `player=${player}`,
    ],
    cwd: project,
    reads: [scripts],
    writes: [project],
    stagedInputs: [launcher, scenario, player],
    timeoutMs: (run.limit + CLOSE_SECONDS) * SECOND_MS,
    gpu: false,
  };
}

/** Writes what the launcher and each copy read: the launcher's project and list, and a folder of plans for each copy. */
async function writePlans(folder: string, { scenario, size }: { scenario: Scenario; size: string }, limit: number) {
  const copies = [];
  for (const [index, player] of scenario.players.entries()) {
    const own = await ensureDirBelow(folder, [String(index)]);
    const parts = startsOf(player.steps);
    for (const [part, steps] of parts.entries()) {
      const plan = {
        scene: player.scene,
        size: size.split("x").map(Number),
        // Each copy has luck of its own: two that draw the same player number would not be two players.
        dice: scenario.dice + index,
        saves: playSaves(),
        last: part === parts.length - 1,
        limit: limit + CLOSE_SECONDS,
        steps,
        checks: player.checks,
      };
      await createFileInDir(own, `plan-${part}.json`, JSON.stringify(plan));
    }
    const away = player.steps.flatMap((step) => (step.do === StepKind.Restart ? [step.away] : []));
    const waits = player.steps.some((step) => step.do === StepKind.Ready);
    copies.push({ args: player.args, away: [0, ...away], waits });
  }
  await createFileInDir(folder, "project.godot", LAUNCHER_PROJECT);
  await createFileInDir(folder, "players.json", JSON.stringify({ limit, ports: SRT_PROXY_PORT_RANGE, copies }));
}

/** A text as JSON, or null when it was cut off. */
function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The launcher's last words, or null when it never came to its end. */
async function readEnded(project: string, folder: string): Promise<Ended | null> {
  const bytes = await readStaged(project, folder, path.join(folder, "ended.json")).catch(() => null);
  const said = bytes && jsonOf(bytes.toString("utf8"));
  if (!isJsonObject(said) || typeof said.port !== "number") return null;
  const numbers = (value: unknown) => (Array.isArray(value) ? value : []);
  return { port: said.port, stopped: numbers(said.stopped), never: numbers(said.never) };
}

/** One copy's starts, as it said them and as Godot logged them. */
async function copyStarts(project: string, folder: string, player: Player, stopped: boolean) {
  const starts: Start[] = [];
  for (const part of startsOf(player.steps).keys()) {
    const said = await readSaid(project, folder, part);
    const log = await readStaged(project, folder, path.join(folder, `log-${part}.txt`)).catch(() => null);
    if (part > 0 && !said.length && !log) break;
    const output = (log?.toString("utf8") ?? "").replaceAll("\r\n", "\n").replace(COLOUR, "");
    starts.push({ said, output, timedOut: false });
  }
  const last = starts.at(-1);
  // One that said nothing never got as far as its scene, which is told apart from one that hangs.
  if (last) last.timedOut = stopped && last.said.length > 0;
  return starts;
}

/** What each copy did, its lines under its player's name, put together with the worst copy first. */
function together(scenario: Scenario, size: string, copies: ReadonlyArray<{ name: string; one: Played }>): Played {
  const worst = [...copies].sort((a, b) => WORST.indexOf(a.one.end) - WORST.indexOf(b.one.end));
  const lines = (from: typeof copies, key: "steps" | "checks" | "failures" | "errors" | "notes") =>
    from.flatMap(({ name, one }) => one[key].map((line) => `${name}: ${line}`));
  return {
    scenario,
    size,
    end: worst[0]?.one.end ?? ScenarioEnd.NotStarted,
    steps: lines(copies, "steps"),
    checks: lines(copies, "checks"),
    failures: lines(worst, "failures"),
    errors: lines(worst, "errors"),
    notes: lines(copies, "notes"),
  };
}

/** Plays one scenario with players at one size, every copy at once, and ends every copy whatever happens. */
export async function playTogether(
  deps: ScenarioDeps & { windows: boolean },
  install: GodotInstall,
  project: string,
  asked: { scenario: Scenario; size: string },
  job: GodotJobScope,
): Promise<PlayedTogether> {
  if (!deps.windows) return { notPlayed: MESSAGE.WindowsOnly };
  const { scenario, size } = asked;
  const run = await runFolder(project);
  try {
    const limit = limitSeconds(scenario.players, deps.left());
    await writePlans(run.folder, asked, limit);
    await deps.run(install.binary, playersCall(project, deps.scripts, { ...run, limit }), job);
    job.signal.throwIfAborted();
    const ended = await readEnded(project, run.folder);
    if (ended?.port === 0) return { notPlayed: MESSAGE.NoPort(...SRT_PROXY_PORT_RANGE) };
    const copies = [];
    for (const [index, player] of scenario.players.entries()) {
      const folder = path.join(run.folder, String(index));
      const starts = await copyStarts(project, folder, player, !ended || ended.stopped.includes(index));
      const alone: Scenario = { ...scenario, steps: player.steps, checks: player.checks, players: [] };
      const one = playedOf(alone, size, starts);
      const before = scenario.players[index - 1]?.name;
      const never = before && ended?.never.includes(index);
      // It only follows from what the copy before it did, so it counts as a failure and no worse.
      const missed = never && { ...one, end: ScenarioEnd.Failed, failures: [MESSAGE.NeverStarted(before)] };
      copies.push({ name: player.name, one: missed || one });
    }
    return { played: together(scenario, size, copies) };
  } finally {
    await run.remove();
  }
}
