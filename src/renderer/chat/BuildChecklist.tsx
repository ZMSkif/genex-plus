/**
 * The Building card's steps, opened under it (`BuildStatus.tsx`): each step with its mark and where
 * it stands. Its rows are `build-checklist.ts`'s; their time left moves on while the list is open.
 * The lead's plan (or its save points) and its workers are two groups under their own heads, so a
 * worker on a step never reads as its copy. A long group shows its latest rows under one row that
 * counts the earlier ones and opens them. Pressing a step opens its row on Builds.
 */
import { type JSX, useState } from "react";
import { Icon } from "../ui/icons.tsx";
import { BUILD_CHECKLIST_WORDS as WORDS } from "../words.ts";
import {
  type BuildChecklist as Checklist,
  ChecklistGroup,
  type ChecklistGroupRows,
  type ChecklistRow,
  checklistGroups,
  foldChecklist,
  PartMark,
} from "./build-checklist.ts";
import { StepMark } from "./StepMark.tsx";

/** A row's mark, name and where it stands. */
function RowWords({ row }: { row: ChecklistRow }): JSX.Element {
  return (
    <>
      <StepMark done={row.mark === PartMark.Added} working={row.mark === PartMark.Working} clear />
      <span
        className={`line-clamp-2 min-w-0 flex-1 ${row.mark === PartMark.Next || row.mark === PartMark.Out ? "text-ink-3" : "text-ink"}`}
      >
        {row.title}
      </span>
      <span className="shrink-0 ps-2 text-ink-3">{row.status}</span>
    </>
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
  onOpenStep,
}: {
  group: ChecklistGroupRows;
  headed: boolean;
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
            {onOpenStep ? (
              <button
                type="button"
                data-open-build
                onClick={() => onOpenStep(row.id)}
                className={`${ROW_CLASS} cursor-pointer hover:bg-control-hover`}
              >
                <RowWords row={row} />
              </button>
            ) : (
              <div className={ROW_CLASS}>
                <RowWords row={row} />
              </div>
            )}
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
  onOpenStep,
}: {
  id: string;
  list: Checklist;
  /** Open one step's row on Builds, by the row's id; absent where Builds cannot be opened. */
  onOpenStep?: (stepId: string) => void;
}): JSX.Element {
  const groups = checklistGroups(list);
  const headed = groups.length > 1;
  return (
    <div id={id} data-build-checklist className="relative z-[1] flex min-w-0 flex-col px-1 pt-[3px] pb-1">
      {groups.map((group) => (
        <GroupList key={group.group} group={group} headed={headed} onOpenStep={onOpenStep} />
      ))}
    </div>
  );
}
