/**
 * The person's own Blender: what it has installed, and installing or removing an add-on there with
 * Blender's own command. Only the person's press on the plugin's page gets here, never an agent.
 *
 * Blender runs here as the person and outside Genex's sandbox, whose user can't write the person's
 * folders. So the command line is fixed: the two commands below, an id from the catalogue and the path of
 * an archive Genex checked. Blender starts normally, with the person's settings: started with factory
 * settings it would find no add-on switched on and delete the Python packages of all of them. Blender's
 * exit code is no proof either way (`install-file` ends well after an error it only printed), so each run
 * is judged by what is in the user folder afterwards.
 */
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { MINUTE_MS, SECOND_MS } from "../../shared/duration.ts";
import { windowsProcesses } from "../../substrate/windows-processes.ts";
import { AddonProblem, problem } from "./addon-problem.ts";
import { blenderUserFolder, installedVersion, officialAddons } from "./addons.ts";

/** The official repository's id in Blender: an add-on put there is updated by Blender itself. */
const REPOSITORY = "blender_org";
const COMMAND = ["--command", "extension"] as const;
const COMMAND_TIMEOUT_MS = 5 * MINUTE_MS;
const COMMAND_MAX_BYTES = 4 * 1024 * 1024;
const LIST_TIMEOUT_MS = 10 * SECOND_MS;
const LOG_CHARS = 600;
/** The programs that are a Blender, as Windows names them (`%` for any characters). */
const WINDOWS_BLENDER = ["blender%.exe"];
const PS = "/bin/ps";
const IS_BLENDER = /^blender/i;
/** Where Genex keeps the Blender it downloaded: not the person's. */
const GENEX_RUNTIME = /[\\/]native-runtimes[\\/]/i;
/** A folder beside blender.exe that a portable Blender keeps everything in. */
const PORTABLE = "portable";
const MANIFEST = "blender_manifest.toml";
/** The settings a run may change, kept from before it. */
const SETTINGS = [
  ["config", "userpref.blend"],
  ["extensions", ".cache", "compat.dat"],
] as const;
const KEPT_BEFORE = 10;
/** A Python package's folder of facts: `pillow-11.0.0.dist-info`; and a wheel: `pillow-11.0.0-cp313-…whl`. */
const PACKAGE = /^(.+?)-[^-]+\.dist-info$/;
const WHEEL = /^([^-]+)-.+\.whl$/;
/** How Python's pickle writes a short text: this byte, its length, the text. */
const PICKLED_TEXT = 0x8c;

const run = promisify(execFile);

/** The person's Blender and the folder it keeps its settings and add-ons in. */
export interface OwnBlender {
  program: string;
  version: string;
  folder: string;
}

/** What reaching the person's Blender needs of this computer; tests answer in its place. */
export interface OwnBlenderDeps {
  platform: NodeJS.Platform;
  home: string;
  /** Whether any Blender runs; null when that can't be told. */
  isRunning(): Promise<boolean | null>;
  /** Start the program with these arguments and answer how it ended. */
  start(program: string, args: readonly string[], env: Record<string, string>): Promise<{ code: number; log: string }>;
}

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  );
const names = (folder: string) => readdir(folder).catch((): string[] => []);

async function blenderRuns(platform: NodeJS.Platform): Promise<boolean | null> {
  if (platform === "win32") {
    const rows = await windowsProcesses(WINDOWS_BLENDER);
    return rows === null ? null : rows.length > 0;
  }
  const listed = await run(PS, ["-axo", "comm="], { timeout: LIST_TIMEOUT_MS }).catch(() => null);
  return listed && listed.stdout.split("\n").some((line) => IS_BLENDER.test(path.basename(line.trim())));
}

async function startBlender(program: string, args: readonly string[], env: Record<string, string>) {
  const options = { env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BYTES, windowsHide: true };
  try {
    const { stdout, stderr } = await run(program, [...args], { ...options, cwd: path.dirname(program) });
    return { code: 0, log: `${stdout}${stderr}` };
  } catch (error) {
    const { code, stdout = "", stderr = "" } = error as { code?: unknown; stdout?: string; stderr?: string };
    return { code: typeof code === "number" ? code : 1, log: `${stdout}${stderr}` || String(error) };
  }
}

/** This computer, for real. */
export const systemDeps = (platform: NodeJS.Platform, home: string): OwnBlenderDeps => ({
  platform,
  home,
  isRunning: () => blenderRuns(platform),
  start: startBlender,
});

/** The person's Blender, from the one the plugin found; null when that is Genex's own download. */
export async function ownBlender(
  found: { path?: string; version?: string } | null,
  deps: Pick<OwnBlenderDeps, "platform" | "home">,
): Promise<OwnBlender | null> {
  const { path: program, version } = found ?? {};
  if (!program || !version || GENEX_RUNTIME.test(program)) return null;
  const portable = path.join(path.dirname(program), PORTABLE);
  const folder = (await exists(portable)) ? portable : blenderUserFolder(version, deps.home, deps.platform);
  return folder ? { program, version, folder } : null;
}

/** Blender's own note of the add-ons that are switched on, or null when it has none. */
async function compatibility(folder: string): Promise<Buffer | null> {
  const packed = await readFile(path.join(folder, "extensions", ".cache", "compat.dat")).catch(() => null);
  try {
    return packed && gunzipSync(packed, { maxOutputLength: COMMAND_MAX_BYTES });
  } catch {
    return null;
  }
}

/** Which of the add-ons were switched on when Blender last changed its add-ons. */
export async function switchedOn(folder: string, ids: readonly string[]): Promise<Set<string>> {
  const note = await compatibility(folder);
  const isNamed = (id: string) => note?.includes(Buffer.from([PICKLED_TEXT, id.length, ...Buffer.from(id)])) ?? false;
  return new Set(ids.filter(isNamed));
}

/** What a run must leave in place: every installed add-on, as `repository/id`, and every unpacked Python package. */
export interface Installed {
  addons: Set<string>;
  packages: Set<string>;
}

const packageName = (name: string) => name.toLowerCase().replaceAll("_", "-");

export async function readInstalled(folder: string): Promise<Installed> {
  const extensions = path.join(folder, "extensions");
  const addons = new Set<string>();
  for (const repository of (await names(extensions)).filter((name) => !name.startsWith(".")))
    for (const id of await names(path.join(extensions, repository)))
      if (await exists(path.join(extensions, repository, id, MANIFEST))) addons.add(`${repository}/${id}`);
  const packages = new Set<string>();
  const lib = path.join(extensions, ".local", "lib");
  for (const python of await names(lib))
    for (const entry of await names(path.join(lib, python, "site-packages"))) {
      const name = PACKAGE.exec(entry)?.[1];
      if (name) packages.add(packageName(name));
    }
  return { addons, packages };
}

/** The Python packages an add-on brings. */
async function bundledPackages(folder: string, id: string): Promise<Set<string>> {
  const files = await names(path.join(officialAddons(folder), id, "wheels"));
  return new Set(files.map((file) => WHEEL.exec(file)?.[1]).flatMap((name) => (name ? [packageName(name)] : [])));
}

/** Keep the settings a run may change, as they are before it; answers the folder they are in. */
async function keepSettings(own: OwnBlender, storage: string): Promise<string> {
  const root = path.join(storage, "blender-before");
  const target = path.join(root, new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(target, { recursive: true });
  for (const parts of SETTINGS) {
    const source = path.join(own.folder, ...parts);
    if (await exists(source)) await copyFile(source, path.join(target, parts.at(-1) ?? ""));
  }
  for (const old of (await names(root)).sort().slice(0, -KEPT_BEFORE))
    await rm(path.join(root, old), { recursive: true, force: true });
  return target;
}

/** Refuse while any Blender runs: two of them writing one user folder can lose settings or packages. */
export async function requireClosed(deps: Pick<OwnBlenderDeps, "isRunning">): Promise<void> {
  const running = await deps.isRunning();
  if (running === null) throw problem(AddonProblem.CannotTell);
  if (running) throw problem(AddonProblem.BlenderRunning);
}

/** The environment Blender starts with: this process's own, and the user folder that was looked at. */
function blenderEnv(folder: string): Record<string, string> {
  const entries = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return { ...Object.fromEntries(entries), BLENDER_USER_RESOURCES: folder };
}

/**
 * Run one of Blender's extension commands and compare the user folder with before. `mayLeave` names what
 * the command is there to remove.
 */
async function change(
  own: OwnBlender,
  storage: string,
  deps: OwnBlenderDeps,
  args: readonly string[],
  mayLeave: Installed,
): Promise<{ log: string }> {
  await requireClosed(deps);
  const kept = await keepSettings(own, storage);
  const before = await readInstalled(own.folder);
  const { log } = await deps.start(own.program, [...COMMAND, ...args], blenderEnv(own.folder));
  const after = await readInstalled(own.folder);
  const lost = [
    ...[...before.addons].filter((name) => !after.addons.has(name) && !mayLeave.addons.has(name)),
    ...[...before.packages].filter((name) => !after.packages.has(name) && !mayLeave.packages.has(name)),
  ];
  if (lost.length) throw problem(AddonProblem.PackagesLost, { names: lost.join(", "), kept });
  return { log: log.trim().slice(-LOG_CHARS) };
}

/** Blender's switch for leaving the person's settings file alone. */
const KEEP_SETTINGS = "--no-prefs";

/** The command line that installs a checked archive: the add-on is not switched on, and no setting is changed. */
export const installArgs = (archive: string) => ["install-file", KEEP_SETTINGS, "--repo", REPOSITORY, archive] as const;
/** The command line that removes one add-on; the settings change only to switch off one that is on. */
export const removeArgs = (id: string, isOn: boolean) =>
  ["remove", ...(isOn ? [] : [KEEP_SETTINGS]), `${REPOSITORY}.${id}`] as const;

const NOTHING: Installed = { addons: new Set(), packages: new Set() };

/** Install one checked archive in the person's Blender; done only when the add-on is there in this version. */
export async function installInBlender(
  own: OwnBlender,
  storage: string,
  deps: OwnBlenderDeps,
  addon: { id: string; version: string; archive: string },
): Promise<void> {
  const { id, version, archive } = addon;
  if (await installedVersion(officialAddons(own.folder), id)) throw problem(AddonProblem.AlreadyThere, { id });
  const { log } = await change(own, storage, deps, installArgs(archive), NOTHING);
  if ((await installedVersion(officialAddons(own.folder), id)) !== version)
    throw problem(AddonProblem.CommandFailed, { id, log });
}

/** Remove one add-on from the person's Blender; done only when it is gone. */
export async function removeFromBlender(own: OwnBlender, storage: string, deps: OwnBlenderDeps, id: string) {
  const mine = await bundledPackages(own.folder, id);
  const others = [...(await readInstalled(own.folder)).addons]
    .filter((name) => name.startsWith(`${REPOSITORY}/`) && name !== `${REPOSITORY}/${id}`)
    .map((name) => name.slice(REPOSITORY.length + 1));
  for (const other of await switchedOn(own.folder, others))
    for (const name of await bundledPackages(own.folder, other)) mine.delete(name);
  const mayLeave = { addons: new Set([`${REPOSITORY}/${id}`]), packages: mine };
  const isOn = (await compatibility(own.folder)) === null || (await switchedOn(own.folder, [id])).has(id);
  const { log } = await change(own, storage, deps, removeArgs(id, isOn), mayLeave);
  if (await exists(path.join(officialAddons(own.folder), id, MANIFEST)))
    throw problem(AddonProblem.CommandFailed, { id, log });
}
