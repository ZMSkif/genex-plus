/**
 * A follow-up sent while the chat works waits below that work and says where it is: on its way, saved
 * and waiting its turn, or with the running turn, which reads it after its step. Until it is read, a
 * saved one can be sent now (stopping that work), taken back to the composer to edit, or removed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { build, type Plugin } from "esbuild";
import { rendererBuildOptions } from "../../scripts/renderer-build.mjs";
import { CHAT_WORDS } from "../../src/renderer/words.ts";

/**
 * The bubble reads the chat's file store, which has no snapshot outside a window, so it renders
 * as nothing here: these tests read the line under it.
 */
const bareBubble: Plugin = {
  name: "bare-bubble",
  setup(plugin) {
    plugin.onResolve({ filter: /\/chat\/UserMessage\.tsx$/ }, () => ({ path: "UserMessage", namespace: "bare" }));
    plugin.onLoad({ filter: /.*/, namespace: "bare" }, () => ({
      contents: "export const UserMessage = () => null;",
      loader: "js",
    }));
  },
};

/** The waiting messages and taking one back, as the plain renderer build compiles them, and React's server renderer. */
async function waitingMessages() {
  const result = await build({
    stdin: {
      contents: [
        'export { QueuedMessage, SendingMessage } from "./src/renderer/panels/QueuedMessage.tsx";',
        'export { takeBack } from "./src/renderer/chat/put-back.ts";',
        'export { createElement } from "react";',
        'export { renderToStaticMarkup } from "react-dom/server.edge";',
      ].join("\n"),
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    format: "esm",
    jsx: "automatic",
    logLevel: "silent",
    platform: "browser",
    plugins: [bareBubble],
    ...rendererBuildOptions(),
  });
  const code = result.outputFiles[0]?.text ?? "";
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

/** The line under a message: its markup inside the message's own element. */
const lineOf = (markup: string): string => markup.replace(/^<div[^>]*>/, "").replace(/<\/div>$/, "");

/** What the line says first: where the message is. */
const status = (words: string) => new RegExp(`<span role="status">${words}</span>`);
const SENDING = status(CHAT_WORDS.sendingMessage);
const WAITS = status(CHAT_WORDS.messageWaits);
const READ_NEXT = status(CHAT_WORDS.messageReadNext);
/** A text button whose name says it stops the work first. */
const SEND_NOW = /<button[^>]*aria-label="Stop and send now"[^>]*>Send now<\/button>/;
const EDIT = /aria-label="Edit queued message"/;
const REMOVE = /aria-label="Remove queued message"/;

test("a follow-up says whether Genex has it, and until it is read it can be sent now, edited and removed, by the running turn too", async () => {
  const { QueuedMessage, SendingMessage, createElement, renderToStaticMarkup } = await waitingMessages();
  const props = {
    threadId: "chat-a",
    messageId: "m1",
    text: "and add rain",
    onNotice: () => {},
    onEdit: async () => {},
    onSendNow: () => {},
  };
  const waiting: string = renderToStaticMarkup(createElement(QueuedMessage, props));
  assert.match(waiting, /^<div data-queued-message="m1"/, "smoke runners still find it by its message");
  assert.doesNotMatch(waiting, /Queued/);
  assert.match(waiting, WAITS, "saved: Genex has it");
  assert.doesNotMatch(waiting, SENDING, "never as if it were still on its way");
  assert.match(waiting, SEND_NOW, "one no turn took yet can go now, stopping the work it waits for");
  assert.match(waiting, EDIT, "one no turn took yet can go back to the composer");
  assert.match(waiting, REMOVE, "one no turn took yet can be withdrawn");
  const nothingToStop: string = renderToStaticMarkup(createElement(QueuedMessage, { ...props, onSendNow: undefined }));
  assert.doesNotMatch(nothingToStop, SEND_NOW, "with no work to stop it is about to go anyway");
  assert.match(nothingToStop, WAITS);
  assert.match(nothingToStop, EDIT);
  assert.match(nothingToStop, REMOVE);
  const handed: string = renderToStaticMarkup(createElement(QueuedMessage, { ...props, withTurn: true }));
  // Flipped: one handed to the running turn read Sending… with nothing to press, for minutes behind a long step.
  assert.match(handed, READ_NEXT, "the running turn has it, and says when it reads it");
  for (const action of [SEND_NOW, EDIT, REMOVE]) assert.match(handed, action, "not read yet: still the person's");
  const onItsWay: string = renderToStaticMarkup(createElement(SendingMessage, { text: "and add rain" }));
  assert.match(onItsWay, SENDING);
  assert.doesNotMatch(onItsWay, /<button/, "not saved yet: there is nothing to change or take back");
  const line = (markup: string) => /<div class="[^"]*"/.exec(lineOf(markup))?.[0];
  assert.equal(line(handed), line(onItsWay), "nothing moves when a message on its way is saved");
});

test("a waiting message taken back to edit leaves the queue before its words reach the composer; one a turn already took stays out of it", async () => {
  const { takeBack } = await waitingMessages();
  const message = { threadId: "chat-a", messageId: "m1", text: "and add rain", pickedImages: 1 };
  const calls: string[] = [];
  const api = {
    changeQueuedMessage: async (threadId: string, messageId: string, operation: string) => {
      calls.push(`${operation} ${threadId}/${messageId}`);
    },
  };
  await takeBack(api, message, (back: typeof message) => calls.push(`composer ${back.text} +${back.pickedImages}`));
  assert.deepEqual(calls, ["remove chat-a/m1", "composer and add rain +1"]);

  const started = new Error("This message has already started. Send a follow-up to change it.");
  const putBack: unknown[] = [];
  const refusing = {
    changeQueuedMessage: async () => {
      throw started;
    },
  };
  await assert.rejects(
    takeBack(refusing, message, (back: unknown) => putBack.push(back)),
    started,
  );
  assert.deepEqual(putBack, [], "answered and in the composer at once would send it twice");
});
