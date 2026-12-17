/** What main hands the window of a long chat: the newest records whole, older ones without traces. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, it } from "node:test";
import { windowLog } from "../../src/main/core/window-log.ts";
import { buildHistory, projectBuildGraph, stageLogOf } from "../../src/renderer/build-progress.ts";
import { withLiveTail } from "../../src/renderer/use-chat-history.ts";
import { workerActivity } from "../../src/renderer/worker-activity.ts";
import { TRACED_RECORDS } from "../../src/shared/chat-history.ts";
import { CustomEvent, customEventData } from "../../src/shared/custom-events.ts";
import { type EventData, type EventEnvelope, EventKind } from "../../src/shared/event-log.ts";
import { messageQueueState } from "../../src/shared/message-queue.ts";
import { EventStore } from "../../src/substrate/event-store.ts";

const roots: string[] = [];
after(async () => {
  for (const root of roots) await fs.rm(root, { recursive: true, force: true });
});

/** A builder's mirrored call, the kind of record most of a long chat is. */
const trace = (n: number): EventData => ({
  type: EventKind.Custom,
  event_type: "delegated.claude-code",
  payload: {
    runId: "run_long",
    workerId: "w1",
    data: { type: "message", parts: [{ type: "text", text: `step ${n}` }] },
  },
});
const traces = (count: number): EventData[] => Array.from({ length: count }, (_, n) => trace(n));
const words = (content: string): EventData => ({ type: EventKind.Messages, messages: [{ role: "user", content }] });

/** A chat whose build started long ago, behind two stretches of its builder's traces. */
const LONG_CHAT: EventData[] = [
  words("Build a level"),
  customEventData(CustomEvent.CoordinatorMessageQueued, { messageId: "m1", action: { text: "Build a level" } }),
  ...traces(5),
  customEventData(CustomEvent.RunStarted, { runId: "run_long", project: "arena" }),
  ...traces(30),
  customEventData(CustomEvent.ConversationRewound, { toEventId: "none" }),
  ...traces(40),
];

async function chatOf(batch: EventData[]): Promise<{ store: EventStore; threadId: string; whole: EventEnvelope[] }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "window-log-"));
  roots.push(root);
  const store = new EventStore(root, "studio");
  const threadId = await store.createThread({ title: "arena" });
  await store.appendEvents(threadId, batch);
  return { store, threadId, whole: await store.listEvents(threadId) };
}

const isTrace = (event: EventEnvelope): boolean =>
  event.data.type === EventKind.Custom && event.data.event_type.startsWith("delegated.");

it("the newest records come whole and older ones without their traces, in log order", async () => {
  const { store, threadId, whole } = await chatOf(LONG_CHAT);
  const read = await windowLog(store, threadId, 20);
  const newest = whole.slice(-20);
  assert.deepEqual(read, [...whole.slice(0, -20).filter((event) => !isTrace(event)), ...newest]);
  assert.ok(read.length < whole.length);
  // The record the two reads meet at comes once, a trace or not.
  for (let traced = 1; traced <= whole.length + 1; traced += 7) {
    const ids = (await windowLog(store, threadId, traced)).map((event) => event.id);
    assert.deepEqual(ids, [...new Set(ids)].sort(), `${traced} newest`);
  }
});

it("a short chat comes whole, an empty one empty", async () => {
  const { store, threadId, whole } = await chatOf(LONG_CHAT);
  assert.deepEqual(await windowLog(store, threadId), whole);
  const empty = await store.createThread({ title: "new" });
  assert.deepEqual(await windowLog(store, empty), await store.listEvents(empty));
  assert.ok(TRACED_RECORDS >= 20_000, "a worker's latest calls are read from this many records");
});

it("the window draws the same builds, queue, activity and chat from it", async () => {
  const { store, threadId, whole } = await chatOf(LONG_CHAT);
  const read = await windowLog(store, threadId, 20);
  const drawn = (log: EventEnvelope[]) => {
    const stage = stageLogOf(null, log).events;
    return {
      history: buildHistory(stage, threadId),
      graph: projectBuildGraph(stage, threadId, [], null, "run_long"),
      queue: messageQueueState(stage),
      // A worker's latest calls are in the newest records either way.
      activity: workerActivity(log.slice(-20), null),
      chat: withLiveTail(whole.slice(-12, -6), log, threadId),
      rewind: log.findLast((event) => !isTrace(event))?.id,
    };
  };
  assert.equal(drawn(whole).history.length, 1, "the build is there to compare");
  assert.deepEqual(drawn(read), drawn(whole));
});
