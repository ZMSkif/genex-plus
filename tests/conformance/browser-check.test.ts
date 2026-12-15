/**
 * The web-studio plugins' Browser check (hunyuan-web/browser-check.mjs, built into hunyuan-web and
 * elevenlabs): Chrome's endpoint is taken only in the plain shape Chrome writes and only on
 * 127.0.0.1, the account is signed in only when the page stayed on the site's own host and off its
 * sign-in paths, the panel's actions keep and show the last answer (a damaged saved answer reads as
 * none), a stray frame from Chrome is passed over, and the browser link starts chrome-devtools-mcp
 * with Google's reporting off and cookies kept out of what it answers.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  AccountState,
  accountFrom,
  BrowserAction,
  BrowserCheckFailure,
  browserAction,
  ChromeState,
  checkBrowser,
  chromeEndpoint,
  chromeLinkArgs,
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

/** What the fake Chrome answers each DevTools command with. */
const ANSWERS: Record<string, unknown> = {
  "Browser.getVersion": { product: "Chrome/146" },
  "Target.createTarget": { targetId: "t1" },
  "Target.getTargetInfo": { targetInfo: { url: "https://elevenlabs.io/app/home" } },
  "Target.closeTarget": {},
};

/** A site whose sign-in shows only on its page: a signed-in menu, a Log in link, and the sign-in host it sends to. */
const PAGED = {
  url: "https://www.mixamo.com/#/",
  signedOut: null,
  signInHosts: ["auth.services.adobe.com"],
  marks: { signedIn: ".user", signedOut: ".log-in" },
};
const WAITS = { allow: 1000, page: 120, pageMin: 0, settle: 5, poll: 1 };

/**
 * A fake Chrome whose page is at `urls`, one for each look and then the last, and whose page says
 * `marks` the same way ("in", "out" or "" for neither). It keeps every command it was sent.
 */
function pageChrome(urls: string[], marks: string[] = [""]) {
  const sent: Array<{ method: string; sessionId?: string; params: Record<string, unknown> }> = [];
  const next = (list: string[]) => (list.length > 1 ? list.shift() : list[0]);
  const answer = (method: string) => {
    if (method === "Target.getTargetInfo") return { targetInfo: { url: next(urls) } };
    if (method === "Target.attachToTarget") return { sessionId: "s1" };
    if (method === "Runtime.evaluate") return { result: { value: next(marks) } };
    return ANSWERS[method];
  };
  class PageSocket extends FakeChromeSocket {
    override send(text: string) {
      const command = JSON.parse(text);
      sent.push(command);
      setImmediate(() =>
        this.onmessage?.({ data: JSON.stringify({ id: command.id, result: answer(command.method) }) }),
      );
    }
  }
  return { sent, PageSocket };
}

/** A fake DevTools socket: it opens, and answers each command after a frame that is not JSON. */
class FakeChromeSocket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];
  constructor() {
    setImmediate(() => this.onopen?.());
  }
  send(text: string) {
    this.sent.push(text);
    const { id, method } = JSON.parse(text);
    setImmediate(() => {
      this.onmessage?.({ data: "\u0000 not json" });
      this.onmessage?.({ data: JSON.stringify({ id, result: ANSWERS[method] }) });
    });
  }
  close() {
    setImmediate(() => this.onclose?.());
  }
}

/** A panel action's context over a storage folder of its own. */
async function storageContext() {
  const storage = await tmpDir("studio-browser-storage-");
  await mkdir(storage, { recursive: true });
  return { storage, ctx: { host: async (method: string) => (method === "storage.root" ? storage : undefined) } };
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

  it("refuses an action it does not know, with a code", async () => {
    const ctx = { host: async () => undefined };
    await assert.rejects(browserAction("open-anything", ELEVEN, ctx), {
      code: BrowserCheckFailure.UnknownAction,
      message: /No action named/,
    });
  });

  it("reads a damaged saved answer as none, and replaces it whole on the next check", async () => {
    const { storage, ctx } = await storageContext();
    await writeFile(path.join(storage, "browser-check.json"), '{"chrome":');
    const userData = await chromeFolder(null);
    const state = await browserAction(BrowserAction.State, ELEVEN, ctx, { userData });
    assert.equal(state.last, null);
    await browserAction(BrowserAction.Check, ELEVEN, ctx, { userData });
    assert.deepEqual(await readdir(storage), ["browser-check.json"], "no half-written file is left beside it");
    const again = await browserAction(BrowserAction.State, ELEVEN, ctx, { userData });
    assert.equal(again.last.chrome, ChromeState.Off);
  });

  it("passes over a frame from Chrome that is not JSON and still reads the account", async () => {
    const userData = await chromeFolder(`9222\n${BROWSER}\n`);
    const waits = { allow: 1000, page: 500, pageMin: 0, settle: 0, poll: 1 };
    const checked = await checkBrowser(ELEVEN, { userData, waits, WebSocket: FakeChromeSocket });
    assert.equal(checked.chrome, ChromeState.Connected);
    assert.equal(checked.account, AccountState.SignedIn);
  });

  const APP = "https://www.mixamo.com/#/";
  const ADOBE = "https://auth.services.adobe.com/en_US/index.html?client_id=mixamo1";
  const pages: Array<[string, string[], string[], string]> = [
    ["a page with the account's menu", [APP], ["in"], AccountState.SignedIn],
    ["a page with a Log in link", [APP], ["out"], AccountState.SignedOut],
    ["a page that draws Log in first and the menu after", [APP], ["", "out", "in"], AccountState.SignedIn],
    ["a page that shows neither", [APP], [""], AccountState.Unknown],
    ["a page answering nonsense", [APP], ["yes"], AccountState.Unknown],
    ["a stay on the site's sign-in host", [ADOBE], [""], AccountState.SignedOut],
    ["a pass through the sign-in host back to the site", [ADOBE, ADOBE, ADOBE, APP], ["in"], AccountState.SignedIn],
    ["another host", ["https://evil.example/"], ["in"], AccountState.Unknown],
  ];
  for (const [what, urls, marks, account] of pages) {
    it(`reads ${what} as ${account}`, async () => {
      const userData = await chromeFolder(`9222\n${BROWSER}\n`);
      const { PageSocket } = pageChrome([...urls], [...marks]);
      const checked = await checkBrowser(PAGED, { userData, waits: { ...WAITS, settle: 20 }, WebSocket: PageSocket });
      assert.deepEqual([checked.chrome, checked.account], [ChromeState.Connected, account]);
    });
  }

  it("asks the page only which of the two marks it shows, and only on the site's own host", async () => {
    const userData = await chromeFolder(`9222\n${BROWSER}\n`);
    const own = pageChrome([APP], ["in"]);
    await checkBrowser(PAGED, { userData, waits: WAITS, WebSocket: own.PageSocket });
    const asked = own.sent.filter(({ method }) => method === "Runtime.evaluate");
    assert.equal(asked.length, 1);
    assert.equal(asked[0]?.sessionId, "s1");
    assert.doesNotMatch(String(asked[0]?.params.expression), /text|cookie|storage/i);
    const other = pageChrome(["https://evil.example/"], ["in"]);
    await checkBrowser(PAGED, { userData, waits: WAITS, WebSocket: other.PageSocket });
    assert.ok(!other.sent.some(({ method }) => method === "Runtime.evaluate"));
    assert.ok(
      other.sent.some(({ method }) => method === "Target.closeTarget"),
      "its tab is closed again",
    );
  });

  it("starts the browser link on the person's Chrome with reporting off and cookies kept out of answers", () => {
    const args = chromeLinkArgs("C:\\Users\\a\\Chrome");
    assert.deepEqual(args.slice(0, 3), ["--autoConnect", "--userDataDir", "C:\\Users\\a\\Chrome"]);
    for (const flag of [
      "--no-usage-statistics",
      "--no-performance-crux",
      "--redactNetworkHeaders",
      "--devtoolsComments=false",
      "--fileNavigations=false",
    ])
      assert.ok(args.includes(flag), flag);
  });
});
