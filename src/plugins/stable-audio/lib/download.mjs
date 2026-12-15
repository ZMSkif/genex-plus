// One pinned file from the network to the disk: resumed where a partial download ends, its redirects
// followed by hand and only to the publisher's own hosts, never written past its pinned size, and
// kept only when its sha256 is the pinned one.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";

/** A download that receives nothing this long is stopped; the next install resumes it. */
const STALL_MS = 60 * 1000;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/;
/** Where Hugging Face sends a file's download: hosts of its own only. */
const HUGGING_FACE = "huggingface.co";
const HUGGING_FACE_FILES = ".hf.co";

/** Why a pinned file isn't here. */
export const DownloadProblem = {
  /** The network or the server: installing again resumes it. */
  Failed: "download-failed",
  /** The file online is not the pinned one. */
  Changed: "package-changed",
  /** What arrived isn't the pinned file's bytes; it was deleted. */
  Damaged: "bad-package",
};

const MESSAGE = {
  failed: (file, why) => `${file} didn't download (${why}). Install again to resume it.`,
  changed: (file) =>
    `${file} online is no longer the file this plugin pins, so nothing was installed. The plugin needs an update.`,
  damaged: (file) => `${file} arrived damaged and was deleted. Install again to download it anew.`,
  stranger: "it was sent to a host that isn't its publisher's",
  stalled: "nothing arrived for a minute",
  badRange: "it didn't resume where it stopped",
  redirects: "too many redirects",
};

const problem = (code, message) => Object.assign(new Error(message), { code });
const failed = (pinned, why) => problem(DownloadProblem.Failed, MESSAGE.failed(pinned.file, why));
const changed = (pinned) => problem(DownloadProblem.Changed, MESSAGE.changed(pinned.file));

/** The bytes of `file`, or 0 when there is none. */
export const sizeOf = (file) =>
  lstat(file).then(
    (info) => (info.isFile() ? info.size : 0),
    () => 0,
  );

async function sha256Of(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * The address a redirect from `from` may be followed to, or null: https on the same host or, from
 * Hugging Face, on Hugging Face's own file hosts, with no port, name or password in it.
 */
export function allowedRedirect(from, location) {
  if (!location || !URL.canParse(location, from)) return null;
  const start = new URL(from);
  const to = new URL(location, from);
  const plain = to.protocol === "https:" && !to.port && !to.username && !to.password;
  if (!plain) return null;
  if (to.hostname === start.hostname) return to.href;
  const fromHuggingFace = start.hostname === HUGGING_FACE || start.hostname.endsWith(HUGGING_FACE_FILES);
  const toHuggingFace = to.hostname === HUGGING_FACE || to.hostname.endsWith(HUGGING_FACE_FILES);
  return fromHuggingFace && toHuggingFace ? to.href : null;
}

/**
 * Where the answer's bytes start in the file, checked before one is written: a resumed range starts
 * where the partial download ends, and every answer is of the pinned size.
 */
export function downloadStart(pinned, status, headers, have) {
  if (status === 206) {
    const range = CONTENT_RANGE.exec(headers.get("content-range") ?? "");
    if (!range) throw failed(pinned, MESSAGE.badRange);
    if (Number(range[3]) !== pinned.bytes) throw changed(pinned);
    if (Number(range[1]) !== have) throw failed(pinned, MESSAGE.badRange);
    return have;
  }
  if (status !== 200) throw failed(pinned, `HTTP ${status}`);
  const length = headers.get("content-length");
  if (length !== null && Number(length) !== pinned.bytes) throw changed(pinned);
  return 0;
}

/** Asks for the file from byte `have` on, following the redirects {@link allowedRedirect} lets through. */
async function requested(fetchFile, pinned, have, signal) {
  // A compressed answer's length would not be the file's.
  const headers = { "accept-encoding": "identity", ...(have > 0 ? { range: `bytes=${have}-` } : {}) };
  let url = pinned.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchFile(url, { headers, redirect: "manual", signal });
    if (!REDIRECTS.has(response.status)) return response;
    await response.body?.cancel().catch(() => {});
    const next = allowedRedirect(url, response.headers.get("location"));
    if (!next) throw failed(pinned, MESSAGE.stranger);
    url = next;
  }
  throw failed(pinned, MESSAGE.redirects);
}

/** A signal that aborts once nothing has arrived for {@link STALL_MS}; `arm` starts the wait anew. */
function stallWatch(later) {
  const controller = new AbortController();
  let cancel = () => {};
  const arm = () => {
    cancel();
    cancel = later(STALL_MS, () => controller.abort());
  };
  arm();
  return { signal: controller.signal, arm, stop: () => cancel() };
}

/** Appends (or, from 0, writes) the body to `file`, never past the pinned size. */
async function writeBody(body, file, pinned, from, onBytes) {
  const out = createWriteStream(file, { flags: from > 0 ? "a" : "w" });
  let written = from;
  onBytes(written);
  try {
    for await (const chunk of body) {
      if (written + chunk.length > pinned.bytes) throw changed(pinned);
      written += chunk.length;
      if (!out.write(chunk)) await once(out, "drain");
      onBytes(written);
    }
  } finally {
    out.end();
    await finished(out).catch(() => {});
  }
}

/** What went wrong with a transfer, as a typed problem; a cancelled one stays the abort it is. */
function transferProblem(pinned, error, stall, signal) {
  if (signal.aborted || typeof error?.code === "string") return error;
  return failed(pinned, stall.signal.aborted ? MESSAGE.stalled : String(error?.message ?? error));
}

async function transfer(deps, pinned, file, have, { signal, onBytes }) {
  const stall = stallWatch(deps.later);
  try {
    const either = AbortSignal.any([signal, stall.signal]);
    const response = await requested(deps.fetch, pinned, have, either);
    const from = downloadStart(pinned, response.status, response.headers, have);
    if (!response.body) throw failed(pinned, `HTTP ${response.status}`);
    const progress = (bytes) => {
      stall.arm();
      onBytes(bytes);
    };
    await writeBody(response.body, file, pinned, from, progress);
  } catch (error) {
    throw transferProblem(pinned, error, stall, signal);
  } finally {
    stall.stop();
  }
}

/** The bytes a partial download already has; a file larger than the pinned one starts over. */
async function partialBytes(file, pinned) {
  const have = await sizeOf(file);
  if (have <= pinned.bytes) return have;
  await rm(file, { force: true });
  return 0;
}

/**
 * The pinned file at `file`: downloaded or resumed, then checked by size and digest. Damaged bytes
 * and those of a changed file are deleted; a cut-off download stays for the next install.
 */
export async function fetchPinned(deps, pinned, file, { signal, onBytes }) {
  await mkdir(path.dirname(file), { recursive: true });
  const have = await partialBytes(file, pinned);
  onBytes(have);
  if (have < pinned.bytes)
    await transfer(deps, pinned, file, have, { signal, onBytes }).catch(async (error) => {
      if (error?.code === DownloadProblem.Changed) await rm(file, { force: true });
      throw error;
    });
  signal.throwIfAborted();
  if ((await sizeOf(file)) < pinned.bytes) throw failed(pinned, MESSAGE.badRange);
  if ((await sha256Of(file)) === pinned.sha256) return;
  await rm(file, { force: true });
  throw problem(DownloadProblem.Damaged, MESSAGE.damaged(pinned.file));
}
