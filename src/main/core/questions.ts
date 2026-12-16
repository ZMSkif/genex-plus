/**
 * The agents' questions to the person (`shared/questions.ts`), kept by the host in its own data so
 * a restart, a compacted session or an agent's edit never loses one or lifts what it holds. An
 * open question holds its task: the host starts no worker on it (`heldFor`) and every turn of the
 * game's chat and lead is told what waits (`news`). The answer goes to the chat that asked as the
 * person's own message; one that could not be sent goes with the game's next turn instead.
 */
import { randomBytes } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { CustomEvent, customEventData } from "../../shared/custom-events.ts";
import { errorMessage } from "../../shared/errors.ts";
import { answerMessage } from "../../shared/questions-tell.ts";
import {
  heldBy,
  type Question,
  type QuestionAnswered,
  type QuestionMedia,
  type QuestionPayload,
  QuestionState,
  readAnswer,
} from "../../shared/questions.ts";
import { UiEvent } from "../../shared/ui-events.ts";
import { AsyncLock, atomicWriteJson, readJsonForUpdate, UnreadableConfig } from "../../substrate/fsx.ts";
import type { StudioCore } from "../studio-core.ts";
import { chatChoice } from "./desktop-assist.ts";
import { keepMedia, type MediaFound } from "./question-media.ts";
import { questionNotice } from "./question-tools-prompts.ts";

const FILE = "questions.json";
const MEDIA_FOLDER = "media";
/** The most questions that wait in one game: more than the person would answer in a sitting. */
export const OPEN_MAX = 30;
/** How many closed questions are kept to look back at, with what they showed. */
const CLOSED_KEPT = 200;
const ID_BYTES = 5;
/** A question's id and a media's, as this service makes them: what an address may name. */
const ID = /^q[0-9a-f]{10}$/;
const MEDIA_ID = /^\d{1,2}\.[a-z0-9]{3,4}$/;

/** What the service needs of the app. */
export interface QuestionDeps {
  root: string;
  /** The person's message to a chat of the game, on the model that chat last used. */
  send(threadId: string, project: string, text: string): Promise<void>;
  /** A question's record in its chat's log. */
  record(threadId: string, event: QuestionRecord, payload: QuestionPayload): Promise<void>;
  /** The window hears that the questions changed. */
  changed(project: string): void;
  log(line: string): void;
  now?(): number;
}

/** The records a question leaves in its chat's log. */
export type QuestionRecord = typeof CustomEvent.QuestionAsked | typeof CustomEvent.QuestionClosed;

/** A question as an agent asks it: all but what the service gives it. */
export type QuestionAsked = Omit<Question, "id" | "askedAt" | "state" | "media" | "answer" | "closedAt" | "told">;

/** The questions' news for a turn: the notice, and the answers it tells. */
export interface QuestionNews {
  notice: string;
  told: string[];
}

/** Asking found this game's list of waiting questions full, or the same question already waiting. */
export type AskResult = { question: Question; already: boolean } | { full: number };

const isOpen = (question: Question): boolean => question.state === QuestionState.Open;
const sameAsk = (a: Pick<Question, "title" | "task">, b: Pick<Question, "title" | "task">): boolean =>
  a.title === b.title && a.task === b.task;

/** The questions kept on disk: what is still needed of a file this app wrote itself. */
const readQuestions = (stored: { questions?: unknown } | null): Question[] =>
  Array.isArray(stored?.questions) ? (stored.questions as Question[]).filter(({ id }) => ID.test(id)) : [];

export class QuestionService {
  readonly #deps: QuestionDeps;
  readonly #lock = new AsyncLock();
  #questions: Question[] | null = null;

  constructor(deps: QuestionDeps) {
    this.#deps = deps;
  }

  /** Every question kept, the newest first. */
  async all(): Promise<Question[]> {
    return [...(await this.#read())].reverse();
  }

  /** The questions of a game still waiting, the oldest first. */
  async open(project: string): Promise<Question[]> {
    return (await this.#read()).filter((question) => question.project === project && isOpen(question));
  }

  /** The open question that holds this piece of work, or null: what the host asks before a worker starts. */
  async heldFor(project: string, work: { title: string; task: string }): Promise<Question | null> {
    return (await this.open(project)).find((question) => heldBy(question, work)) ?? null;
  }

  /** Keep a question with Genex's own copies of what it shows; the same one asked again is the one that waits. */
  async ask(asked: QuestionAsked, files: readonly MediaFound[], mediaFor: MediaFor): Promise<AskResult> {
    const result = await this.#change(async (questions): Promise<AskResult> => {
      const waiting = questions.filter((question) => question.project === asked.project && isOpen(question));
      const already = waiting.find((question) => sameAsk(question, asked));
      if (already) return { question: already, already: true };
      if (waiting.length >= OPEN_MAX) return { full: waiting.length };
      const id = `q${randomBytes(ID_BYTES).toString("hex")}`;
      const media = await this.#keep(id, files);
      const question: Question = {
        ...asked,
        options: mediaFor(media),
        id,
        askedAt: this.#time(),
        media,
        state: QuestionState.Open,
      };
      questions.push(question);
      return { question, already: false };
    });
    if ("question" in result && !result.already) await this.#announce(CustomEvent.QuestionAsked, result.question);
    return result;
  }

  /** An agent takes back one of its game's open questions; null when none has that id. */
  async withdraw(project: string, id: string): Promise<Question | null> {
    const question = await this.#change(async (questions) => {
      const found = questions.find((one) => one.id === id && one.project === project && isOpen(one));
      if (!found) return null;
      found.state = QuestionState.Withdrawn;
      found.closedAt = this.#time();
      return { ...found };
    });
    if (question) await this.#announce(CustomEvent.QuestionClosed, question);
    return question;
  }

  /**
   * The person's answer: kept first, then sent as their message to the chat that asked. One that
   * could not be sent (the agents are down, the chat is gone) stays untold and goes with the
   * game's next turn. Null for an answer that says nothing, or a question that no longer waits.
   */
  async answer(id: unknown, value: unknown): Promise<QuestionAnswered | null> {
    const question = await this.#change(async (questions) => {
      const found = questions.find((one) => one.id === id && isOpen(one));
      const answer = found ? readAnswer(value, found) : null;
      if (!found || !answer) return null;
      // Told before it leaves: a turn starting beside this send would otherwise tell it again.
      Object.assign(found, { answer, state: QuestionState.Answered, closedAt: this.#time(), told: true });
      return { ...found };
    });
    if (!question?.answer) return null;
    await this.#announce(CustomEvent.QuestionClosed, question);
    const delivered = await this.#deliver(question, answerMessage(question, question.answer));
    return { question: { ...question, told: delivered }, delivered };
  }

  /** What a turn of the game's chat or lead starts with: the questions that wait, and answers no message carried. */
  async news(project: string): Promise<QuestionNews> {
    const own = (await this.#read()).filter((question) => question.project === project);
    const untold = own.filter((question) => question.state === QuestionState.Answered && question.told === false);
    return { notice: questionNotice(own.filter(isOpen), untold), told: untold.map(({ id }) => id) };
  }

  /** The answers a turn's notice carried are told. */
  async markTold(ids: readonly string[]): Promise<void> {
    if (ids.length) await this.#setTold(ids, true);
  }

  /** The file a window's request names, or null: only a kept question's own media answers. */
  async mediaFile(question: string, media: string): Promise<string | null> {
    if (!ID.test(question) || !MEDIA_ID.test(media)) return null;
    const kept = (await this.#read()).find(({ id }) => id === question);
    return kept?.media.some(({ id }) => id === media) ? path.join(this.#mediaRoot(), question, media) : null;
  }

  async #deliver(question: Question, text: string): Promise<boolean> {
    try {
      if (!question.threadId) throw new Error("the question has no chat");
      await this.#deps.send(question.threadId, question.project, text);
      return true;
    } catch (error) {
      this.#deps.log(`[core] answer to ${question.id} not sent, it goes with the next turn: ${errorMessage(error)}`);
      await this.#setTold([question.id], false);
      return false;
    }
  }

  #setTold(ids: readonly string[], told: boolean): Promise<void> {
    return this.#change(async (questions) => {
      for (const question of questions) if (ids.includes(question.id)) question.told = told;
    });
  }

  async #announce(event: QuestionRecord, { id, project, title, threadId }: Question): Promise<void> {
    this.#deps.changed(project);
    if (!threadId) return;
    await this.#deps
      .record(threadId, event, { id, project, title })
      .catch((error: unknown) => this.#deps.log(`[core] question ${id} not recorded: ${errorMessage(error)}`));
  }

  async #keep(id: string, files: readonly MediaFound[]): Promise<QuestionMedia[]> {
    await mkdir(this.#mediaRoot(), { recursive: true });
    return keepMedia(this.#mediaRoot(), id, files);
  }

  #mediaRoot(): string {
    return path.join(this.#deps.root, MEDIA_FOLDER);
  }

  #time(): string {
    return new Date((this.#deps.now ?? Date.now)()).toISOString();
  }

  async #read(): Promise<Question[]> {
    this.#questions ??= readQuestions(await this.#load());
    return this.#questions;
  }

  /** The kept file; one that does not parse is set aside, so a damaged file never stops every worker. */
  async #load(): Promise<{ questions?: unknown } | null> {
    const file = path.join(this.#deps.root, FILE);
    try {
      return await readJsonForUpdate(file);
    } catch (error) {
      if (!(error instanceof UnreadableConfig)) throw error;
      this.#deps.log(`[core] the questions could not be read and were set aside: ${errorMessage(error)}`);
      await rename(file, `${file}.unreadable`);
      return null;
    }
  }

  /** One change at a time, on a copy: what the disk refused is not what the next read says. */
  #change<T>(change: (questions: Question[]) => Promise<T>): Promise<T> {
    return this.#lock.run(async () => {
      const draft = structuredClone(await this.#read());
      const result = await change(draft);
      const { kept, dropped } = withinKept(draft);
      await mkdir(this.#deps.root, { recursive: true });
      await atomicWriteJson(path.join(this.#deps.root, FILE), { version: 1, questions: kept });
      this.#questions = kept;
      for (const { id } of dropped)
        await rm(path.join(this.#mediaRoot(), id), { recursive: true, force: true }).catch(() => {});
      return result;
    });
  }
}

/** Gives each option the media kept for it, once their ids are known. */
export type MediaFor = (media: readonly QuestionMedia[]) => Question["options"];

/** The open questions and answers still to tell, and the newest of the closed ones. */
function withinKept(questions: readonly Question[]): { kept: Question[]; dropped: Question[] } {
  const closed = questions.filter((question) => !isOpen(question) && question.told !== false);
  const dropped = closed.slice(0, Math.max(0, closed.length - CLOSED_KEPT));
  return { kept: questions.filter((question) => !dropped.includes(question)), dropped };
}

/** The core's side of the questions: the person's message on the chat's last model, the chat's log and the window. */
export function coreQuestions(core: StudioCore): QuestionService {
  return new QuestionService({
    root: core.layout.questions,
    send: async (threadId, project, text) => {
      const choice = await chatChoice(core, threadId);
      await core.sendUserMessage(text, { thread: threadId, project, ...choice });
    },
    record: async (threadId, event, payload) => {
      await core.append([customEventData(event, { ...payload })], threadId);
    },
    changed: (project) => core.emit(UiEvent.QuestionsChanged, { project }),
    log: (line) => core.options.onLog?.(line, "stderr"),
  });
}
