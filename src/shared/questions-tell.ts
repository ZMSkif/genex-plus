/**
 * The person's answer to a question in words: the message Genex sends in their name to the chat
 * that asked, naming what they picked, what they wrote and each area they marked, by the file the
 * agent can open and where on it the area is.
 */
import { formatList, t } from "./i18n.ts";
import { type Question, type QuestionAnswer, type QuestionMark, QuestionMediaKind } from "./questions.ts";

const PERCENT = 100;
const SECONDS_PER_MINUTE = 60;

const percent = (share: number): number => Math.round(share * PERCENT);

/** A moment of a video: `1:07.5`. */
export function momentWords(seconds: number): string {
  const tenths = Math.round(seconds * 10) / 10;
  const minutes = Math.floor(tenths / SECONDS_PER_MINUTE);
  const rest = (tenths - minutes * SECONDS_PER_MINUTE).toFixed(1);
  return `${minutes}:${rest.padStart(4, "0")}`;
}

/** A text on one line: its own breaks would read as further lines of the list. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function markLine(mark: QuestionMark, question: Question): string {
  const media = question.media.find(({ id }) => id === mark.media);
  const { x, y, width, height } = mark.area;
  const where = {
    label: media?.label ?? mark.media,
    file: media?.file ?? mark.media,
    left: percent(x),
    right: percent(x + width),
    top: percent(y),
    bottom: percent(y + height),
    text: oneLine(mark.text),
  };
  return media?.kind === QuestionMediaKind.Video && mark.at !== undefined
    ? t("{label} ({file}) at {time}, the area {left}–{right}% across and {top}–{bottom}% down: {text}", {
        ...where,
        time: momentWords(mark.at),
      })
    : t("{label} ({file}), the area {left}–{right}% across and {top}–{bottom}% down: {text}", where);
}

/** The answer as the person's own message. */
export function answerMessage(question: Question, answer: QuestionAnswer): string {
  const picked = question.options.filter(({ id }) => answer.options.includes(id)).map(({ label }) => label);
  const opening = question.task
    ? t("My answer to your question “{title}” ({task}):", { title: question.title, task: question.task })
    : t("My answer to your question “{title}”:", { title: question.title });
  const lines = [
    ...(picked.length ? [t("I choose: {options}", { options: formatList(picked) })] : []),
    ...(answer.text ? [answer.text] : []),
    ...answer.marks.map((mark) => markLine(mark, question)),
    ...(answer.decide ? [t("Decide this yourself and go on.")] : []),
  ];
  return [opening, ...lines.map((line) => `- ${line}`)].join("\n");
}
