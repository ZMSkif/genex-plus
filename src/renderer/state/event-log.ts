/**
 * The renderer's copy of the event log: the all-threads feed main hands out after a cursor, and a
 * per-thread map built from it. A view that needs one thread's whole story (the Builds stage and
 * its workers) asks for a backfill, and that thread's slice then holds its log from the start, not
 * just what the bounded feed still carries: a chat's without the old traces of its builders, which
 * no view draws (`main/core/window-log.ts`), a worker's whole. Once no view watches it, the log is
 * kept within a budget (`RELEASED_RECORDS_MAX`) for the next viewer; of one past it, the stage's
 * own records are.
 *
 * Actions are pure `(state, input) => state`; `createEventLogStore` binds them to a `StudioApi`.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import { followsTail, mergeChatEvents } from "../../shared/chat-history.ts";
import type { EventEnvelope, EventFeed, StudioApi } from "../../shared/studio-api.ts";
import { stageLogOf } from "../build-progress.ts";
import { appendFeed, EventRefreshAction, eventRefreshAction, FEED_WINDOW } from "../event-feed.ts";
import { createRefresher } from "./refresher.ts";

/** Where a thread's whole-log read stands; a thread with no entry has not asked for one. */
export const BackfillState = {
  Loading: "loading",
  Done: "done",
} as const;
export type BackfillState = (typeof BackfillState)[keyof typeof BackfillState];

/** Recent unobserved thread slices retained alongside the active views. */
export const THREAD_SLICES_MAX = 64;
/**
 * The records of whole logs kept after their last viewer left (`released`): enough for the long
 * Loop of the game left a moment ago. Opening that game again read its whole log from disk again,
 * every one of its records (a Loop of hours writes a hundred thousand), and the window froze for
 * seconds on each switch between two games.
 */
export const RELEASED_RECORDS_MAX = 120_000;
/**
 * The newest records kept for the Builds stage of a thread whose whole log went past that budget
 * (`stageKept`): every build of a long game (400,000 records, 8,000 of them the stage's), and a
 * bound for a thread that writes little else.
 */
export const STAGE_KEPT_MAX = 20_000;

export interface EventLogState {
  pins: Record<string, number>;
  /** Every thread's recent events, oldest first, at most `FEED_WINDOW`. */
  feed: EventEnvelope[];
  /** One array per thread. A slice keeps its identity while its thread gets nothing new. */
  byThread: Record<string, EventEnvelope[]>;
  /** Where the next read continues: the cursor main returned, never an event id of ours. */
  cursor: string | undefined;
  /** No read before the bootstrap has set the cursor: without one main lists every whole log. */
  bootstrapped: boolean;
  /** A refresh was asked for before the bootstrap; it runs right after it. */
  deferred: boolean;
  /** Threads whose whole log was read: their slices are not trimmed to the window. */
  backfill: Record<string, BackfillState>;
  /** Threads no view watches whose whole log (or its read) is kept, the most recently released last. */
  released: string[];
  /**
   * The records the Builds stage reads (`stageLogOf`) of a thread whose whole log was let go, grown
   * as new ones arrive, until that log is read again. Its slice is the newest `FEED_WINDOW`
   * records, where a Loop of hours no longer has its start: the build left the stage, still running.
   */
  stageKept: Record<string, EventEnvelope[]>;
}

export const initialEventLog = (): EventLogState => ({
  pins: {},
  feed: [],
  byThread: {},
  cursor: undefined,
  bootstrapped: false,
  deferred: false,
  backfill: {},
  released: [],
  stageKept: {},
});

/** Merge events into the per-thread map; threads that got nothing keep their array. */
function sliced(state: EventLogState, events: readonly EventEnvelope[]): Record<string, EventEnvelope[]> {
  if (events.length === 0) return state.byThread;
  const incoming = new Map<string, EventEnvelope[]>();
  for (const event of events) {
    const list = incoming.get(event.thread_id) ?? [];
    list.push(event);
    incoming.set(event.thread_id, list);
  }
  let next = state.byThread;
  for (const [threadId, fresh] of incoming) {
    const current = next[threadId] ?? [];
    const merged = followsTail(current, fresh) ? [...current, ...fresh] : mergeChatEvents(current, fresh);
    if (merged.length === current.length && merged.every((event, index) => event.id === current[index]?.id)) continue;
    if (next === state.byThread) next = { ...next };
    next[threadId] = state.backfill[threadId] === BackfillState.Done ? merged : merged.slice(-FEED_WINDOW);
  }
  return next;
}

/** The stage's kept records with what `events` adds to them; untouched when that is nothing. */
function stageGrown(state: EventLogState, events: readonly EventEnvelope[]): Record<string, EventEnvelope[]> {
  let next = state.stageKept;
  for (const [threadId, kept] of Object.entries(state.stageKept)) {
    const fresh = events.filter((event) => event.thread_id === threadId);
    if (fresh.length === 0) continue;
    // The record before the batch comes along: a queued message's words can be in it.
    const before = state.byThread[threadId]?.at(-1);
    const read = stageLogOf(null, before ? mergeChatEvents([before], fresh) : fresh).events;
    const grown = mergeChatEvents(kept, read);
    if (grown.length > kept.length) next = { ...next, [threadId]: grown.slice(-STAGE_KEPT_MAX) };
  }
  return next;
}

/** A bootstrap replaces the log: its tail and the cursor to continue from. */
export function eventLogBootstrapped(
  state: EventLogState,
  boot: { events: EventEnvelope[]; eventsCursor?: string | null },
): EventLogState {
  const base: EventLogState = { ...initialEventLog(), deferred: state.deferred, pins: state.pins };
  return {
    ...base,
    feed: boot.events.slice(-FEED_WINDOW),
    byThread: pruneSlices({ ...base, byThread: sliced(base, boot.events) }).byThread,
    cursor: boot.eventsCursor ?? boot.events.at(-1)?.id,
    bootstrapped: true,
  };
}

/** One read of the feed: merged without duplicates, the cursor moved to where main says. */
export function eventsArrived(state: EventLogState, read: EventFeed): EventLogState {
  const cursor = read.cursor ? read.cursor : state.cursor;
  const feed = appendFeed(state.feed, read.events);
  const byThread = sliced(state, read.events);
  const unchanged = cursor === state.cursor && feed === state.feed && byThread === state.byThread;
  if (unchanged) return state;
  return pruneSlices({ ...state, cursor, feed, byThread, stageKept: stageGrown(state, read.events) });
}

export function backfillStarted(state: EventLogState, threadId: string): EventLogState {
  return { ...state, backfill: { ...state.backfill, [threadId]: BackfillState.Loading } };
}

/** A thread's whole log, read once: merged into its slice, which is then kept whole. */
export function threadBackfilled(
  state: EventLogState,
  threadId: string,
  events: readonly EventEnvelope[],
): EventLogState {
  const current = state.byThread[threadId] ?? [];
  const { [threadId]: _kept, ...stageKept } = state.stageKept;
  const next: EventLogState = {
    ...state,
    stageKept,
    byThread: {
      ...state.byThread,
      [threadId]: mergeChatEvents(
        events.filter((event) => event.thread_id === threadId),
        current,
      ),
    },
    backfill: { ...state.backfill, [threadId]: BackfillState.Done },
  };
  // A read that lands after its viewer left is held like any released log, within the budget.
  return state.pins[threadId] ? next : keptReleased(next);
}

/** A backfill that failed is asked for again by the next view that wants it. */
export function backfillFailed(state: EventLogState, threadId: string): EventLogState {
  const { [threadId]: _dropped, ...rest } = state.backfill;
  return { ...state, backfill: rest, released: state.released.filter((id) => id !== threadId) };
}

/** Forget a removed thread and every reference to its retained history. */
export function threadForgotten(state: EventLogState, threadId: string): EventLogState {
  const { [threadId]: _events, ...byThread } = state.byThread;
  const { [threadId]: _backfill, ...backfill } = state.backfill;
  const { [threadId]: _pin, ...pins } = state.pins;
  const { [threadId]: _kept, ...stageKept } = state.stageKept;
  const released = state.released.filter((id) => id !== threadId);
  return { ...state, byThread, backfill, pins, released, stageKept };
}

function pruneSlices(state: EventLogState): EventLogState {
  const unpinned = Object.keys(state.byThread).filter((id) => !state.pins[id]);
  if (unpinned.length <= THREAD_SLICES_MAX) return state;
  const ordered = unpinned.sort((a, b) => {
    const left = state.byThread[a]?.at(-1)?.id ?? "";
    const right = state.byThread[b]?.at(-1)?.id ?? "";
    return left < right ? -1 : Number(left > right);
  });
  let next = state;
  for (const id of ordered.slice(0, ordered.length - THREAD_SLICES_MAX)) next = threadForgotten(next, id);
  return next;
}

/** A thread's slice back to the window's recent tail, its whole log no longer held: only the stage's records are. */
function trimmedToWindow(state: EventLogState, threadId: string): EventLogState {
  const { [threadId]: read, ...backfill } = state.backfill;
  const current = state.byThread[threadId];
  const byThread = current ? { ...state.byThread, [threadId]: current.slice(-FEED_WINDOW) } : state.byThread;
  const released = state.released.filter((id) => id !== threadId);
  if (!current || read !== BackfillState.Done) return { ...state, backfill, byThread, released };
  const kept = stageLogOf(null, current).events.slice(-STAGE_KEPT_MAX);
  return { ...state, backfill, byThread, released, stageKept: { ...state.stageKept, [threadId]: kept } };
}

/** The released whole logs that fit `RELEASED_RECORDS_MAX`, newest first; the rest go back to the window. */
function keptReleased(state: EventLogState): EventLogState {
  let records = 0;
  let next = state;
  for (const threadId of [...state.released].reverse()) {
    records += state.byThread[threadId]?.length ?? 0;
    if (records > RELEASED_RECORDS_MAX) {
      records -= state.byThread[threadId]?.length ?? 0;
      next = trimmedToWindow(next, threadId);
    }
  }
  return next;
}

/**
 * The last viewer of a thread left. Its whole log, or the read of it still on its way, is kept
 * for the next viewer (`RELEASED_RECORDS_MAX`), so a game opened again does not read it again.
 */
export function threadReleased(state: EventLogState, threadId: string): EventLogState {
  const count = state.pins[threadId] ?? 0;
  if (count > 1) return { ...state, pins: { ...state.pins, [threadId]: count - 1 } };
  const { [threadId]: _pin, ...pins } = state.pins;
  const unpinned = { ...state, pins };
  if (!state.backfill[threadId]) return pruneSlices(trimmedToWindow(unpinned, threadId));
  const released = [...state.released.filter((id) => id !== threadId), threadId];
  return pruneSlices(keptReleased({ ...unpinned, released }));
}

/** A viewer watches a thread again: its whole log is no longer one of the released. */
export function threadWatched(state: EventLogState, threadId: string): EventLogState {
  return {
    ...state,
    pins: { ...state.pins, [threadId]: (state.pins[threadId] ?? 0) + 1 },
    released: state.released.filter((id) => id !== threadId),
  };
}

/** A new bootstrap is on its way: nothing reads until it has set the cursor again. */
export function eventLogUnbootstrapped(state: EventLogState): EventLogState {
  return { ...state, bootstrapped: false, deferred: false };
}

const EMPTY: EventEnvelope[] = [];
/** One thread's events, oldest first (a stable empty array for a thread with none). */
export const threadLog = (state: EventLogState, threadId: string | null | undefined): EventEnvelope[] =>
  (threadId ? state.byThread[threadId] : undefined) ?? EMPTY;

/**
 * What the Builds stage folds of a thread: its log, or the records kept for the stage while the
 * thread's whole log is not held (`EventLogState.stageKept`).
 */
export const stageSource = (state: EventLogState, threadId: string | null | undefined): EventEnvelope[] =>
  (threadId ? state.stageKept[threadId] : undefined) ?? threadLog(state, threadId);

export interface EventLogStore extends StoreApi<EventLogState> {
  /** Read what is new; before the bootstrap this is remembered and runs right after it. */
  refresh(): Promise<void>;
  bootstrap(boot: { events: EventEnvelope[]; eventsCursor?: string | null }): void;
  /** Start again: a bootstrap is being retried. Reads in flight land nowhere. */
  unbootstrap(): void;
  /** Read a thread's log from its start once, for a view that must see all of its story. */
  backfill(threadId: string): void;
  /**
   * Pin a thread's log from its start until this viewer releases it; with `whole`, old engine traces
   * included, for a viewer that reads them.
   */
  watchThread(threadId: string, options?: { whole?: boolean }): () => void;
  /** Drop a deleted or archived conversation. */
  forgetThread(threadId: string): void;
  /**
   * Hear every record as it arrives from the feed: the bootstrap's tail, then each read after it.
   * A record can arrive again after a new bootstrap; the listener tells them apart. Returns the stop.
   */
  onArrived(listener: (events: readonly EventEnvelope[]) => void): () => void;
}

export function createEventLogStore(
  api: Pick<StudioApi, "events" | "threadEvents">,
  publish?: (apply: () => void) => void,
): EventLogStore {
  const store = createStore<EventLogState>()(() => initialEventLog());
  const listeners = new Set<(events: readonly EventEnvelope[]) => void>();
  const arrived = (events: readonly EventEnvelope[]): void => {
    if (events.length === 0) return;
    for (const listener of listeners) listener(events);
  };
  const refresher = createRefresher(
    () => api.events(store.getState().cursor),
    (read) => {
      store.setState((state) => eventsArrived(state, read), true);
      arrived(read.events);
    },
    { publish },
  );
  const generations = new Map<string, object>();
  // Threads a viewer needs every record of: they are read whole from then on.
  const wholeThreads = new Set<string>();
  const backfill = (threadId: string): void => {
    if (store.getState().backfill[threadId]) return;
    const generation = {};
    generations.set(threadId, generation);
    store.setState((state) => backfillStarted(state, threadId), true);
    const read = wholeThreads.has(threadId) ? api.threadEvents(threadId, true) : api.threadEvents(threadId);
    void read.then(
      (events) => {
        if (generations.get(threadId) !== generation) return;
        generations.delete(threadId);
        // Released past the budget while on its way: nobody keeps it.
        if (store.getState().backfill[threadId] !== BackfillState.Loading) return;
        store.setState((state) => threadBackfilled(state, threadId, events), true);
      },
      () => {
        if (generations.get(threadId) !== generation) return;
        generations.delete(threadId);
        store.setState((state) => backfillFailed(state, threadId), true);
      },
    );
  };
  return Object.assign(store, {
    refresh(): Promise<void> {
      const state = store.getState();
      if (
        eventRefreshAction({ bootstrapped: state.bootstrapped, inFlight: refresher.inFlight }) ===
        EventRefreshAction.Defer
      ) {
        if (!state.deferred) store.setState({ deferred: true });
        return Promise.resolve();
      }
      return refresher.request();
    },
    bootstrap(boot: { events: EventEnvelope[]; eventsCursor?: string | null }): void {
      const deferred = store.getState().deferred;
      store.setState((state) => ({ ...eventLogBootstrapped(state, boot), deferred: false }), true);
      arrived(boot.events);
      for (const id of Object.keys(store.getState().pins)) backfill(id);
      if (deferred) void refresher.request();
    },
    unbootstrap(): void {
      refresher.reset();
      generations.clear();
      store.setState((state) => eventLogUnbootstrapped(state), true);
    },
    backfill,
    watchThread(threadId: string, options: { whole?: boolean } = {}): () => void {
      store.setState((state) => threadWatched(state, threadId), true);
      if (options.whole && !wholeThreads.has(threadId)) {
        wholeThreads.add(threadId);
        // A log read before without its old traces does not serve this viewer.
        if (store.getState().backfill[threadId]) store.setState((state) => backfillFailed(state, threadId), true);
      }
      backfill(threadId);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        store.setState((state) => threadReleased(state, threadId), true);
      };
    },
    forgetThread(threadId: string): void {
      generations.delete(threadId);
      wholeThreads.delete(threadId);
      store.setState((state) => threadForgotten(state, threadId), true);
    },
    onArrived(listener: (events: readonly EventEnvelope[]) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
}
