/**
 * The six worker tools as a lead's engine sees them: their schemas (flat string properties, so both
 * bridges carry them), with the kinds of worker the plugins on offer declare listed in
 * `worker_start`'s description at session start.
 */
import type { LiveToolSpec, WorkerType } from "../../types/host-api.d.ts";
import { MAX_WORKER_WAIT_S, MAX_WORKERS_AT_ONCE, WorkerTool } from "./contract.ts";

/** One string property of a tool's schema. */
const text = (description: string) => ({ type: "string", description });

/** `worker_start`'s description, naming the kinds of worker on offer and how many may run at once. */
function startDescription(types: readonly WorkerType[], allowed: number): string {
  const kinds = types.length
    ? ` Kinds of worker the plugins on offer declare (type): ${types.map((type) => `${type.id} (${type.description})`).join("; ")}.`
    : "";
  return `Start a worker for one task, in the background: a reader in place (isolation read), a writer in its own copy that you merge with ${WorkerTool.Mark} (copy), or the one writer in place (lock). It works in this chat's permission mode with every plugin tool and connector you have, and sees nothing but its task. Up to ${allowed} at once (the person's Settings); answers its id at once. Split a large task into pieces whose files no other worker changes, one worker each, so they run side by side and merge cleanly; one worker on a whole system works alone for hours.${kinds}`;
}

/** The six worker tools, with `worker_start` naming the kinds of worker on offer and how many may run at once. */
export function workerTools(types: readonly WorkerType[] = [], allowed: number = MAX_WORKERS_AT_ONCE): LiveToolSpec[] {
  return [
    {
      name: WorkerTool.Start,
      description: startDescription(types, allowed),
      parameters: {
        type: "object",
        properties: {
          title: text(
            "A few words naming what the player gets, in the language the person writes in: the person sees it in the chat, on the Building card and on the graph.",
          ),
          task: text("Everything the worker needs; it sees nothing else."),
          isolation: text("read | copy | lock. Required unless type gives one."),
          type: text("A kind of worker a plugin declares (listed above): its know-how and default isolation."),
          research: text('"yes" gives it web search.'),
          inputs: text("Comma-separated paths in the project a copy must start from."),
        },
        required: ["title", "task"],
      },
    },
    {
      name: WorkerTool.Status,
      description:
        "Where each worker stands (or the one named): running, waiting for the person, done, failed or stopped.",
      parameters: { type: "object", properties: { id: text("One worker's id; all when absent.") } },
    },
    {
      name: WorkerTool.Wait,
      description: `Wait until a worker ends or waits for the person, or the seconds pass (at most ${MAX_WORKER_WAIT_S}). Use instead of polling.`,
      parameters: {
        type: "object",
        properties: { id: text("Only wake for this worker."), seconds: text(`1–${MAX_WORKER_WAIT_S}`) },
      },
    },
    {
      name: WorkerTool.Steer,
      description: "Tell one running worker something: it reads it now, in the same session.",
      parameters: {
        type: "object",
        properties: { id: text("The worker's id."), text: text("What it should hear.") },
        required: ["id", "text"],
      },
    },
    {
      name: WorkerTool.Stop,
      description: "Stop one worker. A copy's work so far is kept for worker_mark.",
      parameters: {
        type: "object",
        properties: { id: text("The worker's id."), why: text("Why, in one line.") },
        required: ["id"],
      },
    },
    {
      name: WorkerTool.Mark,
      description:
        "Your word on a finished worker: used merges a copy's work into your folder (conflicts come back to you), rejected drops work that is not in the game. The person sees used as added and rejected as not added: never reject work whose pull request was opened or merged, mark it used with elsewhere yes.",
      parameters: {
        type: "object",
        properties: {
          id: text("The worker's id."),
          verdict: text("used | rejected"),
          in_folder: text(
            "Optional, with used: yes when you already brought its work into your folder yourself (a conflict you resolved, changes you copied over). Nothing is merged again.",
          ),
          elsewhere: text(
            "Optional, with used: yes when its work already went out on its own, such as a branch it pushed or a pull request it opened. Nothing is merged into your folder and its copy goes; the person sees it done.",
          ),
          note: text(
            "Why, in one line. The person reads it in the chat beside the worker: plain words, no ids or tool names.",
          ),
        },
        required: ["id", "verdict"],
      },
    },
  ];
}

/** The six worker tools, with no kinds of worker on offer. */
export const WORKER_TOOLS: LiveToolSpec[] = workerTools();
