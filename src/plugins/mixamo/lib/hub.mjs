// The Hugging Face dataset that holds the Mixamo library, pinned to one revision: every address is
// built from fixed parts, redirects stay on the Hub's own hosts, and a file is taken only when its
// bytes match the hash huggingface.co names for it. Nothing signs in here.
import { createHash } from "node:crypto";

const HUB = "huggingface.co";
/** Where the Hub's large files come from, after its redirect. */
const HUB_FILES = ".hf.co";
const DATASET = "Linzhan/Mixamo-Animations-Characters";
export const REVISION = "7f134bc734557b1d9516cb476d25ea1f577e45c1";
const BASE = `https://${HUB}/datasets/${DATASET}/resolve/${REVISION}/`;
/** Where one file of the pinned revision is. */
export const addressOf = (name) => BASE + name.split("/").map(encodeURIComponent).join("/");
/** The dataset's page for a person. */
export const LIBRARY_PAGE = `https://${HUB}/datasets/${DATASET}`;

/** The codes a refusal carries, which the page and agents tell apart. */
export const LibraryFailure = Object.freeze({
  BadQuery: "bad-query",
  BadId: "bad-id",
  BadView: "bad-view",
  BadOffset: "bad-offset",
  BadLimit: "bad-limit",
  NotThere: "not-there",
  Unreachable: "unreachable",
  LibraryError: "library-error",
  Corrupt: "corrupt",
  Cancelled: "cancelled",
});

/** One file's longest wait: the largest character is 142 MB. */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_REDIRECTS = 4;
const ATTEMPTS = 3;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const GIT_BLOB_HEX = /^[0-9a-f]{40}$/;

/** An Error with a code; `isPassing` marks one worth asking again. */
export function failure(code, message, isPassing = false) {
  return Object.assign(new Error(message), { code, isPassing });
}

/** The address a redirect may be followed to, or null: https on the Hub or its file servers, nothing else in it. */
export function allowedHop(from, location) {
  if (!location || !URL.canParse(location, from)) return null;
  const to = new URL(location, from);
  const isPlain = to.protocol === "https:" && !to.username && !to.password && !to.port;
  return isPlain && (to.hostname === HUB || to.hostname.endsWith(HUB_FILES)) ? to.href : null;
}

/** The hash the Hub names for a file: sha256 of a large one, git's own of a small one; null for neither. */
function namedHash(response) {
  const named = response.headers.get("x-linked-etag")?.replaceAll('"', "") ?? "";
  return SHA256_HEX.test(named) || GIT_BLOB_HEX.test(named) ? named : null;
}

function matchesHash(bytes, named) {
  if (SHA256_HEX.test(named)) return createHash("sha256").update(bytes).digest("hex") === named;
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === named;
}

async function readCapped(body, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) throw failure(LibraryFailure.LibraryError, "The library sent more than Genex takes.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Why an answer that is not the file or a redirect ends the try. */
function refusal(status) {
  const isBusy = status === 429 || status >= 500;
  return failure(LibraryFailure.LibraryError, `The library answered ${status}.`, isBusy);
}

/** Follow the address to the answer that holds the file, and the hash the Hub named on the way. */
async function follow(fetchFile, name, signal) {
  let url = addressOf(name);
  let hash = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetchFile(url, { redirect: "manual", signal });
    // Only the Hub itself says what a file's hash is, never the server its bytes come from.
    if (new URL(url).hostname === HUB) hash ??= namedHash(response);
    if (response.ok && response.body) return { body: response.body, hash };
    await response.body?.cancel().catch(() => undefined);
    if (response.status < 300 || response.status >= 400) throw refusal(response.status);
    url = allowedHop(url, response.headers.get("location"));
    if (!url) throw failure(LibraryFailure.LibraryError, "The library sent Genex to an address it does not take.");
  }
  throw failure(LibraryFailure.LibraryError, "The library redirects too many times.");
}

/** One try at a file: its bytes, held against the hash the Hub named. */
async function fetchOnce(fetchFile, name, maxBytes, signal) {
  const { body, hash } = await follow(fetchFile, name, signal);
  if (!hash) throw failure(LibraryFailure.LibraryError, "The library named no hash for the file.");
  const bytes = await readCapped(body, maxBytes);
  if (!matchesHash(bytes, hash)) throw failure(LibraryFailure.Corrupt, "The file arrived damaged.", true);
  return bytes;
}

const CODES = new Set(Object.values(LibraryFailure));
const typedFailure = (error) =>
  CODES.has(error?.code) ? error : failure(LibraryFailure.Unreachable, "The library could not be reached.", true);

/** The bytes of one file of the dataset, asked for again when the trouble may pass. */
export async function readFileOf(fetchFile, name, maxBytes, signal) {
  for (let attempt = 1; ; attempt++) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      return await fetchOnce(fetchFile, name, maxBytes, signal ? AbortSignal.any([signal, timeout]) : timeout);
    } catch (error) {
      if (signal?.aborted) throw failure(LibraryFailure.Cancelled, "The call was cancelled.");
      const typed = typedFailure(error);
      if (!typed.isPassing || attempt >= ATTEMPTS) throw typed;
    }
  }
}
