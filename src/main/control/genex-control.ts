/**
 * Genex control (`shared/genex-control.ts`): a channel the person's own tools reach on this
 * computer only, on while Settings → Harness has it on. It listens where the developer control
 * does (`dev/control-endpoint.ts`): a named pipe with a fresh random name on Windows, which a web
 * page cannot reach, and an owner-only socket elsewhere. Its address and a key fresh each launch
 * go in the data folder's address file; a request without the key changes nothing.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { z } from "zod";
import { CustomEvent, delegatedPayload, ENGINE_TELEMETRY } from "../../shared/custom-events.ts";
import { type EventEnvelope, EventKind } from "../../shared/event-log.ts";
import {
  GENEX_CONTROL_FILE,
  GENEX_CONTROL_MAX_LINES,
  GENEX_CONTROL_MAX_REQUEST_BYTES,
  GENEX_CONTROL_MAX_TEXT,
  GENEX_CONTROL_VERSION,
  type GenexControlAddress,
  GenexControlError,
  type GenexControlLine,
  GenexControlOp,
  type GenexControlWorker,
} from "../../shared/genex-control.ts";
import { SessionActivityRole } from "../../shared/chat-activity.ts";
import { workerKeyOf } from "../../shared/run-graph-events.ts";
import { summarizeRun } from "../../shared/run-summary.ts";
import { atomicWriteJson } from "../../substrate/fsx.ts";
import { gameOfThread } from "../core/build-ends.ts";
import {
  type ControlEndpoint,
  controlEndpoint,
  listenControl,
  removeControlEndpoint,
} from "../dev/control-endpoint.ts";

/** Random bytes in a launch's key. */
const TOKEN_BYTES = 32;
/**
 * How many of a chat's newest records are read for the lead's words and what each worker is doing:
 * a long chat holds hundreds of thousands, most of them engine telemetry, and reading them all
 * holds a request for minutes.
 */
const TAIL_RECORDS = 5_000;
/** The chat lines `read` returns when the request names no count. */
const DEFAULT_LINES = 30;
/** The arguments a call's subject is read from, in order. */
const SUBJECT_KEYS = ["file_path", "path", "command", "query", "pattern", "url", "description"] as const;
/** The longest subject a worker's call is named by. */
const SUBJECT_CHARS = 200;

/** What the channel needs of the core. */
export interface GenexControlCore {
  store: {
    listThreads(): Promise<
      Array<{ id: string; title?: string; updated_at: string; metadata?: Record<string, unknown> }>
    >;
    listEvents(
      threadId: string,
      options?: { omit?: readonly string[]; tail?: boolean; limit?: number },
    ): Promise<EventEnvelope[]>;
  };
  sendUserMessage(text: string, options: { thread?: string }): Promise<void>;
  stopThread(threadId: string): Promise<unknown>;
}

const request = z.object({
  token: z.string(),
  op: z.enum([
    GenexControlOp.Status,
    GenexControlOp.Read,
    GenexControlOp.Send,
    GenexControlOp.Stop,
    GenexControlOp.Workers,
  ]),
  threadId: z.string().min(1).max(200).optional(),
  text: z.string().min(1).max(GENEX_CONTROL_MAX_TEXT).optional(),
  lines: z.number().int().min(1).max(GENEX_CONTROL_MAX_LINES).optional(),
});
type ControlRequest = z.infer<typeof request>;

/** A refusal of the channel's: its code and words. */
class Refused extends Error {
  readonly code: GenexControlError;
  constructor(code: GenexControlError, message: string) {
    super(message);
    this.code = code;
  }
}

/** Whether `given` is the launch's key, compared in constant time. */
function keyMatches(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The chats, newest first: each one's id, title and game. */
async function status(core: GenexControlCore) {
  const threads = await core.store.listThreads();
  const chats = threads
    .map((record) => ({
      id: record.id,
      title: record.title ?? "",
      game: gameOfThread(record.metadata),
      updatedAt: record.updated_at,
    }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { chats };
}

/** A chat's id the request names, refused when no chat has it. */
async function chatOf(core: GenexControlCore, ask: ControlRequest): Promise<string> {
  const threadId = ask.threadId;
  if (!threadId) throw new Refused(GenexControlError.InvalidRequest, "threadId is required");
  const known = (await core.store.listThreads()).some((record) => record.id === threadId);
  if (!known) throw new Refused(GenexControlError.NoChat, `no chat ${threadId}`);
  return threadId;
}

/** The text of a message's content, whatever shape it took. */
const textOf = (content: unknown): string => (typeof content === "string" ? content.trim() : "");

/** A record's chat lines: the person's messages, and the lead's own words (its planner session's). */
function linesOf(event: EventEnvelope): GenexControlLine[] {
  if (event.data.type === EventKind.Messages)
    return event.data.messages.flatMap((message) => {
      const text = textOf(message.content);
      return message.role === "user" && text ? [{ at: event.created_at, who: "person" as const, text }] : [];
    });
  const mirrored = delegatedPayload(event.data);
  if (!mirrored || mirrored.payload.role !== SessionActivityRole.Planner) return [];
  return (mirrored.payload.data?.parts ?? []).flatMap((part) =>
    part.type === "text" && part.text?.trim()
      ? [{ at: event.created_at, who: "lead" as const, text: part.text.trim() }]
      : [],
  );
}

/** A chat's log without engine telemetry: what was said and what its builds recorded. */
const storyOf = (core: GenexControlCore, threadId: string) =>
  core.store.listEvents(threadId, { omit: ENGINE_TELEMETRY });

/** A chat's newest records, telemetry included. */
const recentOf = (core: GenexControlCore, threadId: string) =>
  core.store.listEvents(threadId, { tail: true, limit: TAIL_RECORDS });

/** A chat's latest lines, oldest first. */
async function read(core: GenexControlCore, ask: ControlRequest) {
  const threadId = await chatOf(core, ask);
  const [story, recent] = await Promise.all([storyOf(core, threadId), recentOf(core, threadId)]);
  const said = story.flatMap(linesOf);
  const lead = recent.filter((record) => delegatedPayload(record.data)).flatMap(linesOf);
  const lines = [...said, ...lead].sort((a, b) => a.at.localeCompare(b.at));
  return { lines: lines.slice(-(ask.lines ?? DEFAULT_LINES)) };
}

/** What a call is on: the first argument it names a file, a command or a query by. */
function subjectOf(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const record = input as Record<string, unknown>;
  for (const key of SUBJECT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, SUBJECT_CHARS);
  }
  return null;
}

type Doing = GenexControlWorker["doing"];
type MirroredParts = NonNullable<NonNullable<ReturnType<typeof delegatedPayload>>["payload"]["data"]>["parts"];

/** One record's latest call for its worker, read newest part first; its results mark calls ended. */
function readCalls(parts: MirroredParts, at: string, ended: Set<string>): Doing {
  let latest: Doing = null;
  for (const part of [...(parts ?? [])].reverse()) {
    if (part.type === "tool_result" && part.tool_use_id) ended.add(part.tool_use_id);
    if (part.type !== "tool_use" || !part.name || latest) continue;
    latest = { tool: part.name, on: subjectOf(part.input), running: !(part.id && ended.has(part.id)), at };
  }
  return latest;
}

/** Each worker's latest call in `events` (a chat's newest records), by worker key. */
function latestCalls(events: EventEnvelope[]): Map<string, Doing> {
  const found = new Map<string, Doing>();
  const ended = new Set<string>();
  for (let at = events.length - 1; at >= 0; at--) {
    const event = events[at];
    const mirrored = event ? delegatedPayload(event.data) : null;
    const key = mirrored?.payload.workerKey;
    if (!(event && key)) continue;
    const latest = readCalls(mirrored.payload.data?.parts, event.created_at, ended);
    if (latest && !found.has(key)) found.set(key, latest);
  }
  return found;
}

/** The newest build a chat started, by its start record. */
function newestRun(events: EventEnvelope[]): string | null {
  for (let at = events.length - 1; at >= 0; at--) {
    const data = events[at]?.data;
    if (data?.type !== EventKind.Custom || data.event_type !== CustomEvent.RunStarted) continue;
    const runId = (data.payload as { runId?: unknown }).runId;
    if (typeof runId === "string" && runId) return runId;
  }
  return null;
}

/** A chat's newest build: its plan, and each worker with what it is doing. */
async function workers(core: GenexControlCore, ask: ControlRequest) {
  const threadId = await chatOf(core, ask);
  const thread = (await core.store.listThreads()).find((record) => record.id === threadId);
  const events = await storyOf(core, threadId);
  const runId = newestRun(events);
  const game = gameOfThread(thread?.metadata);
  if (!(runId && game)) return { runId: null, workers: [] };
  const summary = summarizeRun(events, game, runId);
  const calls = latestCalls(await recentOf(core, threadId));
  const list: GenexControlWorker[] = summary.tasks.flatMap((task) =>
    task.workers.map((id) => ({
      id,
      title: task.title,
      state: task.state,
      doing: calls.get(workerKeyOf({ runId, workerId: id }) ?? "") ?? null,
    })),
  );
  return { runId, steps: summary.steps ?? [], workers: list };
}

/** Answer one request: what it asked for, or why not. */
async function answer(core: GenexControlCore, token: string, line: string): Promise<unknown> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Refused(GenexControlError.InvalidRequest, "not JSON");
  }
  const parsed = request.safeParse(raw);
  if (!parsed.success) {
    const given = (raw as { token?: unknown } | null)?.token;
    if (typeof given !== "string" || !keyMatches(given, token))
      throw new Refused(GenexControlError.Unauthorized, "wrong key");
    throw new Refused(GenexControlError.InvalidRequest, parsed.error.message);
  }
  const ask = parsed.data;
  if (!keyMatches(ask.token, token)) throw new Refused(GenexControlError.Unauthorized, "wrong key");
  switch (ask.op) {
    case GenexControlOp.Status:
      return status(core);
    case GenexControlOp.Read:
      return read(core, ask);
    case GenexControlOp.Send: {
      const threadId = await chatOf(core, ask);
      if (!ask.text) throw new Refused(GenexControlError.InvalidRequest, "text is required");
      await core.sendUserMessage(ask.text, { thread: threadId });
      return { sent: true };
    }
    case GenexControlOp.Stop:
      await core.stopThread(await chatOf(core, ask));
      return { stopped: true };
    case GenexControlOp.Workers:
      return workers(core, ask);
  }
}

/** The response line to one request line. */
export async function respond(core: GenexControlCore, token: string, line: string): Promise<string> {
  try {
    const result = await answer(core, token, line);
    return JSON.stringify({ version: GENEX_CONTROL_VERSION, ok: true, result });
  } catch (err) {
    const code = err instanceof Refused ? err.code : GenexControlError.Failed;
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ version: GENEX_CONTROL_VERSION, ok: false, error: { code, message } });
  }
}

/** Serve one client: one request line, one response line, then close. */
function serveClient(core: GenexControlCore, token: string, client: net.Socket): void {
  let buffer = "";
  client.setEncoding("utf8");
  client.on("error", () => client.destroy());
  client.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > GENEX_CONTROL_MAX_REQUEST_BYTES) {
      client.end(
        `${JSON.stringify({ version: GENEX_CONTROL_VERSION, ok: false, error: { code: GenexControlError.InvalidRequest, message: "too long" } })}\n`,
      );
      return;
    }
    const end = buffer.indexOf("\n");
    if (end < 0) return;
    const line = buffer.slice(0, end);
    buffer = "";
    void respond(core, token, line).then((reply) => client.end(`${reply}\n`));
  });
}

/** A running channel: stop it to close its listener and take its address file away. */
export interface GenexControl {
  stop(): Promise<void>;
}

/** Start the channel: listen, then write the address file the client reads. */
export async function startGenexControl(core: GenexControlCore, dataDir: string): Promise<GenexControl> {
  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const endpoint: ControlEndpoint = await controlEndpoint();
  const server = net.createServer((client) => serveClient(core, token, client));
  await listenControl(server, endpoint);
  const file = path.join(dataDir, GENEX_CONTROL_FILE);
  const address: GenexControlAddress = {
    version: GENEX_CONTROL_VERSION,
    pipe: endpoint.socket,
    token,
    pid: process.pid,
  };
  await atomicWriteJson(file, address);
  return {
    async stop() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsp.rm(file, { force: true });
      await removeControlEndpoint(endpoint);
    },
  };
}
