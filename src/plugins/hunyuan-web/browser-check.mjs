// The person's own Chrome, checked the way the browser link (chrome-link.mjs) reaches it, for a
// web-studio plugin's Browser panel: is Chrome running with remote debugging on, does it let this
// computer connect, and is the person signed in to the studio's site. One source for every
// web-studio plugin: scripts/build-plugins.mjs copies it beside each one's chrome-link.mjs.
// It reads where a page lands (host and path, never its query), never the page itself or cookies.
import { readFile, rename, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** How far the check got with Chrome. */
export const ChromeState = {
  /** No DevToolsActivePort, or nothing listening there: Chrome is closed or remote debugging is off. */
  Off: "off",
  /** Chrome is listening but did not let the check in (the person declined, or did not answer in time). */
  NotAllowed: "not-allowed",
  Connected: "connected",
};

/** Whether the person is signed in to the studio's site, as where its page lands says. */
export const AccountState = {
  SignedIn: "signed-in",
  SignedOut: "signed-out",
  /** The page did not settle on the site, or the check did not get that far. */
  Unknown: "unknown",
};

/** The codes a refusal of the Browser panel's actions carries. */
export const BrowserCheckFailure = { UnknownAction: "unknown-action" };

/**
 * How the browser link (chrome-link.mjs) starts chrome-devtools-mcp on the person's own Chrome:
 * auto-connect to the profile in `userData` (Chrome 144+, remote debugging on at
 * chrome://inspect/#remote-debugging), nothing sent to Google (usage statistics, CrUX lookups), the
 * DevTools comments tools off, sensitive network headers (cookies among them) redacted from what it
 * answers, and no navigation to file: addresses. Each flag is one chrome-devtools-mcp 1.16.0 parses.
 */
export function chromeLinkArgs(userData = chromeUserData()) {
  return [
    "--autoConnect",
    "--userDataDir",
    userData,
    "--no-usage-statistics",
    "--no-performance-crux",
    "--redactNetworkHeaders",
    "--devtoolsComments=false",
    "--fileNavigations=false",
  ];
}

/** The longest wait for Chrome's own "Allow remote debugging?" answer. */
const ALLOW_WAIT_MS = 90_000;
/** The longest a page may take to land, and how long it must stay put (sites redirect from script). */
const PAGE_WAIT_MS = 20_000;
const PAGE_MIN_MS = 6_000;
const PAGE_SETTLE_MS = 2_500;
const POLL_MS = 500;
const COMMAND_WAIT_MS = 15_000;
/** DevToolsActivePort's second line: the browser's own endpoint, nothing else. */
const BROWSER_PATH = /^\/devtools\/browser\/[A-Za-z0-9-]{1,80}$/;
const DEFAULT_WAITS = {
  allow: ALLOW_WAIT_MS,
  page: PAGE_WAIT_MS,
  pageMin: PAGE_MIN_MS,
  settle: PAGE_SETTLE_MS,
  poll: POLL_MS,
};

/** Where Chrome keeps its default profile on this computer (the folder `--autoConnect` reads). */
export function chromeUserData(home = userInfo().homedir, platform = process.platform) {
  if (platform === "win32") return path.join(home, "AppData", "Local", "Google", "Chrome", "User Data");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Google", "Chrome");
  return path.join(home, ".config", "google-chrome");
}

/**
 * Chrome's browser endpoint from DevToolsActivePort, or null when there is none or it is not the
 * plain shape Chrome writes (a port, then /devtools/browser/<id>). Always 127.0.0.1.
 */
export async function chromeEndpoint(userData = chromeUserData()) {
  const text = await readFile(path.join(userData, "DevToolsActivePort"), "utf8").catch(() => null);
  if (text === null || text.length > 400) return null;
  const [rawPort, rawPath] = text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const port = Number(rawPort);
  const plainPort = /^\d{1,5}$/.test(rawPort ?? "") && port > 0 && port <= 65535;
  if (!plainPort || !BROWSER_PATH.test(rawPath ?? "")) return null;
  return `ws://127.0.0.1:${port}${rawPath}`;
}

/** A DevTools connection: send a command, wait for its answer; null when the socket never opened. */
function connect(endpoint, waitMs, Socket = WebSocket) {
  return new Promise((resolve) => {
    const socket = new Socket(endpoint);
    const waiting = new Map();
    let next = 0;
    let opened = false;
    const fail = (error) => {
      for (const { reject } of waiting.values()) reject(error);
      waiting.clear();
    };
    const timer = setTimeout(() => {
      if (!opened) resolve({ refused: true });
      socket.close();
    }, waitMs);
    socket.onopen = () => {
      opened = true;
      clearTimeout(timer);
      resolve({
        send(method, params = {}, ms = COMMAND_WAIT_MS) {
          const id = ++next;
          socket.send(JSON.stringify({ id, method, params }));
          return new Promise((done, reject) => {
            const limit = setTimeout(() => reject(new Error(`${method} timed out`)), ms);
            waiting.set(id, {
              resolve: (value) => {
                clearTimeout(limit);
                done(value);
              },
              reject: (error) => {
                clearTimeout(limit);
                reject(error);
              },
            });
          });
        },
        close: () => socket.close(),
      });
    };
    socket.onmessage = (event) => answerFrame(waiting, event.data);
    socket.onerror = () => {
      if (!opened) {
        clearTimeout(timer);
        resolve(null);
      }
    };
    socket.onclose = () => fail(new Error("Chrome closed the connection"));
  });
}

/** Settle the command one frame from Chrome answers; a frame that is not a command's answer is passed over. */
function answerFrame(waiting, data) {
  let message;
  try {
    message = JSON.parse(String(data));
  } catch {
    return;
  }
  const entry = waiting.get(message?.id);
  if (!entry) return;
  waiting.delete(message.id);
  if (message.error) entry.reject(new Error(String(message.error.message ?? "Chrome refused the command")));
  else entry.resolve(message.result);
}

/** Where a page settles: its URL once it has stopped moving, or the last one seen. */
async function landing(browser, targetId, waits) {
  const started = Date.now();
  let last = "";
  let since = started;
  while (Date.now() - started < waits.page) {
    await sleep(waits.poll);
    const { targetInfo } = await browser.send("Target.getTargetInfo", { targetId });
    if (targetInfo.url !== last) {
      last = targetInfo.url;
      since = Date.now();
    }
    const settled = Date.now() - since >= waits.settle && Date.now() - started >= waits.pageMin;
    if (settled && last !== "about:blank") break;
  }
  return last;
}

/** Signed in only when the page stayed on the site's own host and off its sign-in pages. */
export function accountFrom(url, site) {
  let landed;
  try {
    landed = new URL(url);
  } catch {
    return { account: AccountState.Unknown, page: null };
  }
  const page = `${landed.host}${landed.pathname}`;
  if (landed.host !== new URL(site.url).host) return { account: AccountState.Unknown, page };
  // A site that shows Sign in on its own page, without sending a signed-out visitor anywhere,
  // gives no sign of the account: it is not guessed.
  if (!site.signedOut) return { account: AccountState.Unknown, page };
  const out = site.signedOut.test(landed.pathname);
  return { account: out ? AccountState.SignedOut : AccountState.SignedIn, page };
}

/**
 * Check Chrome and the person's account on `site` ({url, signedOut}: the page to open and the
 * pattern of its sign-in paths, or null for a site whose landing tells nothing of the account). Opens the page in a background tab of the person's own Chrome
 * and closes it again. Chrome asks the person to allow the connection first.
 */
export async function checkBrowser(site, options = {}) {
  const waits = { ...DEFAULT_WAITS, ...options.waits };
  const result = { chrome: ChromeState.Off, account: AccountState.Unknown, page: null };
  const endpoint = await chromeEndpoint(options.userData);
  if (!endpoint) return result;
  const browser = await connect(endpoint, waits.allow, options.WebSocket);
  if (!browser) return result;
  if (browser.refused) return { ...result, chrome: ChromeState.NotAllowed };
  try {
    await browser.send("Browser.getVersion", {}, waits.allow);
  } catch {
    browser.close();
    return { ...result, chrome: ChromeState.NotAllowed };
  }
  try {
    const { targetId } = await browser.send("Target.createTarget", { url: site.url, background: true });
    try {
      return {
        ...result,
        chrome: ChromeState.Connected,
        ...accountFrom(await landing(browser, targetId, waits), site),
      };
    } finally {
      await browser.send("Target.closeTarget", { targetId }).catch(() => undefined);
    }
  } catch {
    return { ...result, chrome: ChromeState.Connected };
  } finally {
    browser.close();
  }
}

/** The Browser panel's two actions, the same in every web-studio plugin. */
export const BrowserAction = { State: "browser-state", Check: "check-browser" };
const SAVED = "browser-check.json";

/** The last check's answer as saved in the plugin's storage, or null when there is none or it is damaged. */
async function lastCheck(ctx) {
  const file = path.join(await ctx.host("storage.root"), SAVED);
  try {
    const saved = JSON.parse(await readFile(file, "utf8"));
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

/** Keep a check's answer: written beside the last one and renamed over it, so a cut-short write never leaves half a file. */
async function saveCheck(ctx, checked) {
  const file = path.join(await ctx.host("storage.root"), SAVED);
  const partial = `${file}.${process.pid}.tmp`;
  await writeFile(partial, `${JSON.stringify(checked)}\n`);
  await rename(partial, file);
}

/**
 * Answer one of the Browser panel's actions for `site`: `browser-state` reads only whether Chrome
 * has remote debugging on and the last check; `check-browser` runs a check and keeps its answer.
 */
export async function browserAction(name, site, ctx, options = {}) {
  if (name === BrowserAction.State) {
    const debugging = (await chromeEndpoint(options.userData)) !== null;
    return { debugging, site: new URL(site.url).host, last: await lastCheck(ctx) };
  }
  if (name !== BrowserAction.Check)
    throw Object.assign(new Error(`No action named ${name}.`), { code: BrowserCheckFailure.UnknownAction });
  const checked = { ...(await checkBrowser(site, options)), checkedAt: new Date().toISOString() };
  await saveCheck(ctx, checked);
  return { debugging: checked.chrome !== ChromeState.Off, site: new URL(site.url).host, last: checked };
}
