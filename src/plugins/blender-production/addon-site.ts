/**
 * The official add-on site, extensions.blender.org: what it offers for one Blender on one system, and
 * one archive's bytes. An archive counts only when its size and SHA-256 are the listing's. Agents never
 * reach this: every call starts with the person's press on the plugin's page.
 */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { MINUTE_MS } from "../../shared/duration.ts";
import { AddonProblem, problem } from "./addon-problem.ts";
import { ADDONS, MIB } from "./addons.ts";

/** The site's host, the only one the plugin talks to. */
export const ADDON_SITE = "extensions.blender.org";
const LISTING_URL = `https://${ADDON_SITE}/api/v1/extensions/`;
/** The site's own hosts an archive may be redirected to. */
const SITE_HOST = /(^|\.)blender\.org$/;
const MAX_REDIRECTS = 4;
const MAX_LISTING_BYTES = 16 * MIB;
const MAX_ARCHIVE_BYTES = 512 * MIB;
const LISTING_TIMEOUT_MS = 2 * MINUTE_MS;
const ARCHIVE_TIMEOUT_MS = 15 * MINUTE_MS;
const ADDON_TYPE = "add-on";
const SHA256 = /^sha256:([0-9a-f]{64})$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;
/** How the site names this computer's system. */
const SITE_PLATFORM: Readonly<Record<string, string>> = {
  "win32-x64": "windows-x64",
  "win32-arm64": "windows-arm64",
  "darwin-arm64": "macos-arm64",
  "darwin-x64": "macos-x64",
  "linux-x64": "linux-x64",
  "linux-arm64": "linux-arm64",
};

/** One add-on as the site offers it: its version and where its archive is. */
export interface Release {
  version: string;
  url: string;
  sha256: string;
  bytes: number;
}

/** What the site offers of the catalogue, by add-on id; a blocked one carries the site's reason. */
export type Listing = Readonly<Record<string, Release | { blocked: string }>>;

/** How this file reaches the site; tests answer in its place. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

type Fields = Record<string, unknown>;
const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `5.10.1` as numbers; a part left out is 0. */
const numbers = (version: string) => version.split(".").map((part) => Number.parseInt(part, 10) || 0);

/** Whether `version` is at least `least`, part by part. */
function atLeast(version: string, least: string): boolean {
  const [have, need] = [numbers(version), numbers(least)];
  const at = [0, 1, 2].find((index) => (have[index] ?? 0) !== (need[index] ?? 0));
  return at === undefined || (have[at] ?? 0) > (need[at] ?? 0);
}

/** Whether the entry is an add-on for this Blender on this system; `blender_version_max` is the first one it is not for. */
function fits(entry: Fields, blender: string, platform: string): boolean {
  const { type, platforms, blender_version_min: least, blender_version_max: limit } = entry;
  if (type !== ADDON_TYPE || typeof least !== "string" || !atLeast(blender, least)) return false;
  if (typeof limit === "string" && limit && atLeast(blender, limit)) return false;
  return !Array.isArray(platforms) || platforms.length === 0 || platforms.includes(platform);
}

/** The entry's archive, or null when the site describes it in a way this file does not trust. */
function releaseOf(entry: Fields): Release | null {
  const { version, archive_url: url, archive_hash: hash, archive_size: bytes } = entry;
  const sha256 = SHA256.exec(String(hash))?.[1];
  if (typeof version !== "string" || !VERSION.test(version) || typeof url !== "string" || !sha256) return null;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_ARCHIVE_BYTES) return null;
  const at = URL.canParse(url) ? new URL(url) : null;
  return at?.protocol === "https:" && at.host === ADDON_SITE ? { version, url, sha256, bytes } : null;
}

const isCatalogued = (id: unknown): id is string => typeof id === "string" && Object.hasOwn(ADDONS, id);
const entriesOf = (value: unknown) => (Array.isArray(value) ? value.filter(isFields) : []);

/** The newest release in the listing for each catalogued add-on that fits this computer. */
function newestReleases(entries: readonly Fields[], blender: string, platform: string): Map<string, Release> {
  const found = new Map<string, Release>();
  for (const entry of entries) {
    if (!isCatalogued(entry.id) || !fits(entry, blender, platform)) continue;
    const release = releaseOf(entry);
    const known = found.get(entry.id);
    if (release && (!known || atLeast(release.version, known.version))) found.set(entry.id, release);
  }
  return found;
}

/** The catalogue's add-ons in the site's answer, the ones the site blocks marked so. */
export function parseListing(answer: unknown, blender: string, platform: string): Listing {
  if (!isFields(answer) || !Array.isArray(answer.data)) throw problem(AddonProblem.SiteAnswer);
  const blocked = entriesOf(answer.blocklist).flatMap(({ id, reason }) =>
    isCatalogued(id) ? [[id, { blocked: String(reason ?? "") }] as const] : [],
  );
  return Object.fromEntries([...newestReleases(entriesOf(answer.data), blender, platform), ...blocked]);
}

/** The URL a redirect leads to, when it stays on the site's own hosts. */
function redirected(from: string, response: Response): string {
  const target = response.headers.get("location") ?? "";
  const next = URL.canParse(target, from) ? new URL(target, from) : null;
  if (next?.protocol !== "https:" || !SITE_HOST.test(next.hostname))
    throw problem(AddonProblem.SiteElsewhere, { host: next?.hostname ?? "" });
  return next.href;
}

/** The site's answer at `url`, following only redirects that stay on its own hosts. */
async function answerAt(fetch: Fetch, url: string, signal: AbortSignal): Promise<Response> {
  let at = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(at, { redirect: "manual", signal }).catch(() => {
      throw problem(signal.aborted ? AddonProblem.Stopped : AddonProblem.SiteUnreachable);
    });
    if (response.ok && response.body) return response;
    await response.body?.cancel().catch(() => undefined);
    const isRedirect = response.status >= 300 && response.status < 400;
    if (!isRedirect) throw problem(AddonProblem.SiteRefused, { status: response.status });
    at = redirected(at, response);
  }
  throw problem(AddonProblem.SiteRefused, { status: 310 });
}

/** An answer's bytes as they come. A connection that breaks off or takes too long is the site's problem, not ours. */
async function* bytesOf(response: Response, stopped: AbortSignal): AsyncGenerator<Uint8Array> {
  try {
    for await (const chunk of response.body ?? []) yield chunk;
  } catch {
    throw problem(stopped.aborted ? AddonProblem.Stopped : AddonProblem.SiteBroke);
  }
}

/** Read what the site offers for this Blender, asking as Blender itself does. */
export async function readListing(
  fetch: Fetch,
  blender: string,
  system: string,
  signal: AbortSignal,
): Promise<Listing> {
  const platform = SITE_PLATFORM[system] ?? system;
  const query = new URLSearchParams({ platform, blender_version: blender });
  const within = AbortSignal.any([signal, AbortSignal.timeout(LISTING_TIMEOUT_MS)]);
  const response = await answerAt(fetch, `${LISTING_URL}?${query}`, within);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of bytesOf(response, signal)) {
    total += chunk.byteLength;
    if (total > MAX_LISTING_BYTES) throw problem(AddonProblem.SiteAnswer);
    chunks.push(chunk);
  }
  let answer: unknown;
  try {
    answer = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw problem(AddonProblem.SiteAnswer);
  }
  return parseListing(answer, blender, platform);
}

/** Write the release's archive to the new file `target`; refused when it is not the listing's bytes. */
export async function downloadRelease(fetch: Fetch, release: Release, target: string, signal: AbortSignal) {
  const within = AbortSignal.any([signal, AbortSignal.timeout(ARCHIVE_TIMEOUT_MS)]);
  const response = await answerAt(fetch, release.url, within);
  const file = await open(target, "wx", 0o600);
  const hash = createHash("sha256");
  let total = 0;
  try {
    for await (const chunk of bytesOf(response, signal)) {
      total += chunk.byteLength;
      if (total > release.bytes) throw problem(AddonProblem.BadDownload);
      hash.update(chunk);
      await file.writeFile(chunk);
    }
  } finally {
    await file.close();
  }
  if (total !== release.bytes || hash.digest("hex") !== release.sha256) throw problem(AddonProblem.BadDownload);
}
