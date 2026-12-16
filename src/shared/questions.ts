/**
 * The questions agents leave for the person, on the Questions page: what one asks, the pictures,
 * videos and sounds it shows, and the person's answer (choices, their own words, areas marked on
 * what it shows). A question holds the task it is about until it is answered
 * (`main/core/questions.ts`); every other task goes on.
 */
import { taskNamesIn } from "./task-names.ts";

/** The scheme the window loads a question's media by: `genex-question://<question id>/<media id>`. */
export const QUESTION_SCHEME = "genex-question";

/** Where a question stands. Persisted: never rename a value. */
export const QuestionState = {
  /** Waiting for the person; it holds its task. */
  Open: "open",
  Answered: "answered",
  /** The agent took it back: it found the answer itself, or the task is gone. */
  Withdrawn: "withdrawn",
} as const;
export type QuestionState = (typeof QuestionState)[keyof typeof QuestionState];

/** Who asked. Persisted: never rename a value. */
export const QuestionAsker = { Chat: "chat", Lead: "lead", Worker: "worker" } as const;
export type QuestionAsker = (typeof QuestionAsker)[keyof typeof QuestionAsker];

/** What a question can show. Persisted: never rename a value. */
export const QuestionMediaKind = { Image: "image", Video: "video", Audio: "audio" } as const;
export type QuestionMediaKind = (typeof QuestionMediaKind)[keyof typeof QuestionMediaKind];

/** The files a question can show, by extension: what the window plays them as. */
export const QUESTION_MEDIA_TYPES: Readonly<Record<string, { kind: QuestionMediaKind; type: string }>> = {
  ".png": { kind: QuestionMediaKind.Image, type: "image/png" },
  ".jpg": { kind: QuestionMediaKind.Image, type: "image/jpeg" },
  ".jpeg": { kind: QuestionMediaKind.Image, type: "image/jpeg" },
  ".webp": { kind: QuestionMediaKind.Image, type: "image/webp" },
  ".gif": { kind: QuestionMediaKind.Image, type: "image/gif" },
  ".mp4": { kind: QuestionMediaKind.Video, type: "video/mp4" },
  ".webm": { kind: QuestionMediaKind.Video, type: "video/webm" },
  ".mp3": { kind: QuestionMediaKind.Audio, type: "audio/mpeg" },
  ".ogg": { kind: QuestionMediaKind.Audio, type: "audio/ogg" },
  ".wav": { kind: QuestionMediaKind.Audio, type: "audio/wav" },
};

/** One picture, video or sound a question shows: Genex's own copy of it, under the question. */
export interface QuestionMedia {
  /** The copy's file name, `1.png`; what an option and a mark name it by. */
  id: string;
  kind: QuestionMediaKind;
  /** What the person reads under it. */
  label: string;
  /** The file as the agent named it, so the answer can name it back. */
  file: string;
}

/** One answer the person can pick. */
export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
  /** What it looks or sounds like: the id of one of the question's media. */
  media?: string;
}

/** An area of a picture, or of a video's frame, as shares of its width and height. */
export interface QuestionArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the person says about an area, of a picture or of a video at a moment. */
export interface QuestionMark {
  media: string;
  area: QuestionArea;
  /** The moment of a video, in seconds. */
  at?: number;
  text: string;
}

/** The person's answer: any of choices, their own words and marks, or leaving it to the agent. */
export interface QuestionAnswer {
  options: string[];
  text: string;
  marks: QuestionMark[];
  /** The person leaves the decision to the agent. */
  decide: boolean;
}

/** A question, as Genex keeps it and the Questions page shows it. */
export interface Question {
  id: string;
  project: string;
  /** The chat the answer goes to; null when the host knows none. */
  threadId: string | null;
  asker: QuestionAsker;
  /** The worker that asked, by its title. */
  worker?: string;
  askedAt: string;
  title: string;
  text: string;
  /** The task it holds, as the agent named it: "#42 MENU-7 Main menu". */
  task: string;
  options: QuestionOption[];
  /** More than one option can be picked. */
  multiple: boolean;
  media: QuestionMedia[];
  state: QuestionState;
  answer?: QuestionAnswer;
  /** When it was answered or taken back. */
  closedAt?: string;
  /** The agent has been sent the answer, or its message carries it. */
  told?: boolean;
}

/** What answering did: the answer is kept either way; undelivered, it goes with the agent's next turn. */
export interface QuestionAnswered {
  question: Question;
  delivered: boolean;
}

/** The payload of a question's records in its chat's log: asked, and answered or taken back. */
export interface QuestionPayload {
  id: string;
  project: string;
  title: string;
}

/** The longest words of an answer, and the most areas one carries. */
export const ANSWER_TEXT_MAX = 8000;
export const ANSWER_MARKS_MAX = 40;
/** The smallest side of an area, as a share: a press without a drag marks nothing. */
export const AREA_MIN = 0.01;

/** Where the window loads a question's media from. */
export const questionMediaUrl = (question: string, media: string): string =>
  `${QUESTION_SCHEME}://${question}/${encodeURIComponent(media)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const words = (value: unknown): string => (typeof value === "string" ? value.trim().slice(0, ANSWER_TEXT_MAX) : "");
const share = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;

/** An area kept within its picture; null for one that is not an area or is too small to be meant. */
export function readArea(value: unknown): QuestionArea | null {
  if (!isRecord(value)) return null;
  const [x, y, width, height] = [value.x, value.y, value.width, value.height].map(share);
  if (x === null || y === null || width === null || height === null) return null;
  if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
  const area = { x, y, width: Math.min(width, 1 - x), height: Math.min(height, 1 - y) };
  return area.width >= AREA_MIN && area.height >= AREA_MIN ? area : null;
}

function readMark(value: unknown, media: readonly QuestionMedia[]): QuestionMark[] {
  if (!isRecord(value)) return [];
  const shown = media.find(({ id }) => id === value.media);
  const area = readArea(value.area);
  const text = words(value.text);
  if (!shown || shown.kind === QuestionMediaKind.Audio || !area || !text) return [];
  const timed = shown.kind === QuestionMediaKind.Video && typeof value.at === "number" && value.at >= 0;
  return [{ media: shown.id, area, ...(timed ? { at: Number(value.at) } : {}), text }];
}

/**
 * An answer from the window as Genex keeps it: only the question's own options (one, unless it
 * takes several), only marks on what it shows. One left to the agent keeps the words and the marks
 * but no pick, which would say the opposite. Null when nothing is left that answers it.
 */
export function readAnswer(
  value: unknown,
  question: Pick<Question, "options" | "multiple" | "media">,
): QuestionAnswer | null {
  if (!isRecord(value)) return null;
  const asked = Array.isArray(value.options) ? value.options : [];
  const picked = question.options.map(({ id }) => id).filter((id) => asked.includes(id));
  const decide = value.decide === true;
  const most = question.multiple ? picked.length : 1;
  const options = decide ? [] : picked.slice(0, most);
  const marks = (Array.isArray(value.marks) ? value.marks : [])
    .flatMap((mark) => readMark(mark, question.media))
    .slice(0, ANSWER_MARKS_MAX);
  const text = words(value.text);
  return options.length || text || marks.length || decide ? { options, text, marks, decide } : null;
}

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Whether work named `title` with the brief `task` is the work a question holds. The names in its
 * title decide; a title that names no task leaves it to the brief. Work titled exactly as the
 * held task, or as the worker that asked, is that work too.
 */
export function heldBy(question: Pick<Question, "task" | "worker">, work: { title: string; task: string }): boolean {
  if (work.title.trim() && (same(work.title, question.task) || same(work.title, question.worker ?? ""))) return true;
  const held = taskNamesIn(question.task);
  const titled = taskNamesIn(work.title);
  const named = titled.length ? titled : taskNamesIn(work.task);
  return named.some((name) => held.includes(name));
}
