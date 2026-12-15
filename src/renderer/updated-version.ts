/**
 * Whether this launch runs a version the person has not been told of: the sidebar's "Updated to
 * 0.2.1412" line with What's new, which waits until it is pressed or dismissed. A profile's first
 * version is no update; one that was used before versions were kept (`welcomed`) is told once.
 */
import { type KeyValueStorage, readText, STORAGE_KEYS, writeText } from "./storage.ts";

/** Where each release says what changed. */
const RELEASES_PAGE = "https://github.com/ZMSkif/genex-plus/releases";

/** The release page of `version`; every release for a build with no version of its own. */
export const releaseNotesUrl = (version: string | null): string =>
  version ? `${RELEASES_PAGE}/tag/v${version}` : RELEASES_PAGE;

/** The version to tell the person of, or null: a development build, one already answered, or a first launch. */
export function unseenVersion(version: string | null, storage: KeyValueStorage | null): string | null {
  if (!version || !storage) return null;
  const seen = readText(STORAGE_KEYS.versionSeen, storage);
  if (seen === version) return null;
  const usedBefore = seen !== null || readText(STORAGE_KEYS.welcomed, storage) !== null;
  if (usedBefore) return version;
  versionAnswered(version, storage);
  return null;
}

/** The person has been told of `version`: its line stays away. */
export function versionAnswered(version: string, storage: KeyValueStorage | null): void {
  writeText(STORAGE_KEYS.versionSeen, version, storage);
}
