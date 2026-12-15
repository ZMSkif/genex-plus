/**
 * The `building-card` fixture: a racing Loop still going, for the chat's Building card and its list
 * of steps, after five earlier Loops of the same chat that finished, so Builds holds its six builds
 * in the picker (more than its three tabs). Its lead made two save points; of its workers two are
 * added, one works on its second round, and one was stopped and restarted (`replaces`, one row) and
 * works on its first round; its lead takes the chat's messages (live chat). Written once the app has
 * started: the start closes every run an earlier app left open, so a Loop still going written before
 * it would read as stopped.
 */
import { SessionActivityRole } from "../../shared/chat-activity.ts";
import { CustomEvent, customEventData, customRecord, DELEGATED_PREFIX } from "../../shared/custom-events.ts";
import { type EventData, EventKind } from "../../shared/event-log.ts";
import { EngineId } from "../../shared/providers.ts";
import { workerKeyOf } from "../../shared/run-graph-events.ts";
import { poolWorkerId, WorkerEnd, WorkerIsolation, WorkerStopCode, WorkerVerdict } from "../../shared/workers.ts";
import type { StudioCore } from "../studio-core.ts";
import { FIXTURE_MODEL, fixtureRun, LEAD_ROW, leadSavePoint } from "./fixture-kit.ts";

const RUN_ID = "fixture-building-card";
/** The cars' worker, by the id the pool gives it (`pool.w3`), so the lead's steer names its task. */
const CARS = poolWorkerId("w3");
/** What the lead told the cars' worker after the person's message. */
const RED_CARS = "Change from the person: make the cars red. Keep the clear-coat shine on the new paint.";
const GOAL = "Make a night street race on rain-slicked city streets.";
/** One of the chat's earlier Loops, finished: what was asked, its plan, and each part's merged build. */
interface EarlierLoop {
  runId: string;
  goal: string;
  summary: string;
  parts: ReadonlyArray<[id: string, title: string, head: string]>;
}

/** The chat's earlier Loops, oldest first: with this one, more builds than Builds shows as tabs. */
const EARLIER: readonly EarlierLoop[] = [
  {
    runId: "fixture-building-card-earlier",
    goal: "Give the cars arcade handling and a drift boost.",
    summary: "Arcade handling for every car, and a boost for holding a drift.",
    parts: [
      ["handling", "Arcade handling", "0a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d"],
      ["drift", "Drift boost", "0b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e"],
    ],
  },
  {
    runId: "fixture-building-card-laps",
    goal: "Add a lap timer and a ghost car of my best lap.",
    summary: "A lap timer, and a ghost replaying the best lap.",
    parts: [["laps", "Lap timer and best-lap ghost", "0c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f"]],
  },
  {
    runId: "fixture-building-card-camera",
    goal: "Please fix the camera shaking on sharp turns.",
    summary: "A chase camera that stays steady through tight corners.",
    parts: [["camera", "Steady chase camera", "0d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60"]],
  },
  {
    runId: "fixture-building-card-rain",
    goal: "Put rain and puddle reflections on the night streets.",
    summary: "Rain over the city, and the street lights in its puddles.",
    parts: [["rain", "Rain and puddle reflections", "0e5f60718293a4b5c6d7e8f90a1b2c3d4e5f6071"]],
  },
  {
    runId: "fixture-building-card-garage",
    goal: "Add a garage screen where I can pick my car's color.",
    summary: "A garage before each race, with a paint picker.",
    parts: [["garage", "Garage and paint picker", "0f60718293a4b5c6d7e8f90a1b2c3d4e5f607182"]],
  },
];

/** The lead's save points, in the order it made them: their labels, in its words for the person. */
const SAVE_POINTS = ["A car to drive on a test loop", "A full lap of the night city, with speed and lap time"] as const;
/** The build's name and its plan as the chat named them at its start: two steps done, the third at work. */
const TITLE = "Night street race";
const PLAN = ["A car to drive", "A full lap of the night city", "Clear-coat cars", "Building facades"] as const;

/** Records of the run. */
type Scoped = ReturnType<typeof fixtureRun>;

/** A worker starting its first round. */
function begins(run: Scoped, workerId: string, title: string, extra: Record<string, unknown> = {}): EventData[] {
  return [
    run(CustomEvent.WorkerStarted, { workerId, title, isolation: WorkerIsolation.Copy, task: title }),
    run(CustomEvent.DirectorWorker, { workerId, title, mode: "loop", state: "running", ...extra }),
    run(CustomEvent.FacetBuildStarted, { facetId: workerId, facetTitle: title, iteration: 1 }),
  ];
}

/** A round's end: judged and kept, or stopped before a verdict. */
function roundEnds(run: Scoped, workerId: string, title: string, stopped: string | null): EventData {
  return run(CustomEvent.FacetIteration, {
    facetId: workerId,
    facetTitle: title,
    iteration: 1,
    winner: stopped ? null : "challenger",
    satisfied: false,
    verdictSource: stopped ? "stopped" : "checks",
    reason: stopped ?? "the checks it was given now pass",
    shots: [],
    flags: [],
    diffs: {},
  });
}

/** A worker whose kept round the lead merged into the build. */
function added(run: Scoped, workerId: string, title: string, head: string): EventData[] {
  return [
    ...begins(run, workerId, title),
    roundEnds(run, workerId, title, null),
    run(CustomEvent.DirectorWorker, { workerId, title, mode: "loop", state: "done" }),
    run(CustomEvent.WorkerFinished, { workerId, title, state: WorkerEnd.Done }),
    run(CustomEvent.IntegrationMerge, { facetId: workerId, commit: head, head, conflict: false, stage: "director" }),
  ];
}

/** One of the chat's earlier Loops: its ask, its plan, every part added, and its close. */
function finishedLoop(project: string, loop: EarlierLoop): EventData[] {
  const run = fixtureRun({ runId: loop.runId, project });
  return [
    { type: EventKind.Messages, messages: [{ role: "user", content: loop.goal }] },
    run(CustomEvent.RunStarted, { goal: loop.goal, engine: EngineId.ClaudeCode, model: FIXTURE_MODEL }),
    run(CustomEvent.AutopilotStarted, { director: true, maxParallel: 2, facets: [], workerRecords: true }),
    run(CustomEvent.AutopilotPlanReview, {
      summary: loop.summary,
      waitMinutes: 0,
      facets: loop.parts.map(([id, title]) => ({ id, title, identity: [], checks: [] })),
    }),
    ...loop.parts.flatMap(([id, title, head]) => added(run, id, title, head)),
    run(CustomEvent.RunFinished, { stoppedBecause: "every part was added and checked" }),
  ];
}

/** A record of the cars' worker's session, keyed as its start record is, so its card lists its calls. */
function workerCall(project: string, parts: Array<Record<string, unknown>>): EventData {
  return {
    type: EventKind.Custom,
    event_type: `${DELEGATED_PREFIX}${EngineId.ClaudeCode}`,
    payload: {
      project,
      role: SessionActivityRole.Builder,
      delegationId: "fixture-building-card-cars",
      workerKey: workerKeyOf({ runId: RUN_ID, workerId: CARS }),
      kind: "assistant",
      data: { parts },
    },
  };
}

/** What the lead says between its save points: its own words on the step it is in. */
function leadSays(project: string, text: string): EventData {
  return {
    type: EventKind.Custom,
    event_type: `${DELEGATED_PREFIX}${EngineId.ClaudeCode}`,
    payload: {
      runId: RUN_ID,
      project,
      role: SessionActivityRole.Planner,
      delegationId: "fixture-building-card-lead",
      kind: "assistant",
      data: { parts: [{ type: "text", text }] },
    },
  };
}

/** A reading of an agent's context, or the compaction that empties it: the lead's, or a worker's by its key. */
function contextReading(project: string, worker: string | null, reading: Record<string, unknown>): EventData {
  const owner = worker
    ? { role: SessionActivityRole.Builder, workerKey: workerKeyOf({ runId: RUN_ID, workerId: worker }) }
    : { role: SessionActivityRole.Planner, runId: RUN_ID };
  return customEventData(CustomEvent.ContextUsage, {
    project,
    engine: EngineId.ClaudeCode,
    model: "claude-opus-5-5",
    contextWindow: 400_000,
    ...owner,
    ...reading,
  });
}

/** An agent of Genex's one model as it starts: it works in one session, with no rounds. */
const agentStarts = (run: Scoped, workerId: string, title: string): EventData =>
  run(CustomEvent.WorkerStarted, { workerId, title, isolation: WorkerIsolation.Copy, task: title });

/** Two agents that finished: the lead has not used the first one's work yet, and left the second's out. */
function finishedAgents(run: Scoped): EventData[] {
  const rain = { workerId: poolWorkerId("w4"), title: "Rain on the windshield" };
  const drift = { workerId: poolWorkerId("w5"), title: "Drift camera" };
  return [
    agentStarts(run, rain.workerId, rain.title),
    run(CustomEvent.WorkerFinished, { ...rain, state: WorkerEnd.Done, delivered: true }),
    agentStarts(run, drift.workerId, drift.title),
    run(CustomEvent.WorkerFinished, { ...drift, state: WorkerEnd.Done }),
    run(CustomEvent.WorkerFinished, { ...drift, state: WorkerEnd.Done, verdict: WorkerVerdict.Rejected }),
  ];
}

/** The Loop: its lead's two save points, two parts added, one at work, one restarted. */
function buildingLoop(project: string): EventData[] {
  const run = fixtureRun({ runId: RUN_ID, project });
  const stopped = "stopped by the director: the facades start again on the new street grid";
  return [
    { type: EventKind.Messages, messages: [{ role: "user", content: GOAL }] },
    run(CustomEvent.RunStarted, {
      goal: GOAL,
      title: TITLE,
      steps: [...PLAN],
      engine: EngineId.ClaudeCode,
      model: FIXTURE_MODEL,
    }),
    run(CustomEvent.AutopilotStarted, {
      director: true,
      maxParallel: 3,
      facets: [],
      workerRecords: true,
      liveChat: true,
    }),
    run(CustomEvent.DirectorWorker, { ...LEAD_ROW, state: "running" }),
    leadSays(project, "The car drives now. The test loop is short on purpose, so a lap takes ten seconds."),
    contextReading(project, null, { promptTokens: 371_000 }),
    contextReading(project, null, { compacted: true }),
    ...leadSavePoint(run, project, 1, SAVE_POINTS[0]),
    ...added(run, "hud", "Speed and lap HUD", "1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d"),
    ...added(run, "track", "Track and night city", "2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e"),
    leadSays(
      project,
      "The city is one closed lap of twelve blocks. I merged the track and put lap time in the corner.",
    ),
    ...leadSavePoint(run, project, 2, SAVE_POINTS[1]),
    leadSays(project, "Two agents work on the look now: one on the paint, one on the buildings."),
    contextReading(project, null, { promptTokens: 172_000 }),
    run(CustomEvent.WorkerStarted, {
      workerId: CARS,
      title: "Cars: clear-coat finish",
      isolation: WorkerIsolation.Copy,
    }),
    run(CustomEvent.DirectorWorker, {
      workerId: CARS,
      title: "Cars: clear-coat finish",
      mode: "loop",
      state: "running",
    }),
    run(CustomEvent.FacetBuildStarted, {
      facetId: CARS,
      facetTitle: "Cars: clear-coat finish",
      iteration: 2,
    }),
    // The person asked for red cars mid-build; the lead told the cars' worker (the chat's told line).
    {
      type: EventKind.Custom,
      event_type: `${DELEGATED_PREFIX}${EngineId.ClaudeCode}`,
      payload: {
        runId: RUN_ID,
        project,
        delegationId: "fixture-building-card-lead",
        kind: "assistant",
        data: {
          parts: [
            {
              type: "tool_use",
              id: "steer-cars",
              name: "mcp__studio__worker_steer",
              input: { id: "w3", text: RED_CARS },
            },
          ],
        },
      },
    },
    contextReading(project, CARS, { promptTokens: 88_000 }),
    // What the cars' worker is doing: it read the paint shader, and runs the game headless now.
    workerCall(project, [
      { type: "tool_use", id: "cars-read", name: "Read", input: { file_path: "shaders/clear_coat.gdshader" } },
    ]),
    workerCall(project, [{ type: "tool_result", tool_use_id: "cars-read" }]),
    workerCall(project, [
      { type: "text", text: "The paint shader ignores the second light. I'll fix that, then make the cars red." },
    ]),
    workerCall(project, [
      { type: "tool_use", id: "cars-run", name: "Bash", input: { command: "godot --headless --quit-after 600" } },
    ]),
    ...begins(run, "world", "World: building facades"),
    roundEnds(run, "world", "World: building facades", stopped),
    run(CustomEvent.DirectorWorker, {
      workerId: "world",
      title: "World: building facades",
      mode: "loop",
      state: "stopped",
      stoppedBecause: stopped,
    }),
    run(CustomEvent.WorkerFinished, {
      workerId: "world",
      title: "World: building facades",
      state: WorkerEnd.Stopped,
      stopCode: WorkerStopCode.StoppedByLead,
    }),
    ...begins(run, "world-2", "World: building facades", { replaces: "world" }),
    ...finishedAgents(run),
  ];
}

/** Writes the Loop into the game's chat once; a profile reused after its first start keeps it. */
export async function seedBuildingCard(core: StudioCore, project: string, threadId: string): Promise<void> {
  const events = await core.store.listEvents(threadId);
  if (events.some((e) => customRecord(e.data)?.payload.runId === RUN_ID)) return;
  const earlier = EARLIER.flatMap((loop) => finishedLoop(project, loop));
  await core.append([...earlier, ...buildingLoop(project)], threadId);
}
