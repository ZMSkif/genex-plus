/**
 * What a build's agents are doing, from the tail of their chat's log: the latest calls and words
 * of each worker and of the lead, newest first, read from their sessions' mirrored records
 * (`workerKey`, the key of a worker's own start record; the lead's name its run). The log of a long Loop holds hundreds of thousands of records, so only
 * its last `TAIL_RECORDS` are read: a worker at work has called something lately.
 */
import { SessionActivityRole } from "../shared/chat-activity.ts";
import { delegatedPayload, LEAD_PART } from "../shared/custom-events.ts";
import type { EventEnvelope } from "../shared/event-log.ts";
import type { LeadLine } from "../shared/run-summary.ts";
import { workerKeyOf } from "../shared/run-graph-events.ts";
import { inputChip } from "./chat-entries.ts";
import { toolActivityWords, toolWords } from "./words.ts";

/** How many of the log's newest records are read for the workers' calls. */
export const TAIL_RECORDS = 20_000;
/** How many of a worker's latest calls its card lists. */
export const RECENT_CALLS = 12;
/** How many of an agent's latest words its card shows, and the longest one, in characters. */
const RECENT_WORDS = 3;
const WORDS_MAX = 400;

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

/** An agent's latest calls and words, newest first; the first call is what it is doing when it still runs. */
export interface WorkerActivity {
  calls: WorkerCall[];
  said: LeadLine[];
}

/** The key of a run's lead among its agents' activity. */
export const leadActivityKey = (runId: string): string => workerKeyOf({ runId, workerId: LEAD_PART }) ?? "";

type DelegatedRecord = NonNullable<ReturnType<typeof delegatedPayload>>["payload"];

/** Whose record this is: a worker's key, the lead's of its run, or null for a chat's own reply or a reviewer's. */
function activityKey(payload: DelegatedRecord): string | null {
  if (payload.workerKey) return payload.workerKey;
  const own = payload.role === SessionActivityRole.Planner && !payload.facetId;
  return own && payload.runId ? leadActivityKey(payload.runId) : null;
}

/** A text on one line, cut to what a card shows. */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > WORDS_MAX ? `${flat.slice(0, WORDS_MAX).trimEnd()}…` : flat;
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
  parts: NonNullable<DelegatedRecord["data"]>["parts"],
  at: string,
  finished: Set<string>,
): void {
  for (const part of [...(parts ?? [])].reverse()) {
    if (part.type === "tool_result" && part.tool_use_id) finished.add(part.tool_use_id);
    const text = part.type === "text" && part.text ? oneLine(part.text) : "";
    if (text && activity.said.length < RECENT_WORDS) activity.said.push({ at, text });
    if (part.type !== "tool_use" || !part.name || activity.calls.length >= RECENT_CALLS) continue;
    activity.calls.push(callOf(part, at, finished));
  }
}

/**
 * The latest calls and words of each agent named in `workerKeys` (every agent for null), read backwards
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
    const key = record ? activityKey(record.payload) : null;
    const wanted = key && (workerKeys === null || workerKeys.has(key));
    if (!(event && record && wanted)) continue;
    const activity = found.get(key) ?? { calls: [], said: [] };
    found.set(key, activity);
    readRecord(activity, record.payload.data?.parts, event.created_at, finished);
  }
  return found;
}
