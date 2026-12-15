/**
 * A game's measurements, kept small in `.godot/genex-performance/history.json`: Godot's own cache
 * folder, where the plugin's other working files are, since the numbers are this computer's and no
 * commit should carry them. The last {@link MAX_RECORDS} stay, and the measurements an agent named
 * as baselines beside them. The file is in a folder agents can write, so it is read as anyone's:
 * never through a link, a bounded size, each record checked and a broken one left out.
 */
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ensureDirBelow, isJsonObject, readFileInDir, writeFileInDir } from "../../substrate/fsx.ts";
import { isInside } from "../../substrate/paths.ts";

/** Where the history is, from the project. */
export const HISTORY_FOLDER = [".godot", "genex-performance"] as const;
export const HISTORY_FILE = "history.json";
const HISTORY_VERSION = 1;
/** The most measurements kept besides the named baselines, and the most baselines. */
export const MAX_RECORDS = 40;
const MAX_BASELINES = 12;
const MAX_HISTORY_BYTES = 512 * 1024;
const MAX_TEXT_CHARS = 400;
const MS_PER_SECOND = 1000;
/** A commit's id as git writes it (SHA-1 or SHA-256), and a branch's ref. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REF = /^refs\/[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;

/** How far the windows of a run lay apart, in percent of their middle, for each compared number. */
export type Spreads = { medianMs: number; p95Ms: number; gpuMs: number; drawCalls: number };

/** One measurement as it is kept. */
export type PerfRecord = {
  at: string;
  baseline: string | null;
  commit: string | null;
  scene: string;
  size: string;
  renderer: string;
  gpu: string;
  godot: string;
  keys: string;
  seconds: number;
  warmup: number;
  reliable: boolean;
  medianMs: number;
  p95Ms: number;
  worstMs: number;
  gpuMs: number | null;
  drawCalls: number | null;
  videoMb: number | null;
  spreads: Spreads;
};

const TEXTS = ["at", "scene", "size", "renderer", "gpu", "godot", "keys"] as const;
const NUMBERS = ["seconds", "warmup", "medianMs", "p95Ms", "worstMs"] as const;
const MAYBE_NUMBERS = ["gpuMs", "drawCalls", "videoMb"] as const;
const SPREADS = ["medianMs", "p95Ms", "gpuMs", "drawCalls"] as const;
/** What two measurements must share to be compared, and how an answer names it. */
const SAME_TEST = {
  scene: "scene",
  size: "window size",
  renderer: "renderer",
  gpu: "graphics card",
  keys: "keys",
  seconds: "seconds",
  warmup: "warmup",
} as const;

const isText = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_TEXT_CHARS;
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isMaybe = (value: unknown, fits: (value: unknown) => boolean) => value === null || fits(value);

/** Whether a value read from the file is a whole record. */
function isRecord(value: unknown): value is PerfRecord {
  if (!isJsonObject(value) || !isJsonObject(value.spreads)) return false;
  const spreads = value.spreads;
  return (
    TEXTS.every((key) => isText(value[key])) &&
    NUMBERS.every((key) => isNumber(value[key])) &&
    MAYBE_NUMBERS.every((key) => isMaybe(value[key], isNumber)) &&
    SPREADS.every((key) => isNumber(spreads[key])) &&
    isMaybe(value.baseline, isText) &&
    isMaybe(value.commit, isText) &&
    typeof value.reliable === "boolean" &&
    !Number.isNaN(Date.parse(String(value.at)))
  );
}

/** The project's measurements, oldest first; none when it has no history or it can't be read. */
export async function readHistory(project: string): Promise<PerfRecord[]> {
  const root = await realpath(project).catch(() => project);
  const folder = path.join(root, ...HISTORY_FOLDER);
  const bytes = await readFileInDir(folder, HISTORY_FILE, MAX_HISTORY_BYTES).catch(() => null);
  if (!bytes) return [];
  try {
    const read: unknown = JSON.parse(bytes.toString("utf8"));
    const records = isJsonObject(read) && Array.isArray(read.records) ? read.records : [];
    return records.filter(isRecord);
  } catch {
    return [];
  }
}

/** The records kept: the newest of the plain ones, and the newest baselines, in their order. */
function capped(records: readonly PerfRecord[]): PerfRecord[] {
  const plain = records.filter((record) => record.baseline === null);
  const named = records.filter((record) => record.baseline !== null);
  const kept = new Set([...plain.slice(-MAX_RECORDS), ...named.slice(-MAX_BASELINES)]);
  return records.filter((record) => kept.has(record));
}

/** Adds a measurement; a baseline takes its name from the one that had it, which stays as a plain one. */
export async function keepRecord(project: string, record: PerfRecord): Promise<void> {
  const before = (await readHistory(project)).map((old) =>
    record.baseline !== null && old.baseline === record.baseline ? { ...old, baseline: null } : old,
  );
  const folder = await ensureDirBelow(project, HISTORY_FOLDER);
  const text = JSON.stringify({ version: HISTORY_VERSION, records: capped([...before, record]) }, null, 1);
  await writeFileInDir(folder, HISTORY_FILE, `${text}\n`);
}

/** How many measurements the plugin's page shows. */
const SHOWN = 3;

/** The newest measurement of each scene, the newest first, as the plugin's page shows them. */
export async function shownMeasurements(project: string) {
  const newest = new Map<string, PerfRecord>();
  for (const record of (await readHistory(project)).toReversed())
    if (!newest.has(record.scene)) newest.set(record.scene, record);
  return [...newest.values()].slice(0, SHOWN).map(({ scene, medianMs, at, reliable }) => ({
    scene: path.posix.basename(scene, path.posix.extname(scene)),
    fps: medianMs > 0 ? Math.round(MS_PER_SECOND / medianMs) : 0,
    medianMs,
    at,
    reliable,
  }));
}

/** What keeps two measurements from being the same test, by the words an answer uses; empty when they are. */
export function differences(a: PerfRecord, b: PerfRecord): string[] {
  return (Object.keys(SAME_TEST) as Array<keyof typeof SAME_TEST>)
    .filter((key) => a[key] !== b[key])
    .map((key) => SAME_TEST[key]);
}

/** The newest measurement of the same test as `record`, or null. */
export const previousOf = (records: readonly PerfRecord[], record: PerfRecord): PerfRecord | null =>
  records.findLast((old) => differences(old, record).length === 0) ?? null;

/** The measurement named `name`, or null. */
export const baselineOf = (records: readonly PerfRecord[], name: string): PerfRecord | null =>
  records.findLast((old) => old.baseline === name) ?? null;

const firstLine = async (file: string): Promise<string | null> =>
  (await readFile(file, "utf8").catch(() => null))?.split(/\r?\n/)[0]?.trim() ?? null;

/** The repository's folder for `at`: its `.git`, or the one a worktree's `.git` file names; null without one. */
async function gitFolder(at: string): Promise<string | null> {
  const named = path.join(at, ".git");
  const info = await stat(named).catch(() => null);
  if (info?.isDirectory()) return named;
  const pointer = info?.isFile() ? await firstLine(named) : null;
  return pointer?.startsWith("gitdir: ") ? path.resolve(at, pointer.slice("gitdir: ".length)) : null;
}

/** A branch's commit: its own file, else its line in `packed-refs`. */
async function refCommit(folders: readonly string[], ref: string): Promise<string | null> {
  for (const folder of folders) {
    const loose = await firstLine(path.join(folder, ...ref.split("/")));
    if (loose && COMMIT.test(loose)) return loose;
  }
  for (const folder of folders) {
    const packed = (await readFile(path.join(folder, "packed-refs"), "utf8").catch(() => "")).split(/\r?\n/);
    const commit = packed.find((line) => line.endsWith(` ${ref}`))?.split(" ")[0];
    if (commit && COMMIT.test(commit)) return commit;
  }
  return null;
}

/**
 * The commit the game is at, read from git's own files (a player's Mac has no git to ask): the
 * nearest repository from the project up to the game's folder. Null without one. It says nothing
 * of changes since that commit.
 */
export async function headCommit(project: string, game: string): Promise<string | null> {
  const root = await realpath(game).catch(() => game);
  let at = project;
  let git = await gitFolder(at);
  while (!git && at !== root && isInside(root, at)) {
    at = path.dirname(at);
    git = await gitFolder(at);
  }
  const head = git ? await firstLine(path.join(git, "HEAD")) : null;
  if (!git || !head) return null;
  if (COMMIT.test(head)) return head;
  const ref = head.startsWith("ref: ") ? head.slice("ref: ".length) : "";
  if (!REF.test(ref) || ref.includes("..")) return null;
  const common = await firstLine(path.join(git, "commondir"));
  return refCommit([git, ...(common ? [path.resolve(git, common)] : [])], ref);
}
