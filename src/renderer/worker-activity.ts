/**
 * What a build's workers are doing, from the tail of their chat's log: each working worker's
 * latest calls, newest first, read from its session's mirrored records (`workerKey`, the key of
 * its own start record). The log of a long Loop holds hundreds of thousands of records, so only
 * its last `TAIL_RECORDS` are read: a worker at work has called something lately.
 */
import { delegatedPayload } from "../shared/custom-events.ts";
import type { EventEnvelope } from "../shared/event-log.ts";
import { inputChip } from "./chat-entries.ts";
import { toolActivityWords, toolWords } from "./words.ts";

/** How many of the log's newest records are read for the workers' calls. */
export const TAIL_RECORDS = 20_000;
/** How many of a worker's latest calls its card lists. */
export const RECENT_CALLS = 12;

/** One call of a worker's: what it did, on what, when, and whether it still runs. */
export interface WorkerCall {
  id: string;
  at: string;
  /** its words while it runs ("Running a command") */
  doing: string;
  /** its words once done ("ran a command") */
  did: string;
  /** what it was called on: a file, a command, a query */
  chip: string | null;
  running: boolean;
}

/** A worker's latest calls, newest first; the first is what it is doing when it still runs. */
export interface WorkerActivity {
  calls: WorkerCall[];
}

/** A call's words and its chip, as the chat words the same call. */
function callOf(part: { name?: string; id?: string; input?: unknown }, at: string, finished: Set<string>): WorkerCall {
  const name = part.name ?? "";
  const words = toolWords(name);
  const id = part.id ?? `${at}:${name}`;
  return {
    id,
    at,
    doing: words.active ?? toolActivityWords(words.icon),
    did: words.label,
    chip: inputChip(name, part.input).chip ?? null,
    running: !finished.has(id),
  };
}

/** One mirrored record's calls onto its worker's list, newest first; its results mark calls ended. */
function readRecord(
  activity: WorkerActivity,
  parts: NonNullable<NonNullable<ReturnType<typeof delegatedPayload>>["payload"]["data"]>["parts"],
  at: string,
  finished: Set<string>,
): void {
  for (const part of [...(parts ?? [])].reverse()) {
    if (part.type === "tool_result" && part.tool_use_id) finished.add(part.tool_use_id);
    if (part.type !== "tool_use" || !part.name || activity.calls.length >= RECENT_CALLS) continue;
    activity.calls.push(callOf(part, at, finished));
  }
}

/**
 * The latest calls of each worker named in `workerKeys` (every worker for null), read backwards
 * from the log's tail. A call whose result is in the log has ended; reading backwards meets the
 * result first.
 */
export function workerActivity(
  events: readonly EventEnvelope[],
  workerKeys: ReadonlySet<string> | null,
): Map<string, WorkerActivity> {
  const found = new Map<string, WorkerActivity>();
  const finished = new Set<string>();
  const stop = Math.max(0, events.length - TAIL_RECORDS);
  for (let at = events.length - 1; at >= stop; at--) {
    const event = events[at];
    const record = event ? delegatedPayload(event.data) : null;
    const key = record?.payload.workerKey;
    const wanted = key && (workerKeys === null || workerKeys.has(key));
    if (!(event && wanted)) continue;
    const activity = found.get(key) ?? { calls: [] };
    found.set(key, activity);
    readRecord(activity, record.payload.data?.parts, event.created_at, finished);
  }
  return found;
}
