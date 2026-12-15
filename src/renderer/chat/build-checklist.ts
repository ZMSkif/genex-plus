/**
 * The running build's steps as the Building card lists them (`BuildChecklist.tsx`): each save point
 * its lead made, by its label, in the order saved, then each part a worker built — a restart
 * (`replaces`) stays on its part's row, as the run's summary groups it — added, working or ended
 * without it. The lead itself is no row: what it does now is the card's line. Its counts make that
 * line once there is a step. Pure: read from the run's summary, which main builds from the whole log.
 */
import { buildTitle } from "../../shared/build-title.ts";
import { LEAD_PART } from "../../shared/custom-events.ts";
import { formatList } from "../../shared/i18n.ts";
import { MINUTE_MS } from "../../shared/duration.ts";
import { type RunWorked, workedMs } from "../../shared/run-state.ts";
import type { LeadLine, RunAgent, RunSummary, RunTask } from "../../shared/run-summary.ts";
import { WorkerEnd } from "../../shared/workers.ts";
import { agentOf } from "../run-agent.ts";
import { WorkerState } from "../run-graph.ts";
import { BUILD_CHECKLIST_WORDS as WORDS } from "../words.ts";

/** A row's mark: a tick once added, a dashed ring while it works, an empty ring otherwise. */
export const PartMark = { Added: "added", Done: "done", Working: "working", Next: "next", Out: "out" } as const;
export type PartMark = (typeof PartMark)[keyof typeof PartMark];

/** Whether a row is ticked: its work is in the build, or its worker finished and the lead may still use it. */
export const isTicked = (mark: PartMark): boolean => mark === PartMark.Added || mark === PartMark.Done;

/** One row of the checklist. */
export interface ChecklistRow {
  id: string;
  title: string;
  mark: PartMark;
  /** Where it stands, in words. */
  status: string;
  /** How long it took, or has taken by now, pauses aside; absent while unknown or not begun. */
  time?: string;
  /** A working worker's model, context and compactions. */
  agent?: RunAgent;
  /** What the lead said in this step, its latest lines, oldest first. */
  said?: LeadLine[];
  /** The workers the lead started in this step, by title. */
  workers?: string[];
}

/** What a row says on its right: its time, after where it stands when its mark does not say that. */
export function rowAside({ mark, status, time }: ChecklistRow): string {
  if (!time) return status;
  return isTicked(mark) || mark === PartMark.Working ? time : `${status} · ${time}`;
}

/** The workers a step started, on one line. */
export const workersLine = (workers: readonly string[]): string => WORDS.workers(formatList([...workers]));

/** A span of work in words. */
const tookWords = (ms: number): string => WORDS.took(Math.floor(Math.max(0, ms) / MINUTE_MS));

/** Where the lead is in its plan: its step `n` (from 1) of `total`, by name. */
export interface PlanStep {
  n: number;
  total: number;
  name: string;
}

/** The checklist: its rows, how many of them are done and how many work now, and the plan's step when the lead named a plan. */
export interface BuildChecklist {
  rows: ChecklistRow[];
  done: number;
  working: number;
  step?: PlanStep;
  /** How many of its first rows are the lead's own (its plan's steps, or its save points); the parts follow. */
  lead: number;
  /** The lead's model, context and compactions, once its session has reported them. */
  agent?: RunAgent;
}

/** Whether a part's worker is building now. */
const isWorking = (task: RunTask): boolean => task.state === WorkerState.Running;

/** What a working part says: its time left when its round named a deadline, else its round. */
function workingStatus(task: RunTask, now: number): string {
  const left = typeof task.deadlineMs === "number" ? Math.round((task.deadlineMs - now) / MINUTE_MS) : 0;
  if (left >= 1) return WORDS.workingFor(left);
  return typeof task.round === "number" ? WORDS.workingRound(task.round) : WORDS.working;
}

/** A worker whose work is out of the build: the lead rejected it, or it failed or was stopped. */
const isLeftOut = (task: RunTask): boolean =>
  task.rejected === true || task.state === WorkerEnd.Failed || task.state === WorkerEnd.Stopped;

/**
 * A part's row: its work in the build, under way, done and waiting on the lead's word (it may
 * still go in), or out of the build.
 */
function partRow(summary: RunSummary, task: RunTask, now: number): ChecklistRow {
  const row = { id: task.id, title: task.title, ...partTime(summary, task, now) };
  const agent = agentOf(summary, task.workers);
  if (isWorking(task))
    return { ...row, mark: PartMark.Working, status: workingStatus(task, now), ...(agent ? { agent } : {}) };
  if (task.integrations > 0 || task.added === true) return { ...row, mark: PartMark.Added, status: WORDS.added };
  if (isLeftOut(task)) return { ...row, mark: PartMark.Out, status: WORDS.notAdded };
  return { ...row, mark: PartMark.Done, status: WORDS.done };
}

/**
 * How long a part's workers worked. One at work counts on only while the run does, and one with a
 * deadline says its time left instead.
 */
function partTime(summary: RunSummary, task: RunTask, now: number): Pick<ChecklistRow, "time"> {
  const left = isWorking(task) && typeof task.deadlineMs === "number";
  if (!task.worked || left) return {};
  const counted: RunWorked = summary.worked?.since ? task.worked : { ms: task.worked.ms, since: null };
  return { time: tookWords(workedMs(counted, now)) };
}

/** One stretch of the lead's work: between two save points, or since the last one. */
interface Stretch {
  /** The times it ran between, as records name them; null where it is open. */
  from: string | null;
  to: string | null;
  ms: number | null;
  said: readonly LeadLine[];
}

/** What a row says of the stretch it stands for: its time, the lead's words, the workers started in it. */
function stretchDetails(summary: RunSummary, { from, to, ms, said }: Stretch): Partial<ChecklistRow> {
  const within = (at: string | undefined): boolean => at !== undefined && (!from || at > from) && (!to || at <= to);
  const workers = summary.tasks.filter((task) => within(task.startedAt)).map((task) => task.title);
  return {
    ...(ms === null ? {} : { time: tookWords(ms) }),
    ...(said.length ? { said: [...said] } : {}),
    ...(workers.length ? { workers } : {}),
  };
}

/** The lead's finished steps, and what its work since the last one holds. */
interface LeadSteps {
  saved: ChecklistRow[];
  current: Partial<ChecklistRow>;
}

/** The lead's work between two marks of its clock; null while unknown. A run started again once finished counts anew. */
function workedSince(worked: number | null, before: number): number | null {
  if (worked === null) return null;
  return worked < before ? worked : worked - before;
}

/** The save points the lead made, in the order it made them, each done under its label: Genex's autosaves are none. */
function leadSteps(summary: RunSummary, now: number): LeadSteps {
  const lead = summary.tasks.find((task) => task.id === LEAD_PART);
  const saved: ChecklistRow[] = [];
  let from: string | null = null;
  let workedBefore = 0;
  for (const attempt of lead?.attempts ?? []) {
    if (!attempt.label || attempt.auto) continue;
    const { workedMs: worked = null, at = null } = attempt;
    const ms = workedSince(worked, workedBefore);
    const details = stretchDetails(summary, { from, to: at, ms, said: attempt.said ?? [] });
    saved.push({ id: attempt.id, title: attempt.label, mark: PartMark.Added, status: WORDS.added, ...details });
    workedBefore = worked ?? workedBefore;
    from = at ?? from;
  }
  const ms = workedSince(summary.worked ? workedMs(summary.worked, now) : null, workedBefore);
  const said = (summary.lead?.said ?? []).filter((line) => !from || line.at > from);
  return { saved, current: stretchDetails(summary, { from, to: null, ms, said }) };
}

/**
 * The lead's plan as rows: each save point ticks the next step, the step after the last save point
 * is at work, the rest wait. Save points past the plan keep their own labels; the last step stays
 * the current one until the build ends.
 */
function planRows(steps: string[], { saved, current }: LeadSteps): { rows: ChecklistRow[]; step: PlanStep } {
  const rows = steps.map((name, at): ChecklistRow => {
    const id = `step-${at}`;
    const made = saved[at];
    if (made) return { ...made, id, title: name };
    if (at === saved.length) return { id, title: name, mark: PartMark.Working, status: WORDS.working, ...current };
    return { id, title: name, mark: PartMark.Next, status: "" };
  });
  const n = Math.min(saved.length + 1, steps.length);
  return { rows: [...rows, ...saved.slice(steps.length)], step: { n, total: steps.length, name: steps[n - 1] ?? "" } };
}

/** The checklist of a running build at `now`, or null before it has a plan, a save point or a worker. */
export function buildChecklist(summary: RunSummary | null, now: number): BuildChecklist | null {
  if (!summary) return null;
  const parts = summary.tasks.filter((task) => task.id !== LEAD_PART);
  const lead = leadSteps(summary, now);
  const plan = summary.steps?.length ? planRows(summary.steps, lead) : null;
  const leadRows = plan?.rows ?? lead.saved;
  const rows = [...leadRows, ...parts.map((task) => partRow(summary, task, now))];
  if (!rows.length) return null;
  const done = rows.filter((row) => isTicked(row.mark)).length;
  const working = rows.filter((row) => row.mark === PartMark.Working).length;
  const agent = agentOf(summary, [LEAD_PART]);
  return {
    rows,
    done,
    working,
    lead: leadRows.length,
    ...(agent ? { agent } : {}),
    ...(plan ? { step: plan.step } : {}),
  };
}

/**
 * What the lead is doing, in one line both the chat's Building card and the lead's row in Builds
 * say: its plan's step when it named a plan, else its own last words; null when it said nothing yet.
 */
export function leadLine(summary: RunSummary | null, now: number): string | null {
  const step = buildChecklist(summary, now)?.step;
  if (step) return WORDS.step(step.n, step.total, step.name);
  return summary?.lead?.said.at(-1)?.text ?? null;
}

/** The build's name: the title the chat gave it, else its lead's first save point; "" when it has neither. */
export function summaryTitle(summary: RunSummary | null | undefined): string {
  const lead = summary?.tasks.find((task) => task.id === LEAD_PART);
  const firstSavePoint = lead?.attempts.find((attempt) => attempt.label && !attempt.auto)?.label ?? null;
  return buildTitle({ title: summary?.title ?? null, firstSavePoint });
}

/** The groups of the Building card's list: the lead's plan (or its save points), the workers, and the workers left out. */
export const ChecklistGroup = {
  Plan: "plan",
  SavePoints: "save-points",
  Agents: "agents",
  LeftOut: "left-out",
} as const;
export type ChecklistGroup = (typeof ChecklistGroup)[keyof typeof ChecklistGroup];

/** One group of the list, with its rows in order. */
export interface ChecklistGroupRows {
  group: ChecklistGroup;
  rows: ChecklistRow[];
}

/**
 * The list in its groups, each with rows: the lead's own first (its plan's steps, or its save points
 * when it named no plan), then the workers, then the workers whose work is not in the build. Kept
 * apart so a worker on a step never reads as its copy, and work left out never as the build's own.
 */
export function checklistGroups(list: BuildChecklist): ChecklistGroupRows[] {
  const leadGroup = list.step ? ChecklistGroup.Plan : ChecklistGroup.SavePoints;
  const workers = list.rows.slice(list.lead);
  const groups: ChecklistGroupRows[] = [
    { group: leadGroup, rows: list.rows.slice(0, list.lead) },
    { group: ChecklistGroup.Agents, rows: workers.filter((row) => row.mark !== PartMark.Out) },
    { group: ChecklistGroup.LeftOut, rows: workers.filter((row) => row.mark === PartMark.Out) },
  ];
  return groups.filter((group) => group.rows.length > 0);
}

/** A list longer than this many rows folds: the card would otherwise push the chat away. */
export const CHECKLIST_FOLD_PAST = 7;
/** How many of its latest rows a folded list shows. */
export const CHECKLIST_ROWS_SHOWN = 5;

/** The rows a card shows, and how many earlier ones it folds away. */
export interface FoldedChecklist {
  rows: ChecklistRow[];
  hidden: number;
}

/**
 * A long list as the card shows it: its latest rows, the earlier ones counted, until the person
 * opens them. Only rows already done at its top fold: the step at work and the ones after it stay.
 */
export function foldChecklist(rows: ChecklistRow[], opened: boolean): FoldedChecklist {
  if (opened || rows.length <= CHECKLIST_FOLD_PAST) return { rows, hidden: 0 };
  const firstNotDone = rows.findIndex((row) => !isTicked(row.mark));
  const doneAtTop = firstNotDone < 0 ? rows.length : firstNotDone;
  const hidden = Math.min(rows.length - CHECKLIST_ROWS_SHOWN, doneAtTop);
  return { rows: rows.slice(hidden), hidden };
}

/** The card's one line, counted from its checklist: how many steps are done, and how many work. */
export function checklistCaption(list: BuildChecklist, finishing: boolean): string {
  if (finishing) return WORDS.finishing(list.working);
  if (list.step) return WORDS.step(list.step.n, list.step.total, list.step.name);
  return WORDS.caption(list.done, list.working);
}
