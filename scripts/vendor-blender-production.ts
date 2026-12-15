/**
 * Copy the skills and scripts the Blender Production plugin ships from local clones of their two
 * repositories, byte for byte at the pinned commits, and record each file's sha256 in `vendor.json`.
 *
 *   node scripts/vendor-blender-production.ts <blender-skills clone> <blender-game-skills clone> [blender program]
 *
 * With a Blender program it also asks every shipped script's own parser for its arguments and writes
 * `catalog.json`. To move to newer commits, change `REPOS` here, run it with Blender, read the diff
 * of every script, then check `policy.ts` against the new arguments. It reads the clones through
 * `git show`, so a checkout's line endings never reach the copy.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { runInOwnProfile } from "./blender-own-profile.ts";

const run = promisify(execFile);
const PLUGIN = path.resolve("src/plugins/blender-production");
const VENDOR = path.join(PLUGIN, "vendor");
const MAX_FILE_BYTES = 4 * 1024 ** 2;

interface Repo {
  /** The folder it is copied into, under `vendor/`. */
  id: string;
  url: string;
  commit: string;
  /** Whether a file of the repository is shipped. */
  ships: (file: string) => boolean;
}

/** Skills that have no use for an agent inside Genex: see the plugin's section in docs/plugins.md. */
const LEFT_OUT_SKILLS = ["blender-addon-development", "blender-video-editing", "blender-pipeline-automation"];
/** References about engines the plugin does not serve. */
const OTHER_ENGINES = /\/references\/(roblox|unity|unreal|realtime-engines)\.md$/;
/** The script that starts Blender itself; Genex's native job does that. */
const RUNNER = "run_in_blender.py";
/** Needs Pillow, which Blender's Python lacks; the plugin's own `compare.py` does its work. */
const NEEDS_PILLOW = "compose_review.py";

/** A skill's text and its references, and its scripts without the helper every skill repeats. */
function isSkillFile(file: string): boolean {
  if (OTHER_ENGINES.test(file)) return false;
  if (/^skills\/[^/]+\/(SKILL\.md|references\/[^/]+\.md)$/.test(file)) return true;
  const script = /^skills\/[^/]+\/scripts\/([^/]+\.py)$/.exec(file)?.[1];
  return script !== undefined && !script.startsWith("_") && script !== RUNNER && script !== NEEDS_PILLOW;
}

const REPOS: readonly Repo[] = [
  {
    id: "blender-skills",
    url: "https://github.com/EL4CTEO/blender-skills",
    commit: "ab56338e2c785a959d99fbaf31424e3dbae301fd",
    ships: (file) => {
      if (file === "LICENSE" || file === "shared/_bpyx.py") return true;
      return isSkillFile(file) && !LEFT_OUT_SKILLS.includes(file.split("/")[1] ?? "");
    },
  },
  {
    id: "blender-game-skills",
    url: "https://github.com/majidmanzarpour/blender-game-skills",
    commit: "f5a1a73aad4a75911185df76dcafd60b1a506c6d",
    ships: (file) => file === "LICENSE" || isSkillFile(file),
  },
];

async function git(clone: string, args: string[]): Promise<Buffer> {
  const { stdout } = await run("git", ["-C", clone, ...args], { encoding: "buffer", maxBuffer: MAX_FILE_BYTES });
  return stdout;
}

/** Copy one repository's shipped files; answers each file's sha256 by its path. */
async function vendor(repo: Repo, clone: string): Promise<Record<string, string>> {
  const listed = (await git(clone, ["ls-tree", "-r", "--name-only", repo.commit])).toString("utf8");
  const hashes: Record<string, string> = {};
  for (const file of listed.split("\n").filter(repo.ships).sort()) {
    const bytes = await git(clone, ["show", `${repo.commit}:${file}`]);
    const target = path.join(VENDOR, repo.id, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, bytes);
    hashes[file] = createHash("sha256").update(bytes).digest("hex");
  }
  return hashes;
}

const [skillsClone, gameClone, blender] = process.argv.slice(2);
if (!skillsClone || !gameClone) {
  console.error("Usage: node scripts/vendor-blender-production.ts <blender-skills> <blender-game-skills> [blender]");
  process.exit(2);
}
await rm(VENDOR, { recursive: true, force: true });
const record = [];
for (const [index, repo] of REPOS.entries()) {
  const files = await vendor(repo, index === 0 ? skillsClone : gameClone);
  record.push({ id: repo.id, url: repo.url, commit: repo.commit, license: "MIT", files });
  console.log(`${repo.id}: ${Object.keys(files).length} files at ${repo.commit}`);
}
await writeFile(path.join(VENDOR, "vendor.json"), `${JSON.stringify(record, null, 2)}\n`);
if (blender) {
  const catalog = path.join(PLUGIN, "catalog.json");
  const describe = path.resolve("scripts/describe-blender-tools.py");
  const args = [
    "-b",
    "--factory-startup",
    "-noaudio",
    "--python-exit-code",
    "1",
    "-P",
    describe,
    "--",
    PLUGIN,
    catalog,
  ];
  await runInOwnProfile(blender, args);
  const tools = Object.keys(JSON.parse(await readFile(catalog, "utf8")));
  console.log(`catalog.json: ${tools.length} tools`);
}
