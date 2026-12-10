/**
 * The web-studio plugins' Browser check (hunyuan-web/browser-check.mjs, built into hunyuan-web and
 * elevenlabs): Chrome's endpoint is taken only in the plain shape Chrome writes and only on
 * 127.0.0.1, the account is signed in only when the page stayed on the site's own host and off its
 * sign-in paths, and the panel's actions keep and show the last answer.
 */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AccountState,
  accountFrom,
  BrowserAction,
  browserAction,
  ChromeState,
  chromeEndpoint,
  chromeUserData,
} from "../../src/plugins/hunyuan-web/browser-check.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const ELEVEN = { url: "https://elevenlabs.io/app/home", signedOut: /^\/app\/(sign-in|sign-up)(\/|$)/ };
const BROWSER = "/devtools/browser/75c614c7-932d-42cd-8b88-0f51c58fb164";

/** A Chrome profile folder whose DevToolsActivePort holds `text` (none when null). */
async function chromeFolder(text: string | null) {
  const dir = await tmpDir("studio-chrome-");
  if (text !== null) await writeFile(path.join(dir, "DevToolsActivePort"), text);
  return dir;
}

describe("the Browser check", () => {
  it("finds Chrome's default profile under the account's home", () => {
    assert.equal(
      chromeUserData("C:\\Users\\a", "win32"),
      path.join("C:\\Users\\a", "AppData", "Local", "Google", "Chrome", "User Data"),
    );
    assert.equal(
      chromeUserData("/Users/a", "darwin"),
      path.join("/Users/a", "Library", "Application Support", "Google", "Chrome"),
    );
  });

  it("reads the endpoint Chrome writes, always on 127.0.0.1", async () => {
    assert.equal(await chromeEndpoint(await chromeFolder(`9222\n${BROWSER}\n`)), `ws://127.0.0.1:9222${BROWSER}`);
  });

  const hostile: Array<[string, string | null]> = [
    ["no file", null],
    ["an empty file", ""],
    ["a port out of range", `70000\n${BROWSER}`],
    ["a port that is not a number", `92a2\n${BROWSER}`],
    ["a host smuggled into the port", `evil.example:9222\n${BROWSER}`],
    ["a page endpoint instead of the browser", "9222\n/devtools/page/ABC"],
    ["a path climbing out", "9222\n/devtools/browser/../../x"],
    ["a full URL as the path", "9222\nws://evil.example/devtools/browser/x"],
    ["a path with a query", `9222\n${BROWSER}?x=1`],
    ["a huge file", `9222\n${BROWSER}\n${"x".repeat(500)}`],
  ];
  for (const [what, text] of hostile) {
    it(`takes no endpoint from ${what}`, async () => {
      assert.equal(await chromeEndpoint(await chromeFolder(text)), null);
    });
  }

  const landings: Array<[string, string, string]> = [
    ["the app itself", "https://elevenlabs.io/app/home", AccountState.SignedIn],
    ["the sign-in page", "https://elevenlabs.io/app/sign-in?redirect=%2Fapp%2Fhome", AccountState.SignedOut],
    ["the sign-up page", "https://elevenlabs.io/app/sign-up", AccountState.SignedOut],
    ["another host", "https://accounts.google.com/o/oauth2", AccountState.Unknown],
    ["a look-alike host", "https://elevenlabs.io.evil.example/app/home", AccountState.Unknown],
    ["a blank page", "about:blank", AccountState.Unknown],
    ["nothing", "", AccountState.Unknown],
  ];
  for (const [what, url, account] of landings) {
    it(`reads ${what} as ${account}`, () => {
      assert.equal(accountFrom(url, ELEVEN).account, account);
    });
  }

  it("does not guess the account on a site whose landing tells nothing of it", () => {
    const studio = { url: "https://studio.tripo3d.ai/workspace/generate", signedOut: null };
    const landed = accountFrom("https://studio.tripo3d.ai/workspace/generate", studio);
    assert.deepEqual(landed, { account: AccountState.Unknown, page: "studio.tripo3d.ai/workspace/generate" });
  });

  it("keeps a page's host and path, never its query", () => {
    assert.equal(
      accountFrom("https://elevenlabs.io/app/sign-in?token=secret", ELEVEN).page,
      "elevenlabs.io/app/sign-in",
    );
  });

  it("says Chrome is off, and keeps that answer, when remote debugging is off", async () => {
    const storage = await tmpDir("studio-browser-storage-");
    await mkdir(storage, { recursive: true });
    const ctx = { host: async (method: string) => (method === "storage.root" ? storage : undefined) };
    const userData = await chromeFolder(null);
    const checked = await browserAction(BrowserAction.Check, ELEVEN, ctx, { userData });
    assert.equal(checked.last.chrome, ChromeState.Off);
    assert.equal(checked.last.account, AccountState.Unknown);
    const state = await browserAction(BrowserAction.State, ELEVEN, ctx, { userData });
    assert.deepEqual(
      { debugging: state.debugging, site: state.site, chrome: state.last.chrome },
      { debugging: false, site: "elevenlabs.io", chrome: ChromeState.Off },
    );
  });

  it("refuses an action it does not know", async () => {
    const ctx = { host: async () => undefined };
    await assert.rejects(browserAction("open-anything", ELEVEN, ctx), /No action named/);
  });
});
