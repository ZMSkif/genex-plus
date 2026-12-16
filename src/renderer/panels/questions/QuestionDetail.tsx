/**
 * One question: what it is about and the task it holds, its options and what they look like, the
 * person's own words and marked areas, and Send answer. Decide for me leaves it to the agent. A
 * closed question shows the same with the answer that was given.
 */
import { type JSX, useId, useState } from "react";
import { momentWords } from "../../../shared/questions-tell.ts";
import {
  type Question,
  type QuestionAnswer,
  type QuestionMark,
  QuestionMediaKind,
  type QuestionOption,
  QuestionState,
} from "../../../shared/questions.ts";
import { relativeTime } from "../../chat-labels.ts";
import { useQuestions } from "../../state/hooks.ts";
import {
  answers,
  areaMarked,
  draftOf,
  isWaiting,
  markRemoved,
  optionPressed,
  type QuestionDraft,
  textWritten,
} from "../../state/questions.ts";
import { studio } from "../../state/studio.ts";
import { notifyProblem } from "../../state/toasts.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/icons.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { askerWords, holdsWords, QUESTION_WORDS } from "./question-words.ts";
import { QuestionTile } from "./QuestionTile.tsx";
import { QuestionViewer, type ViewerPlace } from "./QuestionViewer.tsx";

const NO_ANSWER: QuestionAnswer = { options: [], text: "", marks: [], decide: false };

/** The answer a question shows: the one being made, or the one it was closed with. */
const shownAnswer = (question: Question, draft: QuestionDraft): QuestionAnswer =>
  isWaiting(question) ? { ...draft, decide: false } : (question.answer ?? NO_ANSWER);

/** A part of the page: the question, the answer it shows, and how a picture or video opens. */
interface PartProps {
  question: Question;
  answer: QuestionAnswer;
  onOpen: (media: string, at?: number) => void;
}

/** One option: its picture opens full screen, the rest of the card picks it. */
function OptionCard({
  question,
  option,
  picked,
  onOpen,
}: Pick<PartProps, "question" | "onOpen"> & { option: QuestionOption; picked: boolean }): JSX.Element {
  const media = question.media.find(({ id }) => id === option.media);
  return (
    <div className="question-option" data-picked={picked || undefined}>
      {media && <QuestionTile question={question} media={media} named={false} onOpen={onOpen} />}
      <button
        type="button"
        aria-pressed={picked}
        disabled={!isWaiting(question)}
        data-question-option={option.id}
        className="question-option-pick"
        onClick={() => studio().questions.setState((state) => optionPressed(state, question, option.id), true)}
      >
        <span className="question-option-box" data-several={question.multiple || undefined} aria-hidden="true">
          {picked && <Icon name="check" size={12} strokeWidth={2.5} />}
        </span>
        <span className="min-w-0">
          <span className="block text-ink">{option.label}</span>
          {option.description && <span className="block text-chat-sub text-ink-2">{option.description}</span>}
        </span>
      </button>
    </div>
  );
}

function Options({ question, answer, onOpen }: PartProps): JSX.Element | null {
  if (!question.options.length) return null;
  return (
    <div>
      {question.multiple && <p className="question-label">{QUESTION_WORDS.several}</p>}
      <div
        className="question-options"
        data-pictured={question.options.some(({ media }) => media) || undefined}
        role="group"
        aria-label={question.title}
      >
        {question.options.map((option) => (
          <OptionCard
            key={option.id}
            question={question}
            option={option}
            picked={answer.options.includes(option.id)}
            onOpen={onOpen}
          />
        ))}
      </div>
    </div>
  );
}

/** The pictures, videos and sounds no option stands for. */
function OtherMedia({ question, onOpen }: Pick<PartProps, "question" | "onOpen">): JSX.Element | null {
  const others = question.media.filter(({ id }) => !question.options.some(({ media }) => media === id));
  if (!others.length) return null;
  return (
    <div className="question-tiles">
      {others.map((media) => (
        <QuestionTile key={media.id} question={question} media={media} onOpen={onOpen} />
      ))}
    </div>
  );
}

/** The areas marked so far, each opening where it is. */
function Marks({ question, answer, onOpen }: PartProps): JSX.Element | null {
  if (!answer.marks.length) return null;
  const placeOf = (mark: QuestionMark): string => {
    const label = question.media.find(({ id }) => id === mark.media)?.label ?? mark.media;
    return mark.at === undefined ? label : `${label} · ${momentWords(mark.at)}`;
  };
  const remove = (index: number) =>
    studio().questions.setState((state) => markRemoved(state, question.id, index), true);
  return (
    <div>
      <p className="question-label">{QUESTION_WORDS.marks}</p>
      <ol className="question-marks">
        {answer.marks.map((mark, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a mark is its number
          <li key={index}>
            <button type="button" className="question-mark" onClick={() => onOpen(mark.media, mark.at)}>
              <span className="question-mark-number">{index + 1}</span>
              <span className="min-w-0">
                <span className="block text-ink">{mark.text}</span>
                <span className="block truncate text-chat-sub text-ink-3">{placeOf(mark)}</span>
              </span>
            </button>
            {isWaiting(question) && (
              <Button
                variant="ghost"
                size="icon"
                aria-label={QUESTION_WORDS.remove(mark.text)}
                onClick={() => remove(index)}
              >
                <Icon name="close" size={14} />
              </Button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** The person's own words, and the two ways to end the question. */
function AnswerForm({ question, draft }: { question: Question; draft: QuestionDraft }): JSX.Element {
  const sending = useQuestions((s) => s.sending !== null);
  const field = useId();
  const send = (decide: boolean): void => {
    const app = studio();
    void app.questions.answer(question, decide).then((answered) => {
      if (!answered) app.notify(QUESTION_WORDS.noLongerWaits);
      else if (!answered.delivered) app.notify(QUESTION_WORDS.undelivered);
    }, notifyProblem(app.notify));
  };
  return (
    <form
      className="question-form"
      onSubmit={(event) => {
        event.preventDefault();
        send(false);
      }}
    >
      <label className="question-label" htmlFor={field}>
        {QUESTION_WORDS.own}
      </label>
      <Textarea
        id={field}
        data-question-own=""
        className="min-h-20 text-ink"
        placeholder={QUESTION_WORDS.ownHint}
        value={draft.text}
        onChange={(event) => {
          const { value } = event.currentTarget;
          studio().questions.setState((state) => textWritten(state, question.id, value), true);
        }}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="default" data-question-send="" busy={sending} disabled={!answers(draft)}>
          {sending ? QUESTION_WORDS.sending : QUESTION_WORDS.send}
        </Button>
        <Button type="button" variant="ghost" data-question-decide="" disabled={sending} onClick={() => send(true)}>
          {QUESTION_WORDS.decide}
        </Button>
      </div>
    </form>
  );
}

/** How a closed question ended. */
function ClosedAnswer({ question }: { question: Question }): JSX.Element {
  if (question.state === QuestionState.Withdrawn) return <p className="text-ink-2">{QUESTION_WORDS.withdrawn}</p>;
  return (
    <>
      {question.answer?.text && (
        <div>
          <p className="question-label">{QUESTION_WORDS.yourAnswer}</p>
          <p className="question-text">{question.answer.text}</p>
        </div>
      )}
      {question.answer?.decide && <p className="text-ink-2">{QUESTION_WORDS.decided}</p>}
    </>
  );
}

/** What the question is, whose, and the task it holds. */
function Opening({ question, game, onOpenChat }: DetailProps): JSX.Element {
  const { threadId } = question;
  return (
    <header>
      <p className="question-meta">
        <span>{game}</span>
        <span>{askerWords(question)}</span>
        <span>{relativeTime(question.askedAt)}</span>
        {threadId && onOpenChat && (
          <button type="button" className="question-chat" data-question-chat="" onClick={() => onOpenChat(threadId)}>
            {QUESTION_WORDS.openChat}
          </button>
        )}
      </p>
      <h2 className="question-title">{question.title}</h2>
      {question.text && <p className="question-text">{question.text}</p>}
      {isWaiting(question) && question.task && <p className="question-holds">{holdsWords(question.task)}</p>}
    </header>
  );
}

interface DetailProps {
  question: Question;
  /** The game's title. */
  game: string;
  /** Null when the chat that asked is gone. */
  onOpenChat: ((threadId: string) => void) | null;
}

export function QuestionDetail(props: DetailProps): JSX.Element {
  const { question } = props;
  const draft = useQuestions((s) => draftOf(s, question.id));
  const [viewer, setViewer] = useState<ViewerPlace | null>(null);
  const answer = shownAnswer(question, draft);
  const visuals = question.media.filter(({ kind }) => kind !== QuestionMediaKind.Audio);
  const [first, second] = visuals;
  const open = (media: string, at?: number) => setViewer({ media, ...(at === undefined ? {} : { at }) });
  const mark = (one: QuestionMark) => studio().questions.setState((state) => areaMarked(state, question.id, one), true);
  return (
    <article className="question-detail" data-question={question.id} data-analytics-mask>
      <Opening {...props} />
      <Options question={question} answer={answer} onOpen={open} />
      <OtherMedia question={question} onOpen={open} />
      {first && second && (
        <Button
          className="self-start"
          data-question-compare-open=""
          onClick={() => setViewer({ media: first.id, compare: true })}
        >
          {QUESTION_WORDS.compare}
        </Button>
      )}
      <Marks question={question} answer={answer} onOpen={open} />
      {isWaiting(question) ? <AnswerForm question={question} draft={draft} /> : <ClosedAnswer question={question} />}
      {viewer && (
        <QuestionViewer
          question={question}
          media={visuals}
          marks={answer.marks}
          place={viewer}
          onMark={isWaiting(question) ? mark : null}
          onClose={() => setViewer(null)}
        />
      )}
    </article>
  );
}
