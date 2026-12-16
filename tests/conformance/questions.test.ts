/**
 * The agents' questions to the person: what one may show (only real files of the session's own
 * folder or the game's), what it holds (workers on its task, and no others), and what the person's
 * answer does (a message of theirs in the chat that asked, or the next turn's notice when it could
 * not be sent). Real core, fake engines, no harness: a worker start the host lets through is a
 * dispatch the test sees.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, describe, it } from "node:test";
import { findMedia, MediaRefused } from "../../src/main/core/question-media.ts";
import { QUESTION_TOOLS, QuestionTool } from "../../src/main/core/question-tools-prompts.ts";
import { OPEN_MAX, type QuestionDeps, QuestionService } from "../../src/main/core/questions.ts";
import { fileResponse } from "../../src/main/file-range.ts";
import { CustomEvent, customRecord } from "../../src/shared/custom-events.ts";
import type { LiveToolResult } from "../../src/shared/engine-requests.ts";
import { HarnessCapability, type DispatchAction, DispatchActionType } from "../../src/shared/protocol.ts";
import { answerMessage, momentWords } from "../../src/shared/questions-tell.ts";
import {
  heldBy,
  type Question,
  QuestionAsker,
  QuestionMediaKind,
  QuestionState,
  readAnswer,
  readArea,
} from "../../src/shared/questions.ts";
import { taskNamesIn } from "../../src/shared/task-names.ts";
import { WorkerTool } from "../../src/shared/workers.ts";
import type { DelegateRequest } from "../../src/substrate/engines/types.ts";
import { tmpDir } from "../helpers/tmp.ts";
import { CLAUDE, closeWorkerChats, CODEX, RUN_ID, workerChat } from "../helpers/worker-chat.ts";

const CASE_TIMEOUT_MS = 60_000;
const PNG = "picture";

after(closeWorkerChats);

const question = (over: Partial<Question> = {}): Question => ({
  id: "q0123456789",
  project: "bees",
  threadId: "t1",
  asker: QuestionAsker.Chat,
  askedAt: "2026-12-16T10:00:00.000Z",
  title: "Which menu?",
  text: "",
  task: "#42 MENU-7 Main menu",
  options: [
    { id: "1", label: "Dark" },
    { id: "2", label: "Light" },
  ],
  multiple: false,
  media: [
    { id: "1.png", kind: QuestionMediaKind.Image, label: "Dark", file: "shots/dark.png" },
    { id: "2.mp4", kind: QuestionMediaKind.Video, label: "Intro", file: "shots/intro.mp4" },
    { id: "3.ogg", kind: QuestionMediaKind.Audio, label: "Click", file: "shots/click.ogg" },
  ],
  state: QuestionState.Open,
  ...over,
});

describe("the names of tasks", () => {
  for (const [text, names] of [
    ["#42 MENU-7 Main menu", ["#42", "MENU-7"]],
    ["fix AUDIO-RULES and #7, then #7 again", ["#7", "AUDIO-RULES"]],
    ["https://forge.example/pulls/#12 and a/b#13", []],
    ["ТЗ-БОЙ-3: удар", ["ТЗ-БОЙ-3"]],
    ["a well-known path src/MENU-7.ts", []],
    ["", []],
  ] as const)
    it(`of ${JSON.stringify(text)}`, () => assert.deepEqual(taskNamesIn(text), names));
});

describe("what a question holds", () => {
  for (const [label, work, held] of [
    ["work whose title names the number", { title: "#42 buttons", task: "Do it" }, true],
    ["work whose title names the code", { title: "MENU-7: buttons", task: "Do it" }, true],
    ["work whose brief names it when the title names no task", { title: "Buttons", task: "Task #42: buttons" }, true],
    ["another task whose brief only mentions it", { title: "#43 shop", task: "Leave #42 alone" }, false],
    ["work that names no task", { title: "Shop", task: "Prices" }, false],
    ["a longer number", { title: "#421 shop", task: "" }, false],
    ["work titled as the worker that asked", { title: "Menu look", task: "Go on" }, true],
  ] as const)
    it(`${held ? "holds" : "leaves"} ${label}`, () =>
      assert.equal(heldBy(question({ worker: "Menu look" }), work), held));
});

describe("an answer from the window", () => {
  const area = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };
  it("takes one option, or several when the question does, and only its own", () => {
    assert.deepEqual(readAnswer({ options: ["2", "1", "9"] }, question())?.options, ["1"]);
    assert.deepEqual(readAnswer({ options: ["2", "1", "9"] }, question({ multiple: true }))?.options, ["1", "2"]);
  });
  it("keeps the person's own words beside a choice", () => {
    const answer = readAnswer({ options: ["1"], text: "  but warmer " }, question());
    assert.deepEqual(answer, { options: ["1"], text: "but warmer", marks: [], decide: false });
  });

  it("left to the agent keeps the words and drops the pick", () => {
    const left = readAnswer({ options: ["1"], text: "keep it calm", decide: true }, question());
    assert.deepEqual(left, { options: [], text: "keep it calm", marks: [], decide: true });
    assert.ok(left);
    assert.equal(
      answerMessage(question(), left),
      "My answer to your question “Which menu?” (#42 MENU-7 Main menu):\n- keep it calm\n- Decide this yourself and go on.",
    );
  });
  for (const nothing of [null, "yes", {}, { options: ["9"] }, { text: "   " }, { marks: [{ media: "1.png", area }] }])
    it(`is none when it says nothing: ${JSON.stringify(nothing)}`, () =>
      assert.equal(readAnswer(nothing, question()), null));
  it("keeps marks on its own pictures and videos alone, each within its picture", () => {
    const marks = [
      { media: "1.png", area: { x: 0.8, y: 0, width: 0.9, height: 1 }, at: 4, text: "too dark" },
      { media: "2.mp4", area, at: 67.46, text: "cut here" },
      { media: "3.ogg", area, text: "a sound has no area" },
      { media: "9.png", area, text: "not shown" },
      { media: "1.png", area: { x: 0.5, y: 0.5, width: 0, height: 0 }, text: "a press" },
      { media: "1.png", area: { x: "0", y: 0, width: 1, height: 1 }, text: "not numbers" },
    ];
    const answer = readAnswer({ marks }, question());
    assert.deepEqual(
      answer?.marks.map(({ media, at, text }) => ({ media, at, text })),
      [
        { media: "1.png", at: undefined, text: "too dark" },
        { media: "2.mp4", at: 67.46, text: "cut here" },
      ],
    );
    assert.ok(Math.abs((answer?.marks[0]?.area.width ?? 0) - 0.2) < 1e-9, "an area ends at its picture's edge");
    assert.equal(readArea({ x: Number.NaN, y: 0, width: 1, height: 1 }), null);
  });
  it("reads as the person's message, naming files, places and moments", () => {
    const said = answerMessage(question(), {
      options: ["1"],
      text: "But warmer",
      marks: [
        { media: "1.png", area, text: "too\ndark" },
        { media: "2.mp4", area, at: 67.46, text: "cut" },
      ],
      decide: false,
    });
    assert.equal(
      said,
      [
        "My answer to your question “Which menu?” (#42 MENU-7 Main menu):",
        "- I choose: Dark",
        "- But warmer",
        "- Dark (shots/dark.png), the area 10–40% across and 20–60% down: too dark",
        "- Intro (shots/intro.mp4) at 1:07.5, the area 10–40% across and 20–60% down: cut",
      ].join("\n"),
    );
    assert.equal(momentWords(59.96), "1:00.0");
  });
});

/** A store of its own, recording what it sends. */
async function store(over: Partial<QuestionDeps> = {}) {
  const root = path.join(await tmpDir("questions-"), "questions");
  const sent: string[] = [];
  const deps: QuestionDeps = {
    root,
    send: async (_thread, _project, text) => void sent.push(text),
    record: async () => {},
    changed: () => {},
    log: () => {},
    ...over,
  };
  const asked = (title = "Which menu?", task = "#42") => ({
    project: "bees",
    threadId: "t1",
    asker: QuestionAsker.Chat,
    title,
    text: "",
    task,
    multiple: false,
    options: [],
  });
  return { root, sent, deps, asked, service: new QuestionService(deps) };
}

describe("the questions Genex keeps", () => {
  it("survive a restart, and one asked twice waits once", async () => {
    const { service, deps, asked } = await store();
    const first = await service.ask(asked(), [], () => []);
    const again = await service.ask(asked(), [], () => []);
    assert.ok("question" in first && "question" in again);
    assert.equal(again.already, true);
    assert.equal(again.question.id, first.question.id);
    const restarted = new QuestionService(deps);
    assert.equal((await restarted.heldFor("bees", { title: "#42", task: "" }))?.id, first.question.id);
    assert.equal(await restarted.heldFor("wasps", { title: "#42", task: "" }), null, "another game's work goes on");
  });

  it("stop at a number a person can answer", async () => {
    const { service, asked } = await store();
    for (let index = 0; index < OPEN_MAX; index += 1) await service.ask(asked(`Question ${index}`), [], () => []);
    assert.deepEqual(await service.ask(asked("One more"), [], () => []), { full: OPEN_MAX });
  });

  it("are freed by an answer, which is sent once", async () => {
    const { service, sent, asked } = await store();
    const result = await service.ask(asked(), [], () => []);
    assert.ok("question" in result);
    const { id } = result.question;
    assert.equal(await service.answer(id, { text: " " }), null, "an empty answer leaves it waiting");
    assert.equal((await service.open("bees")).length, 1);
    const answered = await service.answer(id, { text: "The dark one" });
    assert.equal(answered?.delivered, true);
    assert.equal(await service.answer(id, { text: "No, the light one" }), null, "answered once");
    assert.equal(sent.length, 1);
    assert.equal(await service.heldFor("bees", { title: "#42", task: "" }), null);
    assert.deepEqual(await service.news("bees"), { notice: "", told: [] });
  });

  it("tell the game's next turn an answer that could not be sent, until a turn carried it", async () => {
    const { service, deps, asked } = await store({
      send: async () => {
        throw new Error("the agents are down");
      },
    });
    const result = await service.ask(asked(), [], () => []);
    assert.ok("question" in result);
    const answered = await service.answer(result.question.id, { decide: true });
    assert.equal(answered?.delivered, false);
    const news = await new QuestionService(deps).news("bees");
    assert.match(news.notice, /Decide this yourself and go on\./);
    assert.deepEqual(news.told, [result.question.id]);
    await service.markTold(news.told);
    assert.equal((await service.news("bees")).notice, "");
  });

  it("are set aside, not lost over, when their file is damaged", async () => {
    const { service, root } = await store();
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "questions.json"), "{ broken");
    assert.deepEqual(await service.all(), []);
    assert.ok(existsSync(path.join(root, "questions.json.unreadable")));
  });

  it("serve their own media and nothing else", async () => {
    const { service, asked, root } = await store();
    const folder = await tmpDir("question-media-");
    const real = path.join(folder, "dark.png");
    await writeFile(real, PNG);
    const file = { file: "dark.png", label: "Dark", real, extension: ".png", kind: QuestionMediaKind.Image };
    const result = await service.ask(asked(), [file], () => []);
    assert.ok("question" in result);
    const { id } = result.question;
    assert.equal(await service.mediaFile(id, "1.png"), path.join(root, "media", id, "1.png"));
    for (const [host, name] of [
      [id, "2.png"],
      [id, "../../questions.json"],
      [id, ".."],
      ["..", "questions.json"],
      ["q0000000000", "1.png"],
      ["", ""],
    ] as const)
      assert.equal(await service.mediaFile(host, name), null, `${host}/${name}`);
  });
});

describe("a file served to a player", () => {
  it("whole, or the part it asks for, so a video seeks", async () => {
    const folder = await tmpDir("questions-range-");
    const file = path.join(folder, "clip.mp4");
    // Larger than one read, so a part spans several.
    const bytes = Buffer.from(Array.from({ length: 600_000 }, (_, at) => at % 251));
    await writeFile(file, bytes);
    const get = async (range: string | null) => {
      const answer = await fileResponse(file, range, { "Content-Type": "video/mp4" });
      const body = Buffer.from(await answer.arrayBuffer());
      return { status: answer.status, span: answer.headers.get("content-range"), body };
    };
    const whole = await get(null);
    assert.deepEqual([whole.status, whole.span, whole.body.equals(bytes)], [200, null, true]);
    const cases: [string, number, number][] = [
      ["bytes=0-", 0, 599_999],
      ["bytes=300000-", 300_000, 599_999],
      ["bytes=10-19", 10, 19],
      ["bytes=599990-700000", 599_990, 599_999],
      ["bytes=-500", 599_500, 599_999],
    ];
    for (const [range, first, last] of cases) {
      const part = await get(range);
      assert.equal(part.status, 206, range);
      assert.equal(part.span, `bytes ${first}-${last}/600000`);
      assert.ok(part.body.equals(bytes.subarray(first, last + 1)), range);
    }
    assert.equal((await get("bytes=600000-")).status, 416);
    for (const odd of ["bytes=-", "pages=1-2", "bytes=1-2,5-6"]) assert.equal((await get(odd)).status, 200, odd);
    // A player that stops early lets the file go: Windows would refuse to remove it otherwise.
    const stopped = await fileResponse(file, "bytes=0-", {});
    await stopped.body?.cancel();
    await rm(folder, { recursive: true });
  });
});

describe("what a question may show", () => {
  it("is a real file of the session's folder or the game's, of a kind the window plays", async () => {
    const base = await tmpDir("question-files-");
    const [own, game, outside] = ["copy", "game", "outside"].map((name) => path.join(base, name)) as [
      string,
      string,
      string,
    ];
    for (const dir of [own, game, outside]) await mkdir(path.join(dir, "shots"), { recursive: true });
    await writeFile(path.join(own, "shots/a.png"), PNG);
    await writeFile(path.join(game, "shots/b.mp4"), PNG);
    await writeFile(path.join(own, "shots/notes.txt"), PNG);
    await writeFile(path.join(outside, "secret.png"), PNG);
    const folders = { own, game };
    const find = (file: string) => findMedia({ file, label: "" }, folders);
    assert.deepEqual(
      [(await find("shots/a.png")).label, (await find("shots/b.mp4")).kind, (await find("shots/b.mp4")).file],
      ["a.png", QuestionMediaKind.Video, "shots/b.mp4"],
    );
    const refused = [
      "../outside/secret.png",
      path.join(outside, "secret.png"),
      "shots/../../outside/secret.png",
      "shots/missing.png",
      "shots/notes.txt",
      "shots",
      ".",
      "",
    ];
    // Making a link needs a right Windows gives few accounts: a junction to the folder needs none.
    await symlink(outside, path.join(own, "linked"), "junction");
    for (const file of [...refused, "linked/secret.png"]) await assert.rejects(find(file), MediaRefused, file);
  });
});

/** A game chat whose harness serves workers, recording what reaches it. */
async function chatRig() {
  const chat = await workerChat();
  const dispatched: DispatchAction[] = [];
  chat.core.host.hasCapability = (capability) =>
    capability === HarnessCapability.Workers || capability === HarnessCapability.Director;
  chat.core.host.dispatch = async (action) => {
    dispatched.push(action);
    return "started";
  };
  /** A session briefed with `extra` makes these calls while its turn runs. */
  const calls = async (
    extra: Record<string, unknown>,
    made: Array<[string, Record<string, unknown>]>,
    engine = CLAUDE,
  ) => {
    const answers: string[] = [];
    let request: DelegateRequest | undefined;
    chat.whileRunning(async (seen) => {
      request = seen;
      for (const [name, args] of made) answers.push(textOf(await seen.onLiveTool?.(name, args)));
    });
    await chat.delegate(extra, engine);
    chat.whileRunning(async () => {});
    return { answers, request };
  };
  const ownTurn = async () => ({
    chatTurn: { messageId: await chat.personSays() },
    workers: { tools: [{ name: WorkerTool.Start, description: "", parameters: { type: "object", properties: {} } }] },
  });
  const lead = () => ({
    director: {
      runId: RUN_ID,
      threadId: chat.threadId,
      project: chat.game,
      root: chat.project.dir,
      setup: null,
      tools: [{ name: WorkerTool.Start, description: "", parameters: { type: "object", properties: {} } }],
    },
  });
  const starts = () =>
    dispatched.flatMap((action) =>
      action.type === DispatchActionType.WorkerTool || action.type === DispatchActionType.DirectorTool
        ? [String(action.args.title)]
        : [],
    );
  const messages = () =>
    dispatched.flatMap((action) => (action.type === DispatchActionType.UserMessage ? [action.text] : []));
  return { chat, calls, ownTurn, lead, starts, messages };
}

const textOf = (answer: LiveToolResult | undefined) => (typeof answer === "string" ? answer : (answer?.text ?? ""));
const toolsOf = (request: DelegateRequest | undefined) => (request?.liveTools ?? []).map(({ name }) => name);
const ASK = {
  title: "Which menu?",
  task: "#42 MENU-7 Main menu",
  options: "Dark | calm | shots/dark.png\nLight",
  multiple: "yes",
};

describe("a question holds its task and nothing else", () => {
  it("for the chat's own session: its worker waits, another task's starts", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { chat, calls, ownTurn, starts, messages } = await chatRig();
    await mkdir(path.join(chat.project.dir, "shots"), { recursive: true });
    await writeFile(path.join(chat.project.dir, "shots/dark.png"), PNG);
    const { answers } = await calls(await ownTurn(), [
      [QuestionTool.Ask, ASK],
      [WorkerTool.Start, { title: "MENU-7: buttons", task: "Build them" }],
      [WorkerTool.Start, { title: "#43 Shop prices", task: "Set them; leave #42 alone" }],
      [QuestionTool.List, {}],
    ]);
    const [kept] = await chat.core.questions.open(chat.game);
    assert.ok(kept);
    assert.deepEqual(kept.options, [
      { id: "1", label: "Dark", description: "calm", media: "1.png" },
      { id: "2", label: "Light" },
    ]);
    assert.equal(kept.threadId, chat.threadId);
    const file = await chat.core.questions.mediaFile(kept.id, "1.png");
    assert.equal(await readFile(file ?? "", "utf8"), PNG);
    assert.match(answers[1] ?? "", /^Not started: this task waits for the person's answer/);
    assert.equal(answers[2], "started");
    assert.match(answers[3] ?? "", new RegExp(kept.id));
    assert.deepEqual(starts(), ["#43 Shop prices"]);

    const again = await calls(await ownTurn(), []);
    assert.match((again.request?.notices ?? []).join("\n"), /Questions waiting for the person\./);

    await chat.core.questions.answer(kept.id, { options: ["1", "2"], text: "Dark first" });
    assert.match(messages().at(-1) ?? "", /^My answer to your question “Which menu\?”[\s\S]*I choose: Dark and Light/);
    await calls(await ownTurn(), [[WorkerTool.Start, { title: "MENU-7: buttons", task: "Build them" }]]);
    assert.deepEqual(starts(), ["#43 Shop prices", "MENU-7: buttons"]);
    const records = (await chat.core.store.listEvents(chat.threadId)).flatMap(
      (event) => customRecord(event.data)?.event_type ?? [],
    );
    assert.ok(records.includes(CustomEvent.QuestionAsked) && records.includes(CustomEvent.QuestionClosed));
  });

  it("for a run's lead, and a worker's question goes to the run's chat", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { chat, calls, lead, starts } = await chatRig();
    const asked = await calls(chat.runWorker(), [[QuestionTool.Ask, { title: "Which sword?", task: "#42" }]], CODEX);
    assert.match(asked.answers[0] ?? "", /is on the person's Questions page/);
    const [kept] = await chat.core.questions.open(chat.game);
    assert.equal(kept?.asker, QuestionAsker.Worker);
    assert.equal(kept?.worker, "Worker w1");
    assert.equal(kept?.threadId, chat.threadId);
    const { answers, request } = await calls(lead(), [
      [WorkerTool.Start, { title: "#42 Sword", task: "Model it" }],
      [WorkerTool.Start, { title: "#43 Shield", task: "Model it" }],
      [QuestionTool.Withdraw, { id: kept?.id ?? "" }],
      [WorkerTool.Start, { title: "#42 Sword", task: "Model it" }],
      [QuestionTool.Withdraw, { id: kept?.id ?? "" }],
    ]);
    assert.match((request?.notices ?? []).join("\n"), /Which sword\?/);
    assert.match(answers[0] ?? "", /^Not started/);
    assert.match(answers[4] ?? "", /^No open question of this game/);
    assert.deepEqual(starts(), ["#43 Shield", "#42 Sword"]);
  });

  it("is offered to whoever works, never to a reader", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { chat, calls, ownTurn, lead } = await chatRig();
    const names = QUESTION_TOOLS.map(({ name }) => name);
    for (const brief of [await ownTurn(), lead(), chat.runWorker()]) {
      const offered = toolsOf((await calls(brief, [])).request);
      assert.ok(names.every((name) => offered.includes(name)));
    }
    const reader = toolsOf((await calls(chat.runWorker("r1", chat.worktree, { readOnly: true }), [])).request);
    assert.ok(!reader.some((name) => (names as string[]).includes(name)));
  });

  it("asks nothing when a file it names may not be shown", { timeout: CASE_TIMEOUT_MS }, async () => {
    const { chat, calls, ownTurn } = await chatRig();
    const { answers } = await calls(await ownTurn(), [
      [QuestionTool.Ask, { ...ASK, options: "", media: "../../outside.png | Outside" }],
      [QuestionTool.Ask, { title: "No task" }],
      [QuestionTool.Ask, { task: "#42" }],
    ]);
    assert.match(answers[0] ?? "", /^Nothing was asked: \.\.\/\.\.\/outside\.png cannot be shown/);
    assert.deepEqual(answers.slice(1), ["Give task.", "Give title."]);
    assert.deepEqual(await chat.core.questions.open(chat.game), []);
    const kept = await readdir(path.join(chat.core.layout.questions, "media")).catch(() => []);
    assert.deepEqual(kept, []);
  });
});
