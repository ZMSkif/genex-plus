/**
 * The plugin's folder in the Godot project, `asset-optimizer/`: the game's budgets in
 * `profiles.json`, and the optimized models with their records in `results/`. A `.gdignore` keeps
 * Godot out of the folder, so a result is not imported beside its source until somebody puts it
 * there; `results/` ignores itself in git, because every result can be made again.
 */
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { atomicWriteText, createFileInDir, ensureDirBelow, readFileInDir } from "../../substrate/fsx.ts";
import { errorMessage } from "../../shared/errors.ts";
import {
  defaultProfiles,
  type GameProfiles,
  ProfileError,
  type ProfileId,
  profilesText,
  readProfiles,
} from "./profiles.ts";

/** The plugin's folder in the project. */
export const OWN_FOLDER = "asset-optimizer";
const PROFILES_FILE = "profiles.json";
const RESULTS_FOLDER = "results";
/** The end of a failed result's name. */
export const NOT_TO_USE = "-not-to-use";
const MAX_PROFILES_BYTES = 256 * 1024;
const MAX_RESULTS = 999;

const MESSAGE = {
  Profiles: (why: string) =>
    `${OWN_FOLDER}/${PROFILES_FILE} can't be used: ${why} Correct it, or delete it to start from the usual numbers.`,
  TooMany: (stem: string) =>
    `${OWN_FOLDER}/${RESULTS_FOLDER} already holds ${MAX_RESULTS} results of ${stem}: delete the old ones first.`,
} as const;

const isCode = (error: unknown, code: string) => (error as NodeJS.ErrnoException | null)?.code === code;

/** The game's profiles: its file's, or the usual ones when it has none. */
export async function loadProfiles(project: string): Promise<{ game: GameProfiles; isOwn: boolean }> {
  const folder = path.join(project, OWN_FOLDER);
  if (!(await lstat(path.join(folder, PROFILES_FILE)).catch(() => null)))
    return { game: defaultProfiles(), isOwn: false };
  try {
    const text = (await readFileInDir(folder, PROFILES_FILE, MAX_PROFILES_BYTES)).toString("utf8");
    return { game: readProfiles(JSON.parse(text.replace(/^﻿/, ""))), isOwn: true };
  } catch (error) {
    throw new ProfileError(MESSAGE.Profiles(errorMessage(error)));
  }
}

/** The plugin's folder, made when missing, with the file that keeps Godot out of it. */
async function ownFolder(project: string, inside: readonly string[] = []): Promise<string> {
  const folder = await ensureDirBelow(project, [OWN_FOLDER]);
  await createOnce(folder, ".gdignore", "");
  return inside.length ? ensureDirBelow(project, [OWN_FOLDER, ...inside]) : folder;
}

/** Create a file unless it is there. */
async function createOnce(folder: string, name: string, text: string): Promise<boolean> {
  try {
    await createFileInDir(folder, name, text);
    return true;
  } catch (error) {
    if (isCode(error, "EEXIST")) return false;
    throw error;
  }
}

/** Write the game's profiles: the file is made on the first choice, and keeps what somebody changed in it. */
export async function saveProfiles(project: string, game: GameProfiles): Promise<void> {
  const folder = await ownFolder(project);
  if (await createOnce(folder, PROFILES_FILE, profilesText(game))) return;
  // The folder and the name were just seen to be real ones; a link at the name is replaced, not followed.
  await atomicWriteText(path.join(folder, PROFILES_FILE), profilesText(game));
}

/** A result to keep: the source it was made from, the profile, its bytes and what is written about it. */
export interface Kept {
  file: string;
  profile: ProfileId;
  passed: boolean;
  glb: Uint8Array;
  record: (file: string) => object;
}

const numberOf = (name: string, start: string): number =>
  name.startsWith(start) ? Number(/^(\d{3})\b/.exec(name.slice(start.length))?.[1] ?? 0) : 0;

/** Keep a result under the next free number, never over one; answers its path in the project. */
export async function keepResult(project: string, { file, profile, passed, glb, record }: Kept): Promise<string> {
  const results = await ownFolder(project, [RESULTS_FOLDER]);
  await createOnce(results, ".gitignore", "*\n");
  const { dir, name } = path.posix.parse(file);
  const inside = [RESULTS_FOLDER, ...dir.split("/").filter(Boolean)];
  const folder = await ownFolder(project, inside);
  const start = `${name}-${profile}-v`;
  const next = Math.max(0, ...(await readdir(folder)).map((one) => numberOf(one, start))) + 1;
  for (let number = next; number <= MAX_RESULTS; number++) {
    const stem = `${start}${String(number).padStart(3, "0")}${passed ? "" : NOT_TO_USE}`;
    const made = path.posix.join(OWN_FOLDER, ...inside, `${stem}.glb`);
    const text = `${JSON.stringify(record(made), null, 2)}\n`;
    // The record takes the number first: two runs at once never share one.
    if (!(await createOnce(folder, `${stem}.json`, text))) continue;
    await createFileInDir(folder, `${stem}.glb`, glb);
    return made;
  }
  throw new Error(MESSAGE.TooMany(name));
}

/** The plugin's own key for a game's last results. */
export const projectKey = (project: string): string => createHash("sha256").update(project).digest("hex").slice(0, 32);
