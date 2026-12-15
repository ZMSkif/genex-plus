/**
 * An agent's own account on its card, the lead's or a worker's: its model, context and compactions,
 * the latest things it said, and its latest calls, newest first, the one it is making now first, as
 * the chat words them (`worker-activity.ts`).
 */
import type { JSX } from "react";
import type { RunAgent } from "../../../shared/run-summary.ts";
import { agentLine } from "../../run-agent.ts";
import type { WorkerCall } from "../../worker-activity.ts";
import { WORKER_CALLS_WORDS } from "../../words.ts";
import { useWorkerActivity } from "../run-graph/worker-activity-context.ts";
import { Para, Section } from "./chrome.tsx";
import { capitalise, formatTime } from "./format.ts";

/** The agent's model, how full its context is and how often it was compacted; nothing while unknown. */
export function AgentLine({ agent }: { agent: RunAgent | undefined }): JSX.Element | null {
  const line = agent ? agentLine(agent) : null;
  return line ? (
    <div data-agent-line>
      <Para quiet>{line}</Para>
    </div>
  ) : null;
}

/** One call: when, what it did or is doing, and on what. */
function Call({ call }: { call: WorkerCall }): JSX.Element {
  return (
    <li className={`text-chat-sub [overflow-wrap:anywhere] ${call.running ? "text-ink" : "text-ink-3"}`}>
      <span className="text-ink-3">{formatTime(call.at)}</span>{" "}
      <span className={call.running ? "chat-status-shimmer" : undefined}>
        {call.running ? call.doing : capitalise(call.did)}
      </span>
      {call.chip ? <span className="text-ink-3">: {call.chip}</span> : null}
    </li>
  );
}

/**
 * What the agent `activityKey` names says and does now; nothing while the log's tail holds none of
 * it. `silent` leaves its words out where the card has them already (the lead's plan).
 */
export function AgentWork({
  activityKey,
  silent = false,
}: {
  activityKey: string | null;
  silent?: boolean;
}): JSX.Element | null {
  const activity = useWorkerActivity();
  const work = activityKey ? activity.get(activityKey) : undefined;
  if (!work) return null;
  return (
    <div className="flex flex-col gap-3" data-analytics-mask>
      {work.said.length && !silent ? (
        <Section label={WORKER_CALLS_WORDS.said}>
          {work.said.map((line, at) => (
            <p
              key={`${line.at}-${at}`}
              className="m-0 text-chat-sub text-ink-2 [overflow-wrap:anywhere]"
              data-agent-said
            >
              <span className="text-ink-3">{formatTime(line.at)}</span> {line.text}
            </p>
          ))}
        </Section>
      ) : null}
      {work.calls.length ? (
        <Section label={WORKER_CALLS_WORDS.latest}>
          <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={WORKER_CALLS_WORDS.latest}>
            {work.calls.map((call) => (
              <Call key={call.id} call={call} />
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}
