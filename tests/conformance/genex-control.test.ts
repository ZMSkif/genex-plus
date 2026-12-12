/**
 * Genex control (`main/control/genex-control.ts`): a request without this launch's key, or not in
 * the request's shape, changes nothing; one with it reads the chats and writes in one as the person.
 */
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { after, describe, it } from "node:test";
import { type GenexControlCore, respond, startGenexControl } from "../../src/main/control/genex-control.ts";
import { SessionActivityRole } from "../../src/shared/chat-activity.ts";
import { CustomEvent, DELEGATED_PREFIX } from "../../src/shared/custom-events.ts";
import { type EventData, type EventEnvelope, EventKind, kindListed, recordKindOf } from "../../src/shared/event-log.ts";
import {
  GENEX_CONTROL_FILE,
  type GenexControlAddress,
  GenexControlError,
  GenexControlOp,
} from "../../src/shared/genex-control.ts";
import { EngineId } from "../../src/shared/providers.ts";
import { workerKeyOf } from "../../src/shared/run-graph-events.ts";
import { poolWorkerId, WorkerIsolation } from "../../src/shared/workers.ts";
import { tmpDir } from "../helpers/tmp.ts";

const KEY = "k".repeat(64);
const CHAT = "thread-1";
const GAME = "night-race";
const RUN = "run_1";

let seq = 0;
function event(data: EventData): EventEnvelope {
  seq += 1;
  return {
    id: String(seq).padStart(6, "0"),
    thread_id: CHAT,
    turn_id: null,
    session_id: null,
    created_at: new Date(Date.UTC(2026, 11, 12, 10, 0, seq)).toISOString(),
    data,
  };
}
const custom = (eventType: string, payload: Record<string, unknown>) =>
  event({ type: EventKind.Custom, event_type: eventType, payload: { runId: RUN, project: GAME, ...payload } });
const mirrored = (payload: Record<string, unknown>) =>
  event({ type: EventKind.Custom, event_type: `${DELEGATED_PREFIX}${EngineId.ClaudeCode}`, payload });

/** Options of a store read the fake honours as the real store does. */
type ReadOptions = { omit?: readonly string[]; tail?: boolean; limit?: number };

/** The store's read of a log: kinds left out, then the newest `limit` when `tail`. */
function readLog(log: EventEnvelope[], options: ReadOptions = {}): EventEnvelope[] {
  const kept = options.omit ? log.filter((record) => !kindListed(recordKindOf(record.data), options.omit ?? [])) : log;
  if (!options.limit) return kept;
  return options.tail ? kept.slice(-options.limit) : kept.slice(0, options.limit);
}

/** Records of another session's chatter: engine telemetry a long chat is mostly made of. */
const chatter = (count: number) =>
  Array.from({ length: count }, () =>
    mirrored({ role: SessionActivityRole.Builder, data: { parts: [{ type: "text", text: "…" }] } }),
  );

function fakeCore(
  filler: EventEnvelope[] = [],
): GenexControlCore & { sent: Array<[string, string | undefined]>; stopped: string[]; opened: number } {
  const log = [
    event({ type: EventKind.Messages, messages: [{ role: "user", content: "Make the cars red." }] }),
    ...filler,
    mirrored({ role: SessionActivityRole.Planner, data: { parts: [{ type: "text", text: "On it: two workers." }] } }),
    custom(CustomEvent.RunStarted, { steps: ["Paint", "Drive"] }),
    custom(CustomEvent.WorkerStarted, {
      workerId: poolWorkerId("w1"),
      title: "Paint the cars",
      isolation: WorkerIsolation.Copy,
    }),
    mirrored({
      role: SessionActivityRole.Builder,
      workerKey: workerKeyOf({ runId: RUN, workerId: poolWorkerId("w1") }),
      data: { parts: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "godot --headless" } }] },
    }),
  ];
  const core = {
    sent: [] as Array<[string, string | undefined]>,
    stopped: [] as string[],
    opened: 0,
    store: {
      listThreads: async () => [
        {
          id: CHAT,
          title: "Night race",
          updated_at: "2026-12-12T10:00:00Z",
          metadata: { kind: "game", project: GAME },
        },
      ],
      listEvents: async (_threadId: string, options?: ReadOptions) => {
        const read = readLog(log, options);
        core.opened += read.length;
        return read;
      },
    },
    sendUserMessage: async (text: string, options: { thread?: string }) => {
      core.sent.push([text, options.thread]);
    },
    stopThread: async (threadId: string) => {
      core.stopped.push(threadId);
    },
  };
  return core;
}

const ask = async (core: GenexControlCore, line: string) => JSON.parse(await respond(core, KEY, line));

describe("Genex control", () => {
  it("refuses a request without this launch's key, or not in its shape, and sends nothing", async () => {
    const cases: Array<[string, string, GenexControlError]> = [
      [
        "no key",
        JSON.stringify({ op: GenexControlOp.Send, threadId: CHAT, text: "hi" }),
        GenexControlError.Unauthorized,
      ],
      [
        "a wrong key",
        JSON.stringify({ token: "x".repeat(64), op: GenexControlOp.Send, threadId: CHAT, text: "hi" }),
        GenexControlError.Unauthorized,
      ],
      [
        "a key of another length",
        JSON.stringify({ token: "k", op: GenexControlOp.Send, threadId: CHAT, text: "hi" }),
        GenexControlError.Unauthorized,
      ],
      ["not JSON", "send hi", GenexControlError.InvalidRequest],
      ["an unknown op", JSON.stringify({ token: KEY, op: "shell", threadId: CHAT }), GenexControlError.InvalidRequest],
      [
        "no text",
        JSON.stringify({ token: KEY, op: GenexControlOp.Send, threadId: CHAT }),
        GenexControlError.InvalidRequest,
      ],
      [
        "no chat",
        JSON.stringify({ token: KEY, op: GenexControlOp.Send, text: "hi" }),
        GenexControlError.InvalidRequest,
      ],
      [
        "a chat that is not there",
        JSON.stringify({ token: KEY, op: GenexControlOp.Send, threadId: "other", text: "hi" }),
        GenexControlError.NoChat,
      ],
      [
        "a stop of a chat that is not there",
        JSON.stringify({ token: KEY, op: GenexControlOp.Stop, threadId: "../other" }),
        GenexControlError.NoChat,
      ],
    ];
    for (const [name, line, code] of cases) {
      const core = fakeCore();
      const reply = await ask(core, line);
      assert.equal(reply.ok, false, name);
      assert.equal(reply.error.code, code, name);
      assert.deepEqual(core.sent, [], `${name}: nothing sent`);
      assert.deepEqual(core.stopped, [], `${name}: nothing stopped`);
    }
  });

  it("with the key, lists the chats, reads one, writes in it as the person, and stops it", async () => {
    const core = fakeCore();
    const status = await ask(core, JSON.stringify({ token: KEY, op: GenexControlOp.Status }));
    assert.deepEqual(
      status.result.chats.map((chat: { id: string; game: string }) => [chat.id, chat.game]),
      [[CHAT, GAME]],
    );
    const read = await ask(core, JSON.stringify({ token: KEY, op: GenexControlOp.Read, threadId: CHAT }));
    assert.deepEqual(
      read.result.lines.map((line: { who: string; text: string }) => [line.who, line.text]),
      [
        ["person", "Make the cars red."],
        ["lead", "On it: two workers."],
      ],
    );
    const sent = await ask(
      core,
      JSON.stringify({ token: KEY, op: GenexControlOp.Send, threadId: CHAT, text: "Faster" }),
    );
    assert.equal(sent.ok, true);
    assert.deepEqual(core.sent, [["Faster", CHAT]]);
    await ask(core, JSON.stringify({ token: KEY, op: GenexControlOp.Stop, threadId: CHAT }));
    assert.deepEqual(core.stopped, [CHAT]);
  });

  it("names a build's workers and the call each is making", async () => {
    const reply = await ask(fakeCore(), JSON.stringify({ token: KEY, op: GenexControlOp.Workers, threadId: CHAT }));
    assert.equal(reply.result.runId, RUN);
    assert.deepEqual(reply.result.steps, ["Paint", "Drive"]);
    const [worker] = reply.result.workers;
    assert.equal(worker.title, "Paint the cars");
    assert.deepEqual([worker.doing.tool, worker.doing.on, worker.doing.running], ["Bash", "godot --headless", true]);
  });

  it("reads a long chat without opening its whole log", async () => {
    const LONG = 60_000;
    const core = fakeCore(chatter(LONG));
    const read = await ask(core, JSON.stringify({ token: KEY, op: GenexControlOp.Read, threadId: CHAT }));
    assert.deepEqual(
      read.result.lines.map((line: { who: string; text: string }) => [line.who, line.text]),
      [
        ["person", "Make the cars red."],
        ["lead", "On it: two workers."],
      ],
    );
    const workers = await ask(core, JSON.stringify({ token: KEY, op: GenexControlOp.Workers, threadId: CHAT }));
    assert.equal(workers.result.workers[0].doing.tool, "Bash");
    assert.ok(core.opened < LONG, `opened ${core.opened} records of ${LONG}`);
  });

  const dirs: string[] = [];
  after(async () => {
    for (const dir of dirs) await fsp.rm(dir, { recursive: true, force: true });
  });

  it("listens where its address file says, answers there, and takes the file away when stopped", async () => {
    const dir = await tmpDir("genex-control-");
    dirs.push(dir);
    const core = fakeCore();
    const control = await startGenexControl(core, dir);
    const file = path.join(dir, GENEX_CONTROL_FILE);
    const address = JSON.parse(await fsp.readFile(file, "utf8")) as GenexControlAddress;
    assert.match(address.token, /^[0-9a-f]{64}$/);
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(address.pipe);
      let text = "";
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
        text += chunk;
      });
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
      socket.write(
        `${JSON.stringify({ token: address.token, op: GenexControlOp.Send, threadId: CHAT, text: "Hi" })}\n`,
      );
    });
    assert.equal(JSON.parse(reply).ok, true);
    assert.deepEqual(core.sent, [["Hi", CHAT]]);
    await control.stop();
    await assert.rejects(fsp.access(file), "the address file is gone");
  });
});
