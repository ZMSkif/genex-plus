/**
 * The Questions page's own state: which question is on show, the answer being made (one option or
 * several, words, marked areas) and what leaves with it; the bell's row for a question; and an area
 * drawn on a picture as shares of it.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyEvents, EMPTY_NOTICES, noticeDestination, waitingNotices } from "../../src/renderer/notifications.ts";
import { areaBetween, showsAt } from "../../src/renderer/panels/questions/mark-geometry.ts";
import {
  answers,
  areaMarked,
  createQuestionsStore,
  draftOf,
  listed,
  markRemoved,
  optionPressed,
  questionChosen,
  shownQuestion,
  textWritten,
  waitingCount,
} from "../../src/renderer/state/questions.ts";
import { CustomEvent, customEventData } from "../../src/shared/custom-events.ts";
import { type EventData, EventKind, type EventEnvelope } from "../../src/shared/event-log.ts";
import { type Question, type QuestionAnswer, QuestionAsker, QuestionState } from "../../src/shared/questions.ts";

const question = (id: string, over: Partial<Question> = {}): Question => ({
  id,
  project: "bees",
  threadId: "t1",
  asker: QuestionAsker.Chat,
  askedAt: "2026-12-16T10:00:00.000Z",
  title: `Question ${id}`,
  text: "",
  task: "#42",
  options: [
    { id: "1", label: "Dark" },
    { id: "2", label: "Light" },
  ],
  multiple: false,
  media: [],
  state: QuestionState.Open,
  ...over,
});
const MARK = { media: "1.png", area: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, text: "Too dark" };

/** A window's storage, kept across two stores as across a relaunch. */
const memory = () => {
  const kept = new Map<string, string>();
  return {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
};

/** A store over main's list, the newest first as main hands it, and the answers main was given. */
function rig(first: Question[], storage = memory()) {
  const main = { list: first, delivered: true };
  const sent: { id: string; answer: QuestionAnswer }[] = [];
  const store = createQuestionsStore(
    {
      questions: async () => main.list,
      answerQuestion: async (id, answer) => {
        const found = main.list.find((one) => one.id === id && one.state === QuestionState.Open);
        if (!found) return null;
        sent.push({ id, answer });
        const closed = { ...found, state: QuestionState.Answered, answer };
        main.list = main.list.map((one) => (one.id === id ? closed : one));
        return { question: closed, delivered: main.delivered };
      },
    },
    storage,
  );
  return { store, main, sent, storage };
}

describe("the question on show", () => {
  it("is the one waiting longest until another is chosen", async () => {
    const { store } = rig([question("c"), question("b"), question("a"), question("z", { state: "withdrawn" })]);
    await store.refresh();
    assert.equal(waitingCount(store.getState()), 3);
    const { waiting, closed } = listed(store.getState().list);
    assert.deepEqual(
      [waiting, closed].map((group) => group.map(({ id }) => id).join("")),
      ["abc", "z"],
    );
    assert.equal(shownQuestion(store.getState())?.id, "a");
    store.setState((state) => questionChosen(state, "c"), true);
    assert.equal(shownQuestion(store.getState())?.id, "c");
    store.setState((state) => questionChosen(state, "gone"), true);
    assert.equal(shownQuestion(store.getState())?.id, "a");
  });

  it("says it could not be read, and keeps what it had", async () => {
    const { store, main } = rig([question("a")]);
    await store.refresh();
    Object.defineProperty(main, "list", {
      get: () => {
        throw new Error("no main");
      },
    });
    await store.refresh();
    assert.equal(store.getState().failed, true);
    assert.equal(store.getState().list?.length, 1);
  });
});

describe("the answer being made", () => {
  it("holds one option, or several where the question takes several", () => {
    const { store } = rig([]);
    const press = (of: Question, option: string) => {
      store.setState((state) => optionPressed(state, of, option), true);
      return draftOf(store.getState(), of.id).options.join();
    };
    const [one, many] = [question("a"), question("b", { multiple: true })];
    assert.deepEqual([press(one, "1"), press(one, "2"), press(one, "2")], ["1", "2", ""]);
    assert.deepEqual([press(many, "1"), press(many, "2"), press(many, "1")], ["1", "1,2", "2"]);
  });

  it("can be sent once it says anything: an option, words or an area", () => {
    const { store } = rig([]);
    const draft = () => draftOf(store.getState(), "a");
    assert.equal(answers(draft()), false);
    store.setState((state) => textWritten(state, "a", "  \n"), true);
    assert.equal(answers(draft()), false);
    store.setState((state) => areaMarked(areaMarked(state, "a", MARK), "a", { ...MARK, text: "And here" }), true);
    assert.equal(answers(draft()), true);
    store.setState((state) => markRemoved(state, "a", 0), true);
    assert.deepEqual(
      draft().marks.map(({ text }) => text),
      ["And here"],
    );
  });

  it("outlives a relaunch, and goes once its question is closed", async () => {
    const { store, storage } = rig([question("a")]);
    store.setState((state) => textWritten(state, "a", "Dark, but warmer"), true);
    const again = rig([question("a")], storage);
    await again.store.refresh();
    assert.equal(draftOf(again.store.getState(), "a").text, "Dark, but warmer");
    again.main.list = [question("a", { state: QuestionState.Withdrawn })];
    await again.store.refresh();
    assert.deepEqual(again.store.getState().drafts, {});
  });

  it("leaves with everything in it, and the next question comes up", async () => {
    const { store, sent } = rig([question("b"), question("a")]);
    await store.refresh();
    store.setState((state) => optionPressed(state, question("a"), "1"), true);
    store.setState((state) => textWritten(areaMarked(state, "a", MARK), "a", "Warmer"), true);
    const answered = await store.answer(question("a"), false);
    assert.equal(answered?.delivered, true);
    assert.deepEqual(sent, [{ id: "a", answer: { options: ["1"], text: "Warmer", marks: [MARK], decide: false } }]);
    assert.equal(shownQuestion(store.getState())?.id, "b");
    assert.equal(waitingCount(store.getState()), 1);
    assert.equal(await store.answer(question("a"), true), null);
    assert.equal(store.getState().sending, null);
  });
});

describe("the bell's row for a question", () => {
  let n = 0;
  const event = (data: EventData): EventEnvelope => {
    n += 1;
    const id = `e-${String(n).padStart(4, "0")}`;
    return { id, thread_id: "t1", session_id: null, turn_id: null, created_at: "2026-12-16T10:00:00.000Z", data };
  };
  const payload = { id: "q1", project: "bees", title: "Which menu?" };

  it("waits until that question is closed, whatever is said in its chat, and opens it", () => {
    const asked = applyEvents(EMPTY_NOTICES, [
      event(customEventData(CustomEvent.QuestionAsked, payload)),
      event(customEventData(CustomEvent.QuestionAsked, { ...payload, id: "q2", title: "Which sword?" })),
      event({ type: EventKind.Messages, messages: [{ role: "user", content: "go on" }] }),
    ]);
    const rows = waitingNotices(asked.state.items);
    assert.deepEqual(rows.map(({ text }) => text).sort(), ["Which menu?", "Which sword?"]);
    const menu = rows.find(({ question: id }) => id === "q1");
    assert.ok(menu);
    // The page holds it, so it opens even when its chat is gone.
    assert.deepEqual(
      noticeDestination(menu, () => false),
      { to: "question", question: "q1" },
    );
    const closed = applyEvents(asked.state, [event(customEventData(CustomEvent.QuestionClosed, payload))]);
    assert.deepEqual(
      waitingNotices(closed.state.items).map(({ question: id }) => id),
      ["q2"],
    );
  });
});

describe("an area drawn on a picture", () => {
  const box = { left: 100, top: 50, width: 400, height: 200 };
  it("is its share of the picture, whichever way the drag went", () => {
    const area = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
    assert.deepEqual(areaBetween({ x: 200, y: 100 }, { x: 400, y: 200 }, box), area);
    assert.deepEqual(areaBetween({ x: 400, y: 200 }, { x: 200, y: 100 }, box), area);
    assert.deepEqual(areaBetween({ x: 300, y: 150 }, { x: 900, y: 900 }, box), {
      x: 0.5,
      y: 0.5,
      width: 0.5,
      height: 0.5,
    });
  });
  it("is nothing for a press that did not move", () => {
    assert.equal(areaBetween({ x: 300, y: 150 }, { x: 301, y: 150 }, box), null);
  });
  it("shows at its own moment of a video, and always on a picture", () => {
    assert.deepEqual([showsAt(undefined, 9), showsAt(4, 4.2), showsAt(4, 6)], [true, true, false]);
  });
});
