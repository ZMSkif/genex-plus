/**
 * A chat's log as main hands it to the window (`studio:thread.events`). Nearly all of a long Loop's
 * log is its builders' traces (312 of 338 MB at 400,000 records), and the window draws only the
 * newest of them: copying them all froze it, and it held every one for as long as the game was open.
 */
import { TRACED_RECORDS } from "../../shared/chat-history.ts";
import { ENGINE_TELEMETRY } from "../../shared/custom-events.ts";
import type { EventEnvelope } from "../../shared/event-log.ts";
import type { EventStore } from "../../substrate/event-store.ts";

/**
 * The chat's whole story, oldest first: its newest `traced` records as they are, and every older
 * one that is not engine telemetry. The older ones are read up to where the newest begin, so a
 * record written between the two reads is neither missed nor there twice.
 */
export async function windowLog(
  store: Pick<EventStore, "listEvents">,
  threadId: string,
  traced: number = TRACED_RECORDS,
): Promise<EventEnvelope[]> {
  const newest = await store.listEvents(threadId, { tail: true, limit: traced });
  const first = newest[0];
  if (!first) return newest;
  const older = await store.listEvents(threadId, { omit: ENGINE_TELEMETRY, upToInclusive: first.id });
  return [...older.filter((event) => event.id !== first.id), ...newest];
}
