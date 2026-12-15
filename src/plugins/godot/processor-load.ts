/** How busy this computer's processor is: the share of its cores' time spent working over a moment. */
import os from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { SECOND_MS } from "../../shared/duration.ts";

const SAMPLE_MS = SECOND_MS;

/** Every core's time so far: all of it, and what was idle. */
function coreTimes(cpus: readonly os.CpuInfo[]): { all: number; idle: number } {
  const all = cpus.reduce((sum, { times }) => sum + Object.values(times).reduce((a, b) => a + b, 0), 0);
  return { all, idle: cpus.reduce((sum, { times }) => sum + times.idle, 0) };
}

/** The busy share over a second, 0 to 1; null where the system doesn't say. `read` and `wait` are a test's. */
export async function processorBusy(
  read: () => readonly os.CpuInfo[] = os.cpus,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<number | null> {
  const before = coreTimes(read());
  await wait(SAMPLE_MS);
  const after = coreTimes(read());
  const all = after.all - before.all;
  return all > 0 ? Math.min(1, Math.max(0, 1 - (after.idle - before.idle) / all)) : null;
}
