/**
 * What a build's workers are doing (`renderer/worker-activity.ts`): each working worker's latest
 * calls from its session's mirrored records, keyed as its start record is.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RECENT_CALLS, TAIL_RECORDS, workerActivity } from "../../src/renderer/worker-activity.ts";
import { toolWords } from "../../src/renderer/words.ts";
import { DELEGATED_PREFIX } from "../../src/shared/custom-events.ts";
import { type EventEnvelope, EventKind } from "../../src/shared/event-log.ts";
import { EngineId } from "../../src/shared/providers.ts";
import { workerKeyOf } from "../../src/shared/run-graph-events.ts";
import { poolWorkerId } from "../../src/shared/workers.ts";

const RUN = "run_a";
const W1 = workerKeyOf({ runId: RUN, workerId: poolWorkerId("w1") }) ?? "";
const W2 = workerKeyOf({ runId: RUN, workerId: poolWorkerId("w2") }) ?? "";
// The same worker id in another run is another worker.
const OTHER_RUN_W1 = workerKeyOf({ runId: "run_b", workerId: poolWorkerId("w1") }) ?? "";

let seq = 0;
function mirrored(workerKey: string | null, parts: unknown[]): EventEnvelope {
  seq += 1;
  return {
    id: String(seq).padStart(6, "0"),
    thread_id: "t",
    turn_id: null,
    session_id: null,
    created_at: new Date(Date.UTC(2026, 11, 12, 10, 0, seq)).toISOString(),
    data: {
      type: EventKind.Custom,
      event_type: `${DELEGATED_PREFIX}${EngineId.ClaudeCode}`,
      payload: {
        kind: "assistant",
        role: "builder",
        delegationId: "d",
        ...(workerKey ? { workerKey } : {}),
        data: { parts },
      },
    },
  };
}
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
const result = (id: string) => ({ type: "tool_result", tool_use_id: id });

describe("what a build's workers are doing", () => {
  it("lists each worker's latest calls, newest first, the running one first with what it is on", () => {
    const log = [
      mirrored(W1, [use("a", "Read", { file_path: "scripts/bot.gd" })]),
      mirrored(W1, [result("a")]),
      mirrored(W2, [use("b", "WebSearch", { query: "lane" })]),
      mirrored(OTHER_RUN_W1, [use("x", "Write", { file_path: "elsewhere.gd" })]),
      mirrored(null, [use("y", "Edit", { file_path: "lead.gd" })]),
      mirrored(W1, [use("c", "Bash", { command: "godot --headless --script bots.gd" })]),
    ];
    const found = workerActivity(log, new Set([W1, W2]));
    const w1 = found.get(W1)?.calls ?? [];
    assert.deepEqual(
      w1.map((call) => [call.id, call.chip, call.running]),
      [
        ["c", "godot --headless --script bots.gd", true],
        ["a", "scripts/bot.gd", false],
      ],
    );
    assert.equal(w1[1]?.did, toolWords("Read").label);
    assert.equal(found.get(W2)?.calls[0]?.chip, "lane");
    assert.equal(found.has(OTHER_RUN_W1), false, "a worker of another run is not one of these");
  });

  it("keeps a worker's latest calls only, and reads only the log's tail", () => {
    const many = Array.from({ length: RECENT_CALLS + 3 }, (_, i) =>
      mirrored(W1, [use(`c${i}`, "Read", { file_path: `f${i}` })]),
    );
    assert.equal(workerActivity(many, new Set([W1])).get(W1)?.calls.length, RECENT_CALLS);
    const buried = [
      mirrored(W2, [use("old", "Read", { file_path: "old" })]),
      ...Array.from({ length: TAIL_RECORDS }, () => mirrored(null, [])),
    ];
    assert.equal(workerActivity(buried, new Set([W2])).has(W2), false);
  });
});
