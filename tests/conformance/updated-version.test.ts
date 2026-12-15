/**
 * After an update the sidebar says which version now runs, with What's new, until the person
 * answers it (`renderer/updated-version.ts`). Genex Plus updated itself in silence, so nothing on
 * screen told its owner that a new version was running.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { STORAGE_KEYS } from "../../src/renderer/storage.ts";
import { releaseNotesUrl, unseenVersion, versionAnswered } from "../../src/renderer/updated-version.ts";

function storageOf(kept: Record<string, string> = {}) {
  const map = new Map(Object.entries(kept));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
  };
}

describe("the version an update brought", () => {
  it("is told at every launch until the person answers it, then stays away until the next one", () => {
    const storage = storageOf({ [STORAGE_KEYS.versionSeen]: "0.2.1411" });
    assert.equal(unseenVersion("0.2.1412", storage), "0.2.1412");
    assert.equal(unseenVersion("0.2.1412", storage), "0.2.1412", "a launch that was not answered");
    versionAnswered("0.2.1412", storage);
    assert.equal(unseenVersion("0.2.1412", storage), null);
    assert.equal(unseenVersion("0.2.1413", storage), "0.2.1413");
  });

  it("is told once on a profile used before versions were kept", () => {
    assert.equal(unseenVersion("0.2.1412", storageOf({ [STORAGE_KEYS.welcomed]: "1" })), "0.2.1412");
  });

  it("is no update on a fresh install, and the next one is", () => {
    const storage = storageOf();
    assert.equal(unseenVersion("0.2.1412", storage), null);
    assert.equal(unseenVersion("0.2.1413", storage), "0.2.1413");
  });

  it("says nothing for a development build, or with nowhere to keep the answer", () => {
    assert.equal(unseenVersion(null, storageOf({ [STORAGE_KEYS.welcomed]: "1" })), null);
    assert.equal(unseenVersion("0.2.1412", null), null);
  });

  it("opens that version's own release page", () => {
    assert.equal(releaseNotesUrl("0.2.1412"), "https://github.com/ZMSkif/genex-plus/releases/tag/v0.2.1412");
    assert.equal(releaseNotesUrl(null), "https://github.com/ZMSkif/genex-plus/releases");
  });
});
