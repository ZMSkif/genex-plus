/** What the question tools say to a model: their descriptions and answers (`question-tools.ts`). Model-facing text. */
import type { LiveToolSpec } from "../../shared/engine-requests.ts";
import { answerMessage } from "../../shared/questions-tell.ts";
import type { Question } from "../../shared/questions.ts";

/** The question tools by the names the agents call. Persisted in transcripts: never rename a value. */
export const QuestionTool = {
  Ask: "question_ask",
  List: "question_list",
  Withdraw: "question_withdraw",
} as const;
export type QuestionTool = (typeof QuestionTool)[keyof typeof QuestionTool];

/** One string property: the flat schema both engine bridges carry. */
const text = (description: string) => ({ type: "string", description });

/** The question tools. */
export const QUESTION_TOOLS: LiveToolSpec[] = [
  {
    name: QuestionTool.Ask,
    description:
      "Leave the person a question about one task on Genex's Questions page, where they answer when they can: they pick options, write their own answer, open pictures and videos full screen, compare them and mark areas with comments. The task it names waits for the answer: do nothing tied to it meanwhile, and go on with every other task. Use it when only the person can decide (taste, scope, money, which of several looks), never for what you can find out or safely decide yourself. Ask one thing per question, in the person's language.",
    parameters: {
      type: "object",
      properties: {
        title: text("The question in one short line."),
        question: text("What they need to know to decide, in plain words. Optional when the title says it all."),
        task: text(
          "The task that waits for the answer, with every name it goes by: its number and its code or title, such as #42 MENU-7 Main menu. Genex holds back workers started on it.",
        ),
        options: text(
          "Optional choices, one per line: Label | short description | file. The description and the file may be left out; the file is a picture, video or sound from your folder that shows that choice. They can always write their own answer, so add no Other.",
        ),
        multiple: text('"yes" when several options can be picked together.'),
        media: text(
          "Optional further pictures, videos or sounds to look at, one per line: file | label. Files in your folder: png, jpg, webp, gif, mp4, webm, mp3, ogg, wav.",
        ),
      },
      required: ["title", "task"],
    },
  },
  {
    name: QuestionTool.List,
    description: "The questions of this game still waiting for the person, with the task each one holds.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: QuestionTool.Withdraw,
    description:
      "Take back one of this game's open questions that needs no answer any more: you found it out, or the task is gone. Its task is free again.",
    parameters: { type: "object", properties: { id: text("The question's id.") }, required: ["id"] },
  },
];

const line = (question: Question) =>
  `- ${question.id}: "${question.title}" holds ${question.task || "the work it is about"}`;

/** What the question tools answer, and what the host says of a held task. */
export const QUESTION_ANSWER = {
  asked: (question: Question) =>
    `Question ${question.id} is on the person's Questions page. ${question.task} waits for the answer: do nothing tied to it, start no worker on it and do not guess the answer. Go on with all other work; a worker with nothing else left ends now and says it waits for ${question.id}. The answer arrives as the person's message.`,
  already: (question: Question) =>
    `That question is already waiting as ${question.id}. ${question.task} stays held until the person answers; go on with other work.`,
  open: (questions: readonly Question[]) =>
    questions.length ? ["Waiting for the person:", ...questions.map(line)].join("\n") : "No question is waiting.",
  withdrawn: (question: Question) => `Question ${question.id} is taken back; ${question.task} is free to go on.`,
  unknown: (id: string) => `No open question of this game has the id ${id || "(none)"}. Call ${QuestionTool.List}.`,
  missing: (field: string) => `Give ${field}.`,
  tooMany: (count: number) =>
    `${count} questions already wait for the person in this game. Decide what you can yourself, or take one back with ${QuestionTool.Withdraw}.`,
  badFile: (file: string, why: string) => `Nothing was asked: ${file} cannot be shown (${why}).`,
  notInFolder: "it is not a file of your folder or of the game's",
  notShown: "it is not a png, jpg, webp, gif, mp4, webm, mp3, ogg or wav file",
  tooLarge: (megabytes: number) => `it is larger than ${megabytes} MB`,
  tooManyFiles: (count: number) => `Nothing was asked: a question shows at most ${count} files.`,
  failed: (why: string) => `Genex could not keep the question: ${why}`,
  held: (question: Question) =>
    `Not started: this task waits for the person's answer to question ${question.id}, "${question.title}". Go on with other tasks. If this worker does another task, name that task in its title.`,
} as const;

/** What a chat's or a lead's turn starts with: what still waits, and answers no message carried. */
export function questionNotice(open: readonly Question[], answered: readonly Question[]): string {
  const waiting = open.length
    ? `Questions waiting for the person. Do nothing tied to the tasks they hold, and start no worker on them; go on with everything else:\n${open.map(line).join("\n")}`
    : "";
  const told = answered.flatMap((question) => (question.answer ? [answerMessage(question, question.answer)] : []));
  const news = told.length ? `The person answered these questions; their tasks can go on:\n\n${told.join("\n\n")}` : "";
  return [waiting, news].filter(Boolean).join("\n\n");
}
