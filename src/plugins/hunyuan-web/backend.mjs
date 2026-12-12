// Hunyuan 3D (web studio): brings a finished work's file from the studio's storage into the game.
// The generation itself happens in the person's own browser (see skills/web-studio/SKILL.md); this
// backend only downloads a URL the studio already made public, checks the bytes are the kind of
// file its name says, and hands it to Genex's delivery with a provenance record beside it.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** The studio's own storage host: the only place a file is taken from. */
const STUDIO_HOST = "hy-3d-studio-pre-sg-1258344703.cos.ap-singapore.myqcloud.com";
/** The largest file taken (a 1.5M-face textured GLB is well under this). */
const MAX_BYTES = 300 * 1024 * 1024;
/**
 * One download's longest try, and the whole call's time with its retries: under the tool's
 * declared `timeoutMs` (540 s) with room for the delivery, so a slow host ends in a refusal.
 */
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const FETCH_BUDGET_MS = 480 * 1000;
/** Tries of the download, the first pause between them (doubling), and the longest Retry-After honoured. */
const RETRY_ATTEMPTS = 3;
const RETRY_BASE_MS = 1000;
const RETRY_AFTER_MAX_MS = 30 * 1000;
/** The answers worth asking again: the host is busy, overloaded or between deploys. */
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
/** A file name: one plain part, one known extension. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(glb|fbx|obj|png|jpg|jpeg)$/;
/** Names Windows keeps for its devices, with or without an extension. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
/** A works id as the studio writes it. */
const WORKS_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** What the agent may say about a stage; left out, a file is filed as `other`. */
const STAGES = new Set(["geometry", "texture", "lowpoly", "rig", "animation", "other"]);
const DEFAULT_STAGE = "other";
/** The longest prompt and model version kept in the record. */
const PROMPT_MAX = 2000;
const VERSION_MAX = 40;
/** How many first bytes a file's kind is checked by. */
const HEAD_BYTES = 32;
const PROVENANCE_FILE = "provenance.json";
/** A staging folder older than this was left by a call that was killed: no call runs this long. */
const STAGING_STALE_MS = 60 * 60 * 1000;

/** The codes a refusal carries, which Studio counts and the agent reads. */
export const HunyuanFailure = {
  BadUrl: "bad-url",
  NotStudioHost: "not-studio-host",
  BadName: "bad-name",
  BadWorksId: "bad-works-id",
  BadStage: "bad-stage",
  BadText: "bad-text",
  DownloadFailed: "download-failed",
  Unreachable: "unreachable",
  TooSlow: "too-slow",
  TooLarge: "too-large",
  NotGlb: "not-glb",
  WrongContent: "wrong-content",
  Cancelled: "cancelled",
  StorageError: "storage-error",
  UnknownTool: "unknown-tool",
};

const GLB_MAGIC = Buffer.from("glTF", "latin1");
const GLB_VERSION = 2;
/** A GLB's header: magic, version and length, four bytes each. */
const GLB_HEADER_BYTES = 12;
const FBX_BINARY_MAGIC = Buffer.from("Kaydara FBX Binary  \0", "latin1");
const FBX_TEXT_MAGIC = "; FBX";
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

/** A tool error the agent reads, with a code Studio counts; `retry` marks one worth trying again. */
function failure(code, message, retry) {
  return Object.assign(new Error(message), { code }, retry ? { retry } : {});
}

const startsWith = (head, magic) => head.subarray(0, magic.length).equals(magic);
/** Whether text-like bytes start as a web page or a JSON error would, not as a model. */
const looksLikePage = (head) => /^\s*[<{]/.test(head.toString("latin1"));

/** A GLB as glTF 2 writes it: its magic, version 2, and its header's length the file's own. */
function isGlb(head, size) {
  if (head.length < GLB_HEADER_BYTES || !startsWith(head, GLB_MAGIC)) return false;
  return head.readUInt32LE(4) === GLB_VERSION && head.readUInt32LE(8) === size;
}

/** Each kind of file taken, by extension: the check of its first bytes and size. */
const CONTENT_CHECKS = {
  glb: isGlb,
  fbx: (head) => startsWith(head, FBX_BINARY_MAGIC) || head.toString("latin1").startsWith(FBX_TEXT_MAGIC),
  obj: (head) => !looksLikePage(head),
  png: (head) => startsWith(head, PNG_MAGIC),
  jpg: (head) => startsWith(head, JPEG_MAGIC),
  jpeg: (head) => startsWith(head, JPEG_MAGIC),
};

/** The studio URL, checked: https, the studio's host, no credentials or port. */
function studioUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw failure(
      HunyuanFailure.BadUrl,
      "That is not a URL. Pass a glbUrl, fbxUrl or pbr*ImageUrl from the studio's works list.",
    );
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  if (!plain || url.hostname !== STUDIO_HOST) {
    throw failure(
      HunyuanFailure.NotStudioHost,
      `Only files on ${STUDIO_HOST} are taken. Use a URL from the studio's works list.`,
    );
  }
  return url;
}

/** An optional text argument, cut to `max`; null when left out, refused when it is not text. */
function optionalText(raw, max, what) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw failure(HunyuanFailure.BadText, `${what} must be text.`);
  return raw.slice(0, max);
}

/** Every argument checked, before any request: the URL, a plain name, the work, its stage and words. */
function checkArgs(raw) {
  const args = raw ?? {};
  const url = studioUrl(args.url);
  const name = args.name;
  const plainName = typeof name === "string" && FILE_NAME.test(name) && !WINDOWS_DEVICE.test(name);
  if (!plainName) throw failure(HunyuanFailure.BadName, "name must be one plain file name such as knight.glb.");
  const worksId = args.worksId;
  if (typeof worksId !== "string" || !WORKS_ID.test(worksId))
    throw failure(HunyuanFailure.BadWorksId, "worksId must be the work's id from the works list.");
  const stage = args.stage === undefined || args.stage === null || args.stage === "" ? DEFAULT_STAGE : args.stage;
  if (!STAGES.has(stage)) throw failure(HunyuanFailure.BadStage, `stage must be one of ${[...STAGES].join(", ")}.`);
  const prompt = optionalText(args.prompt, PROMPT_MAX, "prompt");
  const modelVersion = optionalText(args.modelVersion, VERSION_MAX, "modelVersion");
  return { url, name, worksId, stage, prompt, modelVersion };
}

/** The milliseconds a refusal's Retry-After asks for (seconds or a date), within RETRY_AFTER_MAX_MS. */
function retryAfterMs(header, nowMs) {
  if (!header) return undefined;
  const seconds = Number(header);
  const asked = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - nowMs;
  if (!Number.isFinite(asked)) return undefined;
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(0, asked));
}

function throwIfCancelled(signal) {
  if (signal?.aborted) throw failure(HunyuanFailure.Cancelled, "The call was cancelled.");
}

/**
 * A thrown error as one of this plugin's refusals. A file the disk refuses (Node names its system
 * call) is no fault of the host and no download fixes it; a lost connection or a timeout is worth
 * another try.
 */
function typedFailure(error) {
  if (typeof error?.code === "string" && Object.values(HunyuanFailure).includes(error.code)) return error;
  if (typeof error?.syscall === "string")
    return failure(HunyuanFailure.StorageError, `Genex could not write the file in its own storage (${error.code}).`);
  if (error?.name === "TimeoutError")
    return failure(HunyuanFailure.TooSlow, "The studio's storage did not answer in time.", { afterMs: undefined });
  return failure(HunyuanFailure.Unreachable, "The studio's storage could not be reached.", { afterMs: undefined });
}

/** The answer to one request, refused unless it is a 200 with a body of a size Genex takes. */
async function answered(io, url, signal) {
  const response = await io.fetch(url, { redirect: "error", signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    const retry = RETRY_STATUSES.has(response.status)
      ? { afterMs: retryAfterMs(response.headers.get("retry-after"), io.now()) }
      : undefined;
    const words = retry
      ? `The studio's storage answered ${response.status}.`
      : `The studio's storage answered ${response.status}: the link may have expired. Read the works list again for a fresh URL.`;
    throw failure(HunyuanFailure.DownloadFailed, words, retry);
  }
  const declared = Number(response.headers.get("content-length") ?? 0);
  // A compressed answer's length is of the compressed bytes; fetch hands over the decoded ones.
  const encoded = Boolean(response.headers.get("content-encoding"));
  if (declared > MAX_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw failure(HunyuanFailure.TooLarge, `The file is ${declared} bytes, over the ${MAX_BYTES}-byte limit.`);
  }
  return { response, declared, encoded };
}

/** Stream one answer to `file` (made new), stopping past MAX_BYTES; its size, sha256 and first bytes. */
async function saveBody(body, file) {
  const hash = createHash("sha256");
  const head = [];
  let size = 0;
  const handle = await open(file, "wx");
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw failure(HunyuanFailure.TooLarge, `The file passed the ${MAX_BYTES}-byte limit.`);
      if (size - chunk.byteLength < HEAD_BYTES) head.push(chunk.subarray(0, HEAD_BYTES));
      hash.update(chunk);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return { size, sha256: hash.digest("hex"), head: Buffer.concat(head).subarray(0, HEAD_BYTES) };
}

/** One try: download to `file`, a body shorter than its declared length is worth another try. */
async function downloadOnce(io, url, file, signal) {
  await rm(file, { force: true });
  const { response, declared, encoded } = await answered(io, url, signal);
  const saved = await saveBody(response.body, file);
  if (!encoded && declared > 0 && saved.size !== declared)
    throw failure(HunyuanFailure.DownloadFailed, "The download was cut short.", { afterMs: undefined });
  return saved;
}

/** Wait `ms` before the next try, unless the call's time or the call itself ends first. */
async function pause(io, until, signal, ms) {
  if (io.now() + ms >= until)
    throw failure(HunyuanFailure.TooSlow, "The studio's storage stayed busy; try again later.");
  await io.wait(ms, undefined, signal ? { signal } : undefined).catch(() => undefined);
  throwIfCancelled(signal);
}

/** Download the file, tried again on a busy host, a lost connection or a cut-short body, within the call's time. */
async function download(io, url, file, signal) {
  const until = io.now() + FETCH_BUDGET_MS;
  for (let tries = 1; ; tries++) {
    const left = until - io.now();
    if (left <= 0) throw failure(HunyuanFailure.TooSlow, "The studio's storage was too slow; try again later.");
    const timeout = AbortSignal.timeout(Math.min(DOWNLOAD_TIMEOUT_MS, left));
    try {
      const saved = await downloadOnce(io, url, file, signal ? AbortSignal.any([signal, timeout]) : timeout);
      throwIfCancelled(signal);
      return saved;
    } catch (error) {
      throwIfCancelled(signal);
      const typed = typedFailure(error);
      if (!typed.retry || tries >= RETRY_ATTEMPTS) throw typed;
      await pause(io, until, signal, typed.retry.afterMs ?? RETRY_BASE_MS * 2 ** (tries - 1));
    }
  }
}

/** The bytes must be the kind of file the name says: a page of HTML saved as .glb breaks Godot's import later. */
function checkContent(name, saved) {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  if (CONTENT_CHECKS[extension](saved.head, saved.size)) return;
  if (extension === "glb") throw failure(HunyuanFailure.NotGlb, "The downloaded file is not a glTF 2 GLB.");
  throw failure(HunyuanFailure.WrongContent, `The downloaded file is not a .${extension} file.`);
}

/** The provenance record that travels with the file; the address keeps no query, where a signature would sit. */
function provenance(args, name, stats, at) {
  return {
    source: "Tencent HY 3D Global web studio (hy3d.tencent.ai)",
    worksId: args.worksId,
    stage: args.stage,
    modelVersion: args.modelVersion,
    prompt: args.prompt,
    file: name,
    bytes: stats.size,
    sha256: stats.sha256,
    url: `${args.url.origin}${args.url.pathname}`,
    fetchedAt: new Date(at).toISOString(),
    terms:
      "Tencent HY 3D Terms of Service (2026-02-06): output rights assigned to the user (6.3); outputs carry visible and invisible AI marks (6.7); automated access is prohibited (4.4(g)).",
  };
}

/** Remove staging folders a killed call left behind (by the disk's own clock); a fresh one is another call's. */
async function sweepStaging(stagingRoot) {
  const names = await readdir(stagingRoot).catch(() => []);
  for (const name of names) {
    const folder = path.join(stagingRoot, name);
    const changed = await stat(folder).then(
      (info) => info.mtimeMs,
      () => Date.now(),
    );
    if (Date.now() - changed > STAGING_STALE_MS) await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Download one finished file and deliver it, with its provenance, into the game. `io` is the
 * network and clock (`fetch`, `now`, `wait`); tests pass fakes.
 */
export async function fetchModel(rawArgs, ctx, io = { fetch, now: Date.now, wait: sleep }) {
  const args = checkArgs(rawArgs);
  // The host takes a UUID for the delivery folder; worksId and stage live in provenance.json.
  const jobId = randomUUID();
  const stagingRoot = path.join(await ctx.host("storage.root"), "staging");
  await sweepStaging(stagingRoot);
  const staging = path.join(stagingRoot, jobId);
  await mkdir(staging, { recursive: true });
  try {
    const file = path.join(staging, args.name);
    const stats = await download(io, args.url.href, file, ctx.signal);
    checkContent(args.name, stats);
    const record = provenance(args, args.name, stats, io.now());
    await writeFile(path.join(staging, PROVENANCE_FILE), `${JSON.stringify(record, null, 2)}\n`, { flag: "wx" });
    throwIfCancelled(ctx.signal);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, bytes: stats.size, sha256: stats.sha256 };
  } finally {
    // Delivered or refused, nothing of this download stays in the plugin's storage.
    await rm(staging, { recursive: true, force: true });
  }
}

/** The Browser panel's check: the studio's creation page, which sends a signed-out visitor to /login. */
const SITE = { url: "https://hy3d.tencent.ai/studio/creation/role/geo", signedOut: /^\/login(\/|$)/ };

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "fetch-model") return fetchModel(args, ctx);
    throw failure(HunyuanFailure.UnknownTool, `No tool named ${name}.`);
  },
  async action(name, _args, ctx) {
    // Built beside this backend from one source (scripts/build-plugins.mjs).
    const { browserAction } = await import("./browser-check.mjs");
    return browserAction(name, SITE, ctx);
  },
});
