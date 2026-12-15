/**
 * Starts Blender for a repository script with a user folder of its own, never the person's: a script
 * that resets Blender (`read_factory_settings`) empties the packages of the add-ons in whatever user
 * folder it runs with, and the person's add-ons then fail until their next normal start.
 */
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
/** The one variable that moves all of Blender's user folders; each `BLENDER_USER_<kind>` overrides it for one. */
const OWN_FOLDER = "BLENDER_USER_RESOURCES";
const BLENDER_VARIABLE = /^BLENDER_/i;
const MAX_OUTPUT_BYTES = 16 * 1024 ** 2;

/** Run `program` with a new, empty Blender user folder, removed afterwards; answers what it printed. */
export async function runInOwnProfile(
  program: string,
  args: readonly string[],
  parent: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), "blender-own-")));
  // Nothing the person set for their own Blender comes along: one such variable names one of its folders.
  const inherited = Object.entries(parent).filter(([name]) => !BLENDER_VARIABLE.test(name));
  const env = { ...Object.fromEntries(inherited), [OWN_FOLDER]: profile };
  try {
    const { stdout } = await run(program, [...args], { env, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true });
    return stdout;
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}
