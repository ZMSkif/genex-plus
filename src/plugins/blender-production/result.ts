/**
 * A finished job's `result.json`, read as a stranger's: its names come from inside a model, so every
 * field is checked before anything uses it.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { PluginNativeResult } from "../../plugin-sdk/index.d.ts";
import { isPlainPath } from "./game-files.ts";
import { POLICY } from "./policy.ts";

const RESULT_FILE = "result.json";
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
/** The wrapper's numbered output slots. */
const SLOT = /^file-\d{2}$/;
/** How many of the last printed lines explain a failure that gave no reason of its own. */
const LOG_LINES_FOR_FAILURE = 5;

const MESSAGE = {
  Unreadable: "Blender's answer can't be read.",
  UnusableFile: "Blender's answer names a file that can't be brought into the game.",
} as const;

/** A file the tool made: the slot it is in and the path it is delivered under. */
export interface MadeFile {
  slot: string;
  name: string;
}

/** What a job answered. */
export interface JobResult {
  /** The script's exit code, and why it failed when it raised. */
  exit: number;
  error: string | null;
  /** The script's own result line. */
  said: Record<string, unknown> | null;
  log: string[];
  reports: Record<string, unknown>;
  files: MadeFile[];
  warnings: string[];
  /** Collections the tool was told to read and the scene lacks. */
  missing: string[];
  blender: string;
  seconds: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const texts = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);

function madeFiles(value: unknown, slots: readonly string[]): MadeFile[] {
  const files = Array.isArray(value) ? value.filter(isRecord) : [];
  return files.map(({ slot, name }) => {
    if (typeof slot !== "string" || !SLOT.test(slot) || !slots.includes(slot)) throw new Error(MESSAGE.UnusableFile);
    if (typeof name !== "string" || !isPlainPath(name)) throw new Error(MESSAGE.UnusableFile);
    return { slot, name };
  });
}

/** The tool's own words for a failure: what it raised, else the end of what it printed. */
function failure(exit: number, said: Record<string, unknown> | null, log: string[], isVerdict: boolean): string | null {
  if (said && typeof said.error === "string") return said.error;
  if (exit === 0 || isVerdict) return null;
  return log.slice(-LOG_LINES_FOR_FAILURE).join("\n") || MESSAGE.Unreadable;
}

async function readAnswer(job: PluginNativeResult): Promise<Record<string, unknown>> {
  const file = path.join(job.output, RESULT_FILE);
  const size = await stat(file).then(
    (found) => found.size,
    () => 0,
  );
  if (!size || size > MAX_RESULT_BYTES) throw new Error(MESSAGE.Unreadable);
  const answer: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(answer)) throw new Error(MESSAGE.Unreadable);
  return answer;
}

/** Read and check a completed job's answer. */
export async function parseResult(tool: string, job: PluginNativeResult): Promise<JobResult> {
  const answer = await readAnswer(job);
  const exit = typeof answer.exit === "number" ? answer.exit : 1;
  const said = isRecord(answer.result) ? answer.result : null;
  const log = texts(answer.log);
  const files = madeFiles(answer.files, job.files);
  // A checker that exits 1 with its report written has answered; one without a report has failed.
  const isVerdict = POLICY[tool]?.exitIsVerdict === true && files.length > 0;
  return {
    exit,
    error: failure(exit, said, log, isVerdict),
    said,
    log,
    reports: isRecord(answer.reports) ? answer.reports : {},
    files,
    warnings: texts(answer.warnings),
    missing: texts(answer.missing),
    blender: String(answer.blender ?? ""),
    seconds: Number(answer.seconds) || 0,
  };
}

/** Whether the tool's check passed, or null for a tool that judges nothing. One that looked at nothing has not passed. */
export function passed(tool: string, result: JobResult): boolean | null {
  if (result.missing.length) return false;
  const verdict = POLICY[tool]?.exitIsVerdict ? result.exit === 0 : result.said?.pass;
  return typeof verdict === "boolean" ? verdict : null;
}
