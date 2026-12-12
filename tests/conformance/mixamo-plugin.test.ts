/**
 * The bundled Mixamo plugin's backend: Mixamo has no API, so the agent downloads on mixamo.com in
 * the person's Chrome and the backend imports only a fresh FBX that really sits in Downloads, under
 * a plain game name, with provenance; hostile names, links, old files and files that are not FBX are
 * refused with nothing delivered and nothing left in the plugin's storage.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { importDownload, recentDownloads } from "../../src/plugins/mixamo/backend.mjs";
import { tmpDir } from "../helpers/tmp.ts";

/** The head of a binary FBX, as Mixamo saves it, and a little body. */
const FBX = Buffer.concat([Buffer.from("Kaydara FBX Binary  \0\x1a\0", "latin1"), Buffer.alloc(64, 7)]);
const ASCII_FBX = Buffer.from("; FBX 7.4.0 project file\n", "latin1");
const HOURS_3_MS = 3 * 60 * 60 * 1000;

/** A host that keeps what it was asked to deliver. */
async function context() {
  const root = await tmpDir("studio-mixamo-");
  const delivered: Record<string, Buffer> = {};
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string; jobId?: string }) => {
      if (method === "storage.root") return root;
      if (method === "assets.deliver" && args) {
        for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
        return Object.keys(delivered).map((name) => `assets/${name}`);
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  return { ctx, delivered, root };
}

/** What is left in the plugin's staging folder. */
const leftovers = (root: string) => readdir(path.join(root, "staging")).catch(() => []);

/** A home folder with a Downloads folder holding `files` (name → [age in ms, bytes]). */
async function home(files: Record<string, [number, Buffer]>) {
  const dir = await tmpDir("studio-mixamo-home-");
  const downloads = path.join(dir, "Downloads");
  await mkdir(downloads);
  for (const [name, [age, bytes]] of Object.entries(files)) {
    const file = path.join(downloads, name);
    await writeFile(file, bytes);
    const when = new Date(Date.now() - age);
    await utimes(file, when, when);
  }
  return dir;
}

const isCode = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

describe("the Mixamo plugin through the browser's Downloads", () => {
  it("lists only fresh FBX files, newest first, Mixamo's own names included", async () => {
    const dir = await home({
      "old.fbx": [HOURS_3_MS, FBX],
      "Running (1).fbx": [1000, FBX],
      "Y Bot@Idle.fbx": [0, FBX],
      "notes.txt": [0, FBX],
      "model.glb": [0, FBX],
    });
    const listed = (await recentDownloads(dir)).map((f: { file: string }) => f.file);
    assert.deepEqual(listed, ["Y Bot@Idle.fbx", "Running (1).fbx"]);
  });

  it("imports a fresh animation under the game's name, with provenance and the licence", async () => {
    const dir = await home({ "Running (1).fbx": [1000, FBX] });
    const { ctx, delivered, root } = await context();
    const answer = await importDownload(
      { file: "Running (1).fbx", name: "hero_run", kind: "animation", motion: "Running", character: "Y Bot" },
      ctx,
      dir,
    );
    assert.equal(answer.kind, "animation");
    assert.deepEqual(Object.keys(delivered).sort(), ["hero_run.fbx", "provenance.json"]);
    assert.deepEqual(delivered["hero_run.fbx"], FBX);
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.match(provenance.source, /Mixamo/);
    assert.equal(provenance.motion, "Running");
    assert.equal(provenance.downloaded, "Running (1).fbx");
    assert.match(provenance.terms, /royalty free/);
    assert.match(provenance.terms, /public repositories/);
    assert.equal(provenance.sha256, answer.sha256);
    assert.deepEqual(await leftovers(root), []);
  });

  it("takes an ASCII FBX too", async () => {
    const dir = await home({ "hero.fbx": [0, ASCII_FBX] });
    const { ctx, delivered } = await context();
    await importDownload({ file: "hero.fbx", name: "hero", kind: "character" }, ctx, dir);
    assert.deepEqual(delivered["hero.fbx"], ASCII_FBX);
  });

  const hostile: Array<[string, Record<string, unknown>, string]> = [
    ["a path out of Downloads", { file: "../secret.fbx", name: "a", kind: "animation" }, "bad-file"],
    ["a Windows path out of Downloads", { file: "..\\secret.fbx", name: "a", kind: "animation" }, "bad-file"],
    ["a drive path", { file: "C:secret.fbx", name: "a", kind: "animation" }, "bad-file"],
    ["a file that is not an FBX by name", { file: "notes.txt", name: "a", kind: "animation" }, "bad-file"],
    ["a dot file", { file: ".hidden.fbx", name: "a", kind: "animation" }, "bad-file"],
    ["an old file", { file: "old.fbx", name: "a", kind: "animation" }, "stale"],
    ["a missing file", { file: "nothing.fbx", name: "a", kind: "animation" }, "not-found"],
    ["a folder named like an FBX", { file: "folder.fbx", name: "a", kind: "animation" }, "not-found"],
    ["a page saved as an FBX", { file: "page.fbx", name: "a", kind: "animation" }, "not-fbx"],
    ["a game name with a folder", { file: "fresh.fbx", name: "../x", kind: "animation" }, "bad-name"],
    ["a Windows device as the game name", { file: "fresh.fbx", name: "nul", kind: "animation" }, "bad-name"],
    ["no kind", { file: "fresh.fbx", name: "a" }, "bad-kind"],
    ["an unknown kind", { file: "fresh.fbx", name: "a", kind: "pose" }, "bad-kind"],
    ["a motion that is not text", { file: "fresh.fbx", name: "a", kind: "animation", motion: 3 }, "bad-args"],
    [
      "a field the tool does not declare",
      { file: "fresh.fbx", name: "a", kind: "animation", path: "C:/x" },
      "bad-args",
    ],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} and delivers nothing`, async () => {
      const dir = await home({
        "old.fbx": [HOURS_3_MS, FBX],
        "fresh.fbx": [1000, FBX],
        "notes.txt": [0, FBX],
        "page.fbx": [0, Buffer.from("<html><body>Sign in</body></html>")],
      });
      await writeFile(path.join(dir, "secret.fbx"), FBX);
      await mkdir(path.join(dir, "Downloads", "folder.fbx"));
      const { ctx, delivered, root } = await context();
      await assert.rejects(importDownload(args, ctx, dir), isCode(code));
      assert.deepEqual(delivered, {});
      assert.deepEqual(await leftovers(root), []);
    });
  }

  it("refuses a link in Downloads that points elsewhere", {
    skip: process.platform === "win32" && "symlinks need privilege on Windows",
  }, async () => {
    const dir = await home({});
    const outside = path.join(dir, "outside.fbx");
    await writeFile(outside, FBX);
    await symlink(outside, path.join(dir, "Downloads", "link.fbx"));
    const { ctx, delivered } = await context();
    await assert.rejects(importDownload({ file: "link.fbx", name: "a", kind: "animation" }, ctx, dir));
    assert.deepEqual(delivered, {});
  });
});
