/**
 * What the lead reads of a worker cut off under its pool (Genex or its harness restarted, taking the
 * worker's session along), and of a stopped copy whose work so far is kept. A module of its own, so
 * the shipped pool needs no new name from a `prompts.ts` an agent may have kept.
 */
import { WorkerTool } from "./contract.ts";

/** Every answer about a worker that stopped short with work kept. */
export const INTERRUPTED_WORDS = {
  /** Why a worker an earlier pool left at work stopped: the restart, never its turn or run ending. */
  restarted: "Genex restarted while it worked, and its session ended with it",
  /** A stopped copy's work so far, committed and kept: the lead may still merge it. */
  keptSoFar: (id: string) =>
    `its work so far is kept: ${WorkerTool.Mark} ${id} used to merge it, or rejected to drop it`,
} as const;
