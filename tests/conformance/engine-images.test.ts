/**
 * A picture an engine's image tool saved in its own folder comes into the session's folder under
 * assets/<engine>/<uuid>/; nothing outside that folder, and nothing that is not a picture, is ever
 * copied. Only the pictures changed since a turn began are found in it.
 */
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { utimes } from "node:fs/promises";
import { EngineId } from "../../src/shared/providers.ts";
import { bringPicture, picturesSince } from "../../src/substrate/engines/engine-images.ts";
import { tmpDir } from "../helpers/tmp.ts";

/** A whole PNG's opening and closing (IEND), and a whole JPEG's (start and end of image). */
const IEND = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, ...IEND]);
const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 0xff, 0xd9]);

/** Codex's case: a picture must sit inside the home's generated_images. */
const bringCodexImage = (file: unknown, home: string, cwd: string) =>
  bringPicture(file, path.join(home, "generated_images"), cwd, EngineId.Codex);

async function setting() {
  const root = await realpath(await tmpDir("engine-images-"));
  const home = path.join(root, "home");
  const thread = path.join(home, "generated_images", "thread-1");
  const cwd = path.join(root, "game");
  await mkdir(thread, { recursive: true });
  await mkdir(cwd, { recursive: true });
  return { root, home, thread, cwd };
}

describe("Codex's pictures", () => {
  it("brings a finished picture into assets/codex/<uuid>/ with its bytes", async () => {
    const { home, thread, cwd } = await setting();
    await writeFile(path.join(thread, "call-1.png"), PNG);
    const landed = await bringCodexImage(path.join(thread, "call-1.png"), home, cwd);
    assert.match(landed ?? "", /^assets\/codex\/[0-9a-f-]{36}\/call-1\.png$/);
    assert.deepEqual([...(await readFile(path.join(cwd, ...(landed ?? "").split("/"))))], [...PNG]);
    const jpeg = path.join(thread, "call-2.jpg");
    await writeFile(jpeg, JPEG);
    assert.ok(await bringCodexImage(jpeg, home, cwd));
  });

  const refused: Array<[string, (s: Awaited<ReturnType<typeof setting>>) => Promise<unknown>]> = [
    ["a path that is not text", async () => 42],
    ["a relative path", async () => "generated_images/thread-1/x.png"],
    [
      "a file elsewhere in the home",
      async ({ home }) => {
        await writeFile(path.join(home, "auth.png"), PNG);
        return path.join(home, "auth.png");
      },
    ],
    [
      "a path that climbs out of generated_images",
      async ({ thread, home }) => {
        await writeFile(path.join(home, "secret.png"), PNG);
        return `${thread}${path.sep}..${path.sep}..${path.sep}secret.png`;
      },
    ],
    [
      "a file that is not a picture",
      async ({ thread }) => {
        await writeFile(path.join(thread, "fake.png"), "not a picture");
        return path.join(thread, "fake.png");
      },
    ],
    [
      "a picture still being written (no end of image yet)",
      async ({ thread }) => {
        await writeFile(path.join(thread, "half.jpg"), Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9]));
        return path.join(thread, "half.jpg");
      },
    ],
    [
      "a name without a picture's extension",
      async ({ thread }) => {
        await writeFile(path.join(thread, "notes.txt"), PNG);
        return path.join(thread, "notes.txt");
      },
    ],
    ["a file that is not there", async ({ thread }) => path.join(thread, "gone.png")],
  ];
  for (const [what, make] of refused) {
    it(`leaves ${what} and writes nothing`, async () => {
      const s = await setting();
      assert.equal(await bringCodexImage(await make(s), s.home, s.cwd), null);
      assert.deepEqual(await readdir(s.cwd), []);
    });
  }

  it("does not follow a link in generated_images to a picture outside it", {
    skip: process.platform === "win32" ? "symlinks need extra rights on Windows" : false,
  }, async () => {
    const s = await setting();
    await writeFile(path.join(s.root, "outside.png"), PNG);
    await symlink(path.join(s.root, "outside.png"), path.join(s.thread, "link.png"));
    assert.equal(await bringCodexImage(path.join(s.thread, "link.png"), s.home, s.cwd), null);
    assert.deepEqual(await readdir(s.cwd), []);
  });

  it("finds only the pictures directly in a folder that changed since the turn began", async () => {
    const s = await setting();
    const since = Date.now();
    const old = path.join(s.thread, "old.jpg");
    await writeFile(old, JPEG);
    await utimes(old, new Date(since - 60_000), new Date(since - 60_000));
    await writeFile(path.join(s.thread, "coin_123.jpg"), JPEG);
    await writeFile(path.join(s.thread, "notes.md"), "words");
    await mkdir(path.join(s.thread, "scratch"), { recursive: true });
    await writeFile(path.join(s.thread, "scratch", "inner.png"), PNG);
    assert.deepEqual(await picturesSince(s.thread, since), [path.join(s.thread, "coin_123.jpg")]);
    assert.deepEqual(await picturesSince(path.join(s.root, "missing"), since), []);
  });
});
