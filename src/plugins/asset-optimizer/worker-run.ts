/**
 * Runs the work on each model in a thread of its own, two at a time, with a limit on its memory and
 * its time. What a thread answers is a value or a refusal; a thread that died is a refusal too.
 */
import { Worker } from "node:worker_threads";
import { MINUTE_MS } from "../../shared/duration.ts";
import { ModelRefused, Refusal } from "./gltf-file.ts";
import { type Analysis, type AnalyzeRequest, type Optimized, type OptimizeRequest, Work } from "./work.ts";

/** How long one model may take, and how much memory its thread may use besides the files' own bytes. */
const MODEL_TIME_MS = 2 * MINUTE_MS;
const HEAP_MIB = 3072;
const AT_ONCE = 2;

const MESSAGE = {
  TooSlow: (seconds: number) => `it took more than ${Math.round(seconds)} seconds and was stopped`,
  TooMuchMemory: "it needed more memory than one model may use",
  Ended: "the work on it ended without an answer",
} as const;

/** The worker beside this module: its source in development and tests, its bundle in the built plugin. */
const WORKER = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.mjs", import.meta.url);

/** What a thread answers. */
type Answer<T> = { value: T } | { refused: { code: Refusal; why: string } };

/** The time work may take: until `by`, and no longer than `signal` lets it. */
export interface Allowance {
  by: number;
  signal?: AbortSignal;
  now?: () => number;
  /** How long one model may take; a test's shorter one. */
  perModel?: number;
}

/** Do one model's work in a thread of its own. */
export function runWork(request: AnalyzeRequest, allowance: Allowance): Promise<Analysis>;
export function runWork(request: OptimizeRequest, allowance: Allowance): Promise<Optimized>;
export async function runWork(request: AnalyzeRequest | OptimizeRequest, allowance: Allowance): Promise<unknown> {
  const { by, signal, now = Date.now, perModel = MODEL_TIME_MS } = allowance;
  signal?.throwIfAborted();
  const time = Math.min(perModel, by - now());
  const tooSlow = () => new ModelRefused(Refusal.TooSlow, MESSAGE.TooSlow(Math.max(0, time) / 1000));
  if (time <= 0) throw tooSlow();
  const worker = new Worker(WORKER, { workerData: request, resourceLimits: { maxOldGenerationSizeMb: HEAP_MIB } });
  let timer: NodeJS.Timeout | undefined;
  let stop = () => {};
  try {
    const answer = await new Promise<Answer<unknown>>((resolve, reject) => {
      timer = setTimeout(() => reject(tooSlow()), time);
      stop = () => reject(signal?.reason);
      signal?.addEventListener("abort", stop, { once: true });
      worker.once("message", resolve);
      worker.once("error", (error: NodeJS.ErrnoException) => reject(diedOf(error)));
      worker.once("exit", () => reject(new ModelRefused(Refusal.Broken, MESSAGE.Ended)));
    });
    if ("refused" in answer) throw new ModelRefused(answer.refused.code, answer.refused.why);
    return answer.value;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    await worker.terminate();
  }
}

const diedOf = (error: NodeJS.ErrnoException): ModelRefused =>
  error.code === "ERR_WORKER_OUT_OF_MEMORY"
    ? new ModelRefused(Refusal.TooLarge, MESSAGE.TooMuchMemory)
    : new ModelRefused(Refusal.Broken, error.message || MESSAGE.Ended);

/** Each item's work, a few at a time, the answers in the items' order. */
export async function inTurns<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const answers = new Map<number, R>();
  const left = items.entries();
  const lane = async () => {
    for (const [index, item] of left) answers.set(index, await work(item));
  };
  await Promise.all(Array.from({ length: AT_ONCE }, lane));
  return items.map((_, index) => answers.get(index) as R);
}

/** The request to look at a model. */
export const analyzeRequest = (project: string, file: string): AnalyzeRequest => ({
  work: Work.Analyze,
  project,
  file,
});
