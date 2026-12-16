/**
 * The agents' questions as the Questions page and its sidebar row show them: main's list, read once
 * the studio is up and again whenever a question changes or a game comes or goes; the one on show;
 * and what the person has picked, written and marked so far, kept across a relaunch until it is
 * sent. Pure actions; the store's commands call `StudioApi`.
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import {
  type Question,
  type QuestionAnswer,
  type QuestionAnswered,
  type QuestionMark,
  QuestionState,
} from "../../shared/questions.ts";
import type { StudioApi } from "../../shared/studio-api.ts";
import { type KeyValueStorage, readJson, STORAGE_KEYS, writeJson } from "../storage.ts";

/** An answer being made: nothing of it is sent yet. */
export type QuestionDraft = Omit<QuestionAnswer, "decide">;

export interface QuestionsState {
  /** Null until the first read. */
  list: readonly Question[] | null;
  failed: boolean;
  /** The question on show, as the person or a notice chose it; null shows the first that waits. */
  chosen: string | null;
  drafts: Readonly<Record<string, QuestionDraft>>;
  /** The question whose answer is on its way. */
  sending: string | null;
}

const NO_DRAFT: QuestionDraft = { options: [], text: "", marks: [] };

export const isWaiting = (question: Question): boolean => question.state === QuestionState.Open;

/** How many questions wait for the person. */
export const waitingCount = (state: QuestionsState): number => (state.list ?? []).filter(isWaiting).length;

/** The questions that wait, oldest first, then the closed ones, newest first. */
export function listed(all: QuestionsState["list"]): { waiting: Question[]; closed: Question[] } {
  const list = all ?? [];
  return { waiting: list.filter(isWaiting).reverse(), closed: list.filter((question) => !isWaiting(question)) };
}

/** The question on show: the chosen one while it is kept, else the first that waits, else the newest closed. */
export function shownQuestion(state: QuestionsState): Question | null {
  const { waiting, closed } = listed(state.list);
  return (state.list ?? []).find(({ id }) => id === state.chosen) ?? waiting[0] ?? closed[0] ?? null;
}

export const draftOf = (state: QuestionsState, id: string): QuestionDraft => state.drafts[id] ?? NO_DRAFT;

/** Whether a draft says anything that can be sent. */
export const answers = (draft: QuestionDraft): boolean =>
  draft.options.length > 0 || draft.marks.length > 0 || draft.text.trim() !== "";

/** Main's list arrived; drafts of questions that no longer wait go. */
export function questionsLoaded(state: QuestionsState, list: readonly Question[]): QuestionsState {
  const waiting = new Set(list.filter(isWaiting).map(({ id }) => id));
  const drafts = Object.fromEntries(Object.entries(state.drafts).filter(([id]) => waiting.has(id)));
  return { ...state, list, failed: false, drafts };
}

export const questionChosen = (state: QuestionsState, id: string | null): QuestionsState => ({ ...state, chosen: id });

function drafted(state: QuestionsState, id: string, change: Partial<QuestionDraft>): QuestionsState {
  return { ...state, drafts: { ...state.drafts, [id]: { ...draftOf(state, id), ...change } } };
}

/** An option pressed: on or off, and alone unless the question takes several. */
export function optionPressed(state: QuestionsState, question: Question, option: string): QuestionsState {
  const { options } = draftOf(state, question.id);
  if (options.includes(option)) return drafted(state, question.id, { options: options.filter((id) => id !== option) });
  return drafted(state, question.id, { options: question.multiple ? [...options, option] : [option] });
}

export const textWritten = (state: QuestionsState, id: string, text: string): QuestionsState =>
  drafted(state, id, { text });

export const areaMarked = (state: QuestionsState, id: string, mark: QuestionMark): QuestionsState =>
  drafted(state, id, { marks: [...draftOf(state, id).marks, mark] });

export const markRemoved = (state: QuestionsState, id: string, index: number): QuestionsState =>
  drafted(state, id, { marks: draftOf(state, id).marks.filter((_, at) => at !== index) });

export interface QuestionsStore extends StoreApi<QuestionsState> {
  /** Read the list again; reads asked for while one runs become one more read after it. */
  refresh(): Promise<void>;
  /** Send the draft of a question, or leave the decision to the agent; null when it no longer waits. */
  answer(question: Question, decide: boolean): Promise<QuestionAnswered | null>;
}

const readDrafts = (storage: KeyValueStorage | null): Record<string, QuestionDraft> => {
  const kept = readJson<unknown>(STORAGE_KEYS.questionDrafts, null, storage);
  return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as Record<string, QuestionDraft>) : {};
};

/** The questions store over `api`. */
export function createQuestionsStore(
  api: Pick<StudioApi, "questions" | "answerQuestion">,
  storage: KeyValueStorage | null,
): QuestionsStore {
  const store = createStore<QuestionsState>()(() => ({
    list: null,
    failed: false,
    chosen: null,
    drafts: readDrafts(storage),
    sending: null,
  }));
  store.subscribe((state, before) => {
    if (state.drafts !== before.drafts) writeJson(STORAGE_KEYS.questionDrafts, state.drafts, storage);
  });
  const reading: { now: Promise<void> | null; again: boolean } = { now: null, again: false };
  const read = async (): Promise<void> => {
    do {
      reading.again = false;
      const list = await api.questions().catch(() => null);
      store.setState((state) => (list ? questionsLoaded(state, list) : { ...state, failed: true }), true);
    } while (reading.again);
  };
  const refresh = (): Promise<void> => {
    if (reading.now) {
      reading.again = true;
      return reading.now;
    }
    reading.now = read().finally(() => {
      reading.now = null;
    });
    return reading.now;
  };
  return Object.assign(store, {
    refresh,
    async answer(question: Question, decide: boolean): Promise<QuestionAnswered | null> {
      if (store.getState().sending) return null;
      store.setState({ sending: question.id });
      try {
        const answered = await api.answerQuestion(question.id, { ...draftOf(store.getState(), question.id), decide });
        // The next that waits comes up in its place.
        if (answered) store.setState((state) => questionChosen(state, null), true);
        return answered;
      } finally {
        store.setState({ sending: null });
        await refresh();
      }
    },
  });
}
