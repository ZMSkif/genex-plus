/**
 * Questions: what the agents of every game wait on the person for, in one room over the workspace.
 * The list holds the ones that wait, the oldest first, and under them those answered; beside it the
 * one on show, where the person answers.
 */
import { type JSX, useMemo } from "react";
import type { Question } from "../../../shared/questions.ts";
import { relativeTime } from "../../chat-labels.ts";
import { SIDEBAR_TOGGLE, SidebarToggle } from "../../shell/use-shell-chrome.ts";
import { useLibrary, useQuestions, useThreads } from "../../state/hooks.ts";
import { listed, questionChosen, shownQuestion } from "../../state/questions.ts";
import { studio } from "../../state/studio.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Icon } from "../../ui/icons.tsx";
import { LoadFailed } from "../../ui/LoadFailed.tsx";
import { WireKind } from "../../ui/wire-art.ts";
import { QUESTION_WORDS } from "./question-words.ts";
import { QuestionDetail } from "./QuestionDetail.tsx";

interface Props {
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  onOpenChat: (threadId: string) => void;
}

/** The page's head, which the window drags by. */
function Head({ sidebarHidden, onToggleSidebar }: Omit<Props, "onOpenChat">): JSX.Element {
  return (
    <div className={`items-head titlebar-drag ${sidebarHidden ? "items-head-inset" : ""}`}>
      {sidebarHidden && (
        <button
          type="button"
          className="no-drag sidebar-toggle"
          data-sidebar-toggle={SidebarToggle.Show}
          aria-label={SIDEBAR_TOGGLE.Show}
          aria-controls="studio-sidebar"
          aria-expanded="false"
          onClick={onToggleSidebar}
        >
          <Icon name="sidebar" />
        </button>
      )}
      <h1 className="items-title">{QUESTION_WORDS.title}</h1>
    </div>
  );
}

/** A heading and its questions; nothing for none. */
function Group({
  heading,
  questions,
  shown,
  titleOf,
}: {
  heading: string;
  questions: readonly Question[];
  shown: string;
  titleOf: (project: string) => string;
}): JSX.Element | null {
  if (!questions.length) return null;
  return (
    <section aria-label={heading}>
      <h2 className="question-label">{heading}</h2>
      {questions.map((question) => (
        <button
          key={question.id}
          type="button"
          className="question-row"
          aria-current={question.id === shown || undefined}
          data-question-row={question.id}
          onClick={() => studio().questions.setState((state) => questionChosen(state, question.id), true)}
        >
          <span className="line-clamp-2">{question.title}</span>
          <span className="truncate text-chat-sub text-ink-3">
            {titleOf(question.project)} · {relativeTime(question.askedAt)}
          </span>
        </button>
      ))}
    </section>
  );
}

/** The list beside the question on show, or that there is none. */
function Body({ onOpenChat }: Pick<Props, "onOpenChat">): JSX.Element | null {
  const list = useQuestions((s) => s.list);
  const failed = useQuestions((s) => s.failed);
  const shown = useQuestions(shownQuestion);
  const games = useLibrary((s) => s.games);
  const chatHere = useThreads((s) => s.records.some(({ id }) => id === shown?.threadId));
  const { waiting, closed } = useMemo(() => listed(list), [list]);
  const titleOf = (project: string) => games.find(({ name }) => name === project)?.title ?? project;
  if (!list)
    return failed ? (
      <LoadFailed message={QUESTION_WORDS.loadFailed} onRetry={() => void studio().questions.refresh()} />
    ) : null;
  if (!shown)
    return (
      <EmptyState
        className="m-auto"
        art={WireKind.Idea}
        title={QUESTION_WORDS.emptyTitle}
        subtitle={QUESTION_WORDS.emptySubtitle}
      />
    );
  return (
    <div className="questions-body">
      <nav className="questions-list" aria-label={QUESTION_WORDS.title} data-analytics-mask>
        <Group heading={QUESTION_WORDS.waiting} questions={waiting} shown={shown.id} titleOf={titleOf} />
        <Group heading={QUESTION_WORDS.closed} questions={closed} shown={shown.id} titleOf={titleOf} />
      </nav>
      <div className="questions-scroll">
        <QuestionDetail
          key={shown.id}
          question={shown}
          game={titleOf(shown.project)}
          onOpenChat={chatHere ? onOpenChat : null}
        />
      </div>
    </div>
  );
}

export function QuestionsPage({ sidebarHidden, onToggleSidebar, onOpenChat }: Props): JSX.Element {
  return (
    <section data-questions-page="" aria-label={QUESTION_WORDS.title} className="questions-page">
      <Head sidebarHidden={sidebarHidden} onToggleSidebar={onToggleSidebar} />
      <Body onOpenChat={onOpenChat} />
    </section>
  );
}
