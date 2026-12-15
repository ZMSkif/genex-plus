/**
 * The Building card's steps, opened under it (`BuildStatus.tsx`): each step with its mark and how long
 * it took. Its rows are `build-checklist.ts`'s; their time moves on while the list is open. Over them
 * stands the lead's line (its model, context and compactions), and a working worker has its own.
 * The lead's plan (or its save points) and its workers are two groups under their own heads, so a
 * worker on a step never reads as its copy. A long group shows its latest rows under one row that
 * counts the earlier ones and opens them. Pressing a step of the plan opens what the lead said in it
 * and the workers it started there; any other step opens its row on Builds.
 */
import { type JSX, useId, useState } from "react";
import { formatTime } from "../panels/inspector/format.ts";
import { agentLine } from "../run-agent.ts";
import { Icon } from "../ui/icons.tsx";
import { RUN_AGENT_WORDS, BUILD_CHECKLIST_WORDS as WORDS } from "../words.ts";
import {
  type BuildChecklist as Checklist,
  ChecklistGroup,
  type ChecklistGroupRows,
  type ChecklistRow,
  checklistGroups,
  foldChecklist,
  isTicked,
  PartMark,
  rowAside,
  workersLine,
} from "./build-checklist.ts";
import { StepMark } from "./StepMark.tsx";

/** A row's mark, name, how long it took and, for a worker at work, its agent; a caret on a row that opens. */
function RowWords({ row, opened }: { row: ChecklistRow; opened?: boolean }): JSX.Element {
  const agent = row.agent ? agentLine(row.agent) : null;
  const quiet = row.mark === PartMark.Next || row.mark === PartMark.Out;
  return (
    <>
      <StepMark done={isTicked(row.mark)} working={row.mark === PartMark.Working} clear />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className={`line-clamp-2 min-w-0 flex-1 ${quiet ? "text-ink-3" : "text-ink"}`}>{row.title}</span>
          <span className="flex shrink-0 items-center gap-1 text-ink-3" title={row.status}>
            {rowAside(row)}
            {opened === undefined ? null : <Icon name={opened ? "caret-up" : "caret-down"} size={12} />}
          </span>
        </span>
        {agent ? <span className="truncate text-status text-ink-3">{agent}</span> : null}
      </span>
    </>
  );
}

/** What a step of the plan holds: what the lead said in it, by time, and the workers it started there. */
function StepDetails({ id, row }: { id: string; row: ChecklistRow }): JSX.Element {
  return (
    <div id={id} data-step-details className="flex min-w-0 flex-col gap-1.5 pt-0.5 pe-1 pb-2 ps-[30px]">
      {(row.said ?? []).map((line, at) => (
        <p key={`${line.at}-${at}`} className="m-0 text-chat-sub text-ink-2 [overflow-wrap:anywhere]">
          <span className="text-ink-3">{formatTime(line.at)}</span> {line.text}
        </p>
      ))}
      {row.workers ? (
        <p className="m-0 text-chat-sub text-ink-3 [overflow-wrap:anywhere]">{workersLine(row.workers)}</p>
      ) : null}
    </div>
  );
}

/** A step of the plan that holds something: a press shows it under the row, another hides it. */
function OpeningRow({ row, startOpen }: { row: ChecklistRow; startOpen: boolean }): JSX.Element {
  const [opened, setOpened] = useState(startOpen);
  const id = useId();
  return (
    <>
      <button
        type="button"
        data-step-toggle
        aria-expanded={opened}
        aria-controls={id}
        onClick={() => setOpened((now) => !now)}
        className={`${ROW_CLASS} cursor-pointer hover:bg-control-hover`}
      >
        <RowWords row={row} opened={opened} />
      </button>
      {opened ? <StepDetails id={id} row={row} /> : null}
    </>
  );
}

/** One row: a step that holds something opens in place, any other opens its row on Builds where it can. */
function StepRow({
  row,
  openWorking,
  onOpenStep,
}: {
  row: ChecklistRow;
  openWorking: boolean;
  onOpenStep?: (stepId: string) => void;
}): JSX.Element {
  // Keyed by its mark: the step that comes to be at work opens, and closes once it is done.
  if (row.said || row.workers)
    return <OpeningRow key={row.mark} row={row} startOpen={openWorking && row.mark === PartMark.Working} />;
  if (!onOpenStep)
    return (
      <div className={ROW_CLASS}>
        <RowWords row={row} />
      </div>
    );
  return (
    <button
      type="button"
      data-open-build
      onClick={() => onOpenStep(row.id)}
      className={`${ROW_CLASS} cursor-pointer hover:bg-control-hover`}
    >
      <RowWords row={row} />
    </button>
  );
}

const ROW_CLASS = "flex w-full min-w-0 items-start gap-2.5 rounded-[8px] px-1 py-1 text-left text-chat-sub";

/** The one row that stands for the workers left out of the build, until the person opens them. */
function LeftOutRow({ count, onOpen }: { count: number; onOpen: () => void }): JSX.Element {
  return (
    <div data-build-group={ChecklistGroup.LeftOut} className="flex min-w-0 flex-col pt-1">
      <button
        type="button"
        data-build-left-out
        onClick={onOpen}
        className={`${ROW_CLASS} cursor-pointer items-center text-ink-3 hover:bg-control-hover hover:text-control-text-hover`}
      >
        <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
          <Icon name="more" size={14} />
        </span>
        {WORDS.leftOut(count)}
      </button>
    </div>
  );
}

/** One group's rows (a press opens one on Builds), the earlier ones of a long group folded, under its head when `headed`. */
function GroupList({
  group,
  headed,
  openWorking,
  onOpenStep,
}: {
  group: ChecklistGroupRows;
  headed: boolean;
  openWorking: boolean;
  onOpenStep?: (stepId: string) => void;
}): JSX.Element {
  const [opened, setOpened] = useState(false);
  const { rows, hidden } = foldChecklist(group.rows, opened);
  const head = WORDS.groups[group.group];
  if (group.group === ChecklistGroup.LeftOut && !opened)
    return <LeftOutRow count={group.rows.length} onOpen={() => setOpened(true)} />;
  return (
    <div data-build-group={group.group} className="flex min-w-0 flex-col">
      {headed ? <div className="px-1 pt-1.5 pb-0.5 text-[11px] font-medium text-ink-3">{head}</div> : null}
      <ul aria-label={headed ? head : WORDS.list} className="m-0 flex min-w-0 list-none flex-col p-0">
        {hidden ? (
          <li>
            <button
              type="button"
              data-build-earlier
              onClick={() => setOpened(true)}
              className={`${ROW_CLASS} cursor-pointer items-center text-ink-3 hover:bg-control-hover hover:text-control-text-hover`}
            >
              <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
                <Icon name="more" size={14} />
              </span>
              {WORDS.earlier(hidden)}
            </button>
          </li>
        ) : null}
        {rows.map((row) => (
          <li key={row.id} data-part-row={row.mark}>
            <StepRow row={row} openWorking={openWorking} onOpenStep={onOpenStep} />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The open list: the lead's plan and its workers, each group headed when both are there. */
export function BuildChecklist({
  id,
  list,
  openWorking = false,
  onOpenStep,
}: {
  id: string;
  list: Checklist;
  /** Start with the step at work open, where there is room for it (the lead's card). */
  openWorking?: boolean;
  /** Open one step's row on Builds, by the row's id; absent where Builds cannot be opened. */
  onOpenStep?: (stepId: string) => void;
}): JSX.Element {
  const groups = checklistGroups(list);
  const headed = groups.length > 1;
  const lead = list.agent ? agentLine(list.agent) : null;
  return (
    <div id={id} data-build-checklist className="relative z-[1] flex min-w-0 flex-col px-1 pt-[3px] pb-1">
      {lead ? (
        <p data-lead-agent className="m-0 truncate px-1 pb-0.5 text-status text-ink-3">
          {RUN_AGENT_WORDS.lead(lead)}
        </p>
      ) : null}
      {groups.map((group) => (
        <GroupList key={group.group} group={group} headed={headed} openWorking={openWorking} onOpenStep={onOpenStep} />
      ))}
    </div>
  );
}
