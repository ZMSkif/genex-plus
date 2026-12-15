/**
 * The repository's way to start Blender (`scripts/blender-own-profile.ts`), on a stand-in program: it
 * never runs in the person's Blender user folder, whatever their environment says.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runInOwnProfile } from "../../scripts/blender-own-profile.ts";
import { tmpDir } from "../helpers/tmp.ts";

/** Stands in for Blender: says which of its variables it got and what its user folder holds. */
const STAND_IN = `
const { readdirSync } = require("node:fs");
const given = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^blender_/i.test(name)));
console.log(JSON.stringify({ given, held: readdirSync(given.BLENDER_USER_RESOURCES) }));
`;

const says = async (parent: NodeJS.ProcessEnv) =>
  JSON.parse(await runInOwnProfile(process.execPath, ["-e", STAND_IN], parent)) as {
    given: Record<string, string>;
    held: string[];
  };

describe("starting Blender for a repository script", () => {
  it("gives it a new, empty folder and none of the person's own", async () => {
    const person = await tmpDir("person-blender-");
    await writeFile(path.join(person, "userpref.blend"), "theirs");
    const parent = {
      ...process.env,
      BLENDER_USER_RESOURCES: person,
      BLENDER_USER_EXTENSIONS: person,
      blender_user_config: person,
    };
    const [first, second] = [await says(parent), await says(parent)];
    for (const { given, held } of [first, second]) {
      assert.deepEqual(Object.keys(given), ["BLENDER_USER_RESOURCES"]);
      assert.notEqual(given.BLENDER_USER_RESOURCES, person);
      assert.deepEqual(held, []);
    }
    assert.notEqual(first.given.BLENDER_USER_RESOURCES, second.given.BLENDER_USER_RESOURCES);
    assert.deepEqual(await readdir(person), ["userpref.blend"]);
  });

  it("removes the folder when the program is done, also when it fails", async () => {
    const { given } = await says(process.env);
    assert.equal(existsSync(given.BLENDER_USER_RESOURCES ?? tmpdir()), false);
    const before = (await readdir(tmpdir())).filter((name) => name.startsWith("blender-own-"));
    await assert.rejects(runInOwnProfile(process.execPath, ["-e", "process.exit(3)"]));
    const after = (await readdir(tmpdir())).filter((name) => name.startsWith("blender-own-"));
    assert.deepEqual(after, before);
  });
});
