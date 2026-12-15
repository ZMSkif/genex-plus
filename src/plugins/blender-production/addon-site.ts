/**
 * The official add-on site, extensions.blender.org: what it offers for one Blender on one system, and
 * one archive's bytes. An archive counts only when its size and SHA-256 are the listing's. Agents never
 * reach this: every call starts with the person's press on the plugin's page.
 */
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { MINUTE_MS } from "../../shared/duration.ts";
import { AddonProblem, problem } from "./addon-problem.ts";
import { ADDON_ID, type Addon, ADDONS, isKnownAddon, LIBRARY_GROUP, MIB, OTHER_GROUP } from "./addons.ts";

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
const LIBRARY_TYPE = "asset-library";
/** The most one search answers, and how long a name or a line may be. */
const MAX_FOUND = 100;
const MAX_NAME = 80;
const MAX_LINE = 160;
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

/** Whether the entry is an extension this plugin brings in: an add-on or an asset library, never a theme. */
const isWanted = ({ type }: Fields) => type === ADDON_TYPE || type === LIBRARY_TYPE;

/** Whether the entry is for this Blender on this system; `blender_version_max` is the first one it is not for. */
function fits(entry: Fields, blender: string, platform: string): boolean {
  const { platforms, blender_version_min: least, blender_version_max: limit } = entry;
  if (!isWanted(entry) || typeof least !== "string" || !atLeast(blender, least)) return false;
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

const entriesOf = (value: unknown) => (Array.isArray(value) ? value.filter(isFields) : []);

/** The newest release in the listing for each known add-on that fits this computer. */
function newestReleases(entries: readonly Fields[], blender: string, platform: string): Map<string, Release> {
  const found = new Map<string, Release>();
  for (const entry of entries) {
    if (!isKnownAddon(entry.id) || !fits(entry, blender, platform)) continue;
    const release = releaseOf(entry);
    const known = found.get(entry.id);
    if (release && (!known || atLeast(release.version, known.version))) found.set(entry.id, release);
  }
  return found;
}

/** The known add-ons in the site's answer, the ones the site blocks marked so. */
export function parseListing(answer: unknown, blender: string, platform: string): Listing {
  if (!isFields(answer) || !Array.isArray(answer.data)) throw problem(AddonProblem.SiteAnswer);
  const blocked = entriesOf(answer.blocklist).flatMap(({ id, reason }) =>
    isKnownAddon(id) ? [[id, { blocked: String(reason ?? "") }] as const] : [],
  );
  return Object.fromEntries([...newestReleases(entriesOf(answer.data), blender, platform), ...blocked]);
}

/** The site's words on one line, cut to what a row or a confirmation can show. */
const plainWords = (value: unknown, most: number) =>
  String(value ?? "")
    .replaceAll(/[\p{Cc}\p{Cf}\s]+/gu, " ")
    .trim()
    .slice(0, most);

/** An entry as the catalogue would describe it. */
function described(entry: Fields, bytes: number): Addon {
  const permissions = isFields(entry.permissions) ? entry.permissions : {};
  return {
    name: plainWords(entry.name, MAX_NAME) || String(entry.id),
    group: entry.type === LIBRARY_TYPE ? LIBRARY_GROUP : OTHER_GROUP,
    line: plainWords(entry.tagline, MAX_LINE),
    blender: String(entry.blender_version_min),
    bytes,
    network: Boolean(permissions.network),
  };
}

/** How well an entry fits: 0 when a word is in none of its texts; a word its name has whole counts most. */
function fitOf(entry: Fields, words: readonly string[]): number {
  const name = `${entry.id} ${entry.name}`.toLowerCase();
  const all = `${name} ${entry.tagline} ${Array.isArray(entry.tags) ? entry.tags.join(" ") : ""}`.toLowerCase();
  if (!words.every((word) => all.includes(word))) return 0;
  const parts = new Set(name.split(/[^\p{L}\p{N}]+/u));
  const inName = (word: string) => Number(name.includes(word)) + Number(parts.has(word));
  return words.reduce((sum, word) => sum + inName(word), 1);
}

/** The site's extensions for this computer that hold every word, the best fit first; blocked ones are left out. */
export function searchListing(
  answer: unknown,
  blender: string,
  platform: string,
  query: string,
): Record<string, Addon> {
  if (!isFields(answer) || !Array.isArray(answer.data)) throw problem(AddonProblem.SiteAnswer);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const blocked = new Set(entriesOf(answer.blocklist).map(({ id }) => id));
  const found = entriesOf(answer.data).flatMap((entry) => {
    const { id } = entry;
    if (typeof id !== "string" || !ADDON_ID.test(id) || blocked.has(id) || !fits(entry, blender, platform)) return [];
    const [release, fit] = [releaseOf(entry), fitOf(entry, words)];
    const addon = Object.hasOwn(ADDONS, id) ? ADDONS[id] : release && described(entry, release.bytes);
    return release && fit && addon ? [{ id, fit, addon }] : [];
  });
  const best = found.sort((a, b) => b.fit - a.fit || a.addon.name.localeCompare(b.addon.name)).slice(0, MAX_FOUND);
  return Object.fromEntries(best.map(({ id, addon }) => [id, addon]));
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

/** How the site names this computer's system; the system's own name when it has none. */
export const sitePlatform = (system: string) => SITE_PLATFORM[system] ?? system;

/** Read the site's whole listing for this Blender, asking as Blender itself does. */
export async function readSite(fetch: Fetch, blender: string, system: string, signal: AbortSignal): Promise<unknown> {
  const platform = sitePlatform(system);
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
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw problem(AddonProblem.SiteAnswer);
  }
}

/** Read what the site offers of the known add-ons for this Blender. */
export async function readListing(fetch: Fetch, blender: string, system: string, signal: AbortSignal) {
  return parseListing(await readSite(fetch, blender, system, signal), blender, sitePlatform(system));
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
