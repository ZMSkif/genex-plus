/**
 * The question tools (`question_ask`, `question_list`, `question_withdraw`) as a session gets
 * them: who is handed them, how a call's lines become a question, and the hold the host puts on a
 * worker started for a task that waits for an answer.
 */
import { errorMessage } from "../../shared/errors.ts";
import type { LiveToolResult, LiveToolSpec } from "../../shared/engine-requests.ts";
import { QuestionAsker, type QuestionOption } from "../../shared/questions.ts";
import { WorkerTool } from "../../shared/workers.ts";
import type { StudioCore } from "../studio-core.ts";
import { ProjectToolSeat } from "./project-tools.ts";
import { findMedia, type MediaAsked, type MediaFound, MediaRefused } from "./question-media.ts";
import { QUESTION_ANSWER, QUESTION_TOOLS, QuestionTool } from "./question-tools-prompts.ts";

const TITLE_MAX = 200;
const TEXT_MAX = 4000;
const TASK_MAX = 200;
const OPTIONS_MAX = 12;
const OPTION_MAX = 200;
const FILES_MAX = 16;

/** Whose questions a session's are: its game and chat, where its files are, and who it is. */
export interface QuestionCaller {
  project: string;
  threadId: string | null;
  asker: QuestionAsker;
  worker?: string;
  /** The session's own folder: a worker's copy, a lead's, else the game's. */
  folder: string;
}

/** Who asks from each seat; a seat with none is handed no question tool (a reviewer only reads). */
export const ASKER_OF: Partial<Record<ProjectToolSeat, QuestionAsker>> = {
  [ProjectToolSeat.Chat]: QuestionAsker.Chat,
  [ProjectToolSeat.Lead]: QuestionAsker.Lead,
  [ProjectToolSeat.Worker]: QuestionAsker.Worker,
};

/** The question tools a seat is handed. */
export const questionToolsFor = (seat: ProjectToolSeat): LiveToolSpec[] => (ASKER_OF[seat] ? QUESTION_TOOLS : []);

const said = (value: unknown, most: number): string => (typeof value === "string" ? value.trim().slice(0, most) : "");
const linesOf = (value: unknown): string[][] =>
  (typeof value === "string" ? value : "")
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => line.split("|").map((part) => part.trim()));
const refusal = (text: string): LiveToolResult => ({ text, isError: true });

/** One option line, and the file that shows it. */
interface OptionAsked {
  label: string;
  description: string;
  file: string;
}

const optionsOf = (value: unknown): OptionAsked[] =>
  linesOf(value)
    .map(([label = "", description = "", file = ""]) => ({
      label: label.replace(/^[-*]\s+/, "").slice(0, OPTION_MAX),
      description: description.slice(0, OPTION_MAX),
      file,
    }))
    .filter(({ label }) => label)
    .slice(0, OPTIONS_MAX);

const mediaOf = (value: unknown): MediaAsked[] => linesOf(value).map(([file = "", label = ""]) => ({ file, label }));

/** Answer a question tool's call. */
export async function callQuestionTool(
  core: StudioCore,
  name: string,
  args: Record<string, unknown>,
  caller: QuestionCaller,
): Promise<LiveToolResult> {
  try {
    if (name === QuestionTool.Ask) return await ask(core, args, caller);
    if (name === QuestionTool.List) return QUESTION_ANSWER.open(await core.questions.open(caller.project));
    const id = said(args.id, TITLE_MAX);
    const question = await core.questions.withdraw(caller.project, id);
    return question ? QUESTION_ANSWER.withdrawn(question) : refusal(QUESTION_ANSWER.unknown(id));
  } catch (error) {
    return refusal(error instanceof MediaRefused ? error.message : QUESTION_ANSWER.failed(errorMessage(error)));
  }
}

async function ask(core: StudioCore, args: Record<string, unknown>, caller: QuestionCaller): Promise<LiveToolResult> {
  const title = said(args.title, TITLE_MAX);
  const task = said(args.task, TASK_MAX);
  if (!title) return refusal(QUESTION_ANSWER.missing("title"));
  if (!task) return refusal(QUESTION_ANSWER.missing("task"));
  const options = optionsOf(args.options);
  const shown = options.filter(({ file }) => file).map(({ file, label }) => ({ file, label }));
  const asked = [...shown, ...mediaOf(args.media)];
  if (asked.length > FILES_MAX) return refusal(QUESTION_ANSWER.tooManyFiles(FILES_MAX));
  const folders = { own: caller.folder, game: core.games.dirFor(caller.project) };
  const files: MediaFound[] = [];
  for (const one of asked) files.push(await findMedia(one, folders));
  const { folder: _folder, ...who } = caller;
  const result = await core.questions.ask(
    {
      ...who,
      title,
      task,
      text: said(args.question, TEXT_MAX),
      multiple: /^(?:yes|true)$/i.test(String(args.multiple)),
      options: [],
    },
    files,
    (media) => {
      // The options' files come first, in the options' order.
      const own = media.map(({ id }) => id);
      return options.map((option, index): QuestionOption => {
        const file = option.file ? own.shift() : undefined;
        const { label, description } = option;
        return {
          id: String(index + 1),
          label,
          ...(description ? { description } : {}),
          ...(file ? { media: file } : {}),
        };
      });
    },
  );
  if ("full" in result) return refusal(QUESTION_ANSWER.tooMany(result.full));
  return result.already ? QUESTION_ANSWER.already(result.question) : QUESTION_ANSWER.asked(result.question);
}

/** What the host answers a worker's start on a task that waits for the person; null lets it start. */
export async function heldForAnswer(
  core: StudioCore,
  project: string,
  name: string,
  args: Record<string, unknown>,
): Promise<string | null> {
  if (name !== WorkerTool.Start) return null;
  const words = (value: unknown): string => (typeof value === "string" ? value : "");
  const held = await core.questions.heldFor(project, { title: words(args.title), task: words(args.task) });
  return held ? QUESTION_ANSWER.held(held) : null;
}
