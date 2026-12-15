/**
 * The agent's `apply-import-settings`: chosen settings of named files changed in their `.import`,
 * and the files imported again by the plugin's own import job. Only the settings on `import-file.ts`'s
 * list can change and only `.import` files are written, never a picture, a model or a sound. A file
 * must be as `audit-assets` saw it (its stamp). The values before are kept in the project's cache
 * folder, so one call puts them back; a setting somebody changed since then stays theirs.
 */
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { ensureDirBelow, isJsonObject, readFileInDir, writeFileInDir } from "../../substrate/fsx.ts";
import { type Imported, importedBytes, readImported, textureCost } from "./asset-measure.ts";
import { realInside, relativeFile } from "./cutout.ts";
import {
  allowedWords,
  checkedValue,
  Importer,
  type ImportFile,
  type SettingValue,
  settingValue,
  withSettings,
} from "./import-file.ts";
import { importedFile } from "./project-files.ts";

const RES = "res://";
const IMPORT_SUFFIX = ".import";
const KILOBYTE = 1024;
const MEGABYTE = 1024 * KILOBYTE;
/** Where the values before are kept, from the project: Godot's own cache folder, never in a commit. */
export const UNDO_FOLDER = [".godot", "genex-import-undo"] as const;
const UNDO_NAME = /^\d{8}-\d{6}-\d{3}$/;
const UNDO_VERSION = 1;
const MAX_UNDOS = 20;
const MAX_UNDO_BYTES = 1024 * 1024;
/** The most files one call changes. */
const MAX_FILES = 100;

const MESSAGE = {
  OneOf: "Give one of changes (what to set) and restore (the undo a change answered), not both.",
  BadChanges: `changes is an object of 1 to ${MAX_FILES} files: {"res://art/crate.png": {"stamp": "<from audit-assets>", "set": {"compress/mode": 2}}}.`,
  NeedsStamp: (file: string) => `${file} needs the stamp audit-assets answered for it, and set: what to change.`,
  BadFile: (file: string) => `${file} isn't a file Godot imports in this project: name one as res://art/crate.png.`,
  NothingSet: (file: string) => `${file} has nothing to change: name its settings in set.`,
  NotAllowed: (file: string, key: string) => `${file}: ${key} can't be changed with this tool for this kind of file.`,
  NoSetting: (file: string, key: string) => `${file}: its .import has no ${key}. Call godot__check, then audit again.`,
  BadValue: (file: string, key: string, words: string) => `${file}: ${key} is ${words}.`,
  Changed: (file: string) => `${file} or its settings changed since the audit. Call audit-assets again and look first.`,
  Already: "These files already have these settings: nothing was changed.",
  BadUndo: (undo: string) => `There is no undo ${undo} to put back in this project, or it can't be read.`,
  Failed: (files: readonly string[]) =>
    `Godot couldn't import ${files.join(", ")} with these settings, so Genex put the old ones back.`,
  TimedOut:
    "Godot didn't finish importing in time, so Genex put the old settings back. Change fewer files in one call, or call godot__check first.",
  RestoreTimedOut: "Godot didn't finish importing in time: the old settings are back, and godot__check finishes it.",
  Gone: "it isn't there any more",
  Theirs: (keys: readonly string[]) => `${keys.join(", ")} changed since, so it was left as it is`,
  EditorOpen:
    "This project is open in the person's Godot editor: it reads the new import when they return to it. If one of these files is selected in its Import dock, they should select it again before they press Reimport there.",
  NotAgain: (files: readonly string[]) => `Godot made no new file for ${files.join(", ")}: call godot__check.`,
  Look: "Look at the files in the game (screenshot) before you keep this: compression can show on gradients, pixel art and normal maps.",
  Applied: (files: number, undo: string) =>
    `Changed the import settings of ${files} ${files === 1 ? "file" : "files"} and imported again. To put the old ones back, call apply-import-settings with restore "${undo}".`,
  Restored: (files: number) => `Put the old import settings back on ${files} ${files === 1 ? "file" : "files"}.`,
} as const;

type Values = Record<string, SettingValue>;
/** One file's settings before and after, as an undo keeps them. */
type Kept = { file: string; was: Values; now: Values };
/** A file about to be written: what it is now, and the settings to set. */
type Planned = Kept & { item: Imported };

/** What the call asked for, its shape checked: files to change, or an undo to put back. */
export type SettingsRequest =
  | { changes: Array<{ file: string; stamp: string; set: Record<string, unknown> }>; restore: null }
  | { changes: null; restore: string };

/** What the tool needs from the backend: Godot's import of the project, the clock, and whether an editor has it open. */
export type SettingsDeps = {
  importProject: () => Promise<{ timedOut: boolean }>;
  now: () => number;
  editorOpen: () => Promise<boolean>;
};

function objectArg(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return isJsonObject(value) ? value : null;
  try {
    const read: unknown = JSON.parse(value);
    return isJsonObject(read) ? read : null;
  } catch {
    return null;
  }
}

const isGiven = (value: unknown) => value !== undefined && value !== "";

/** The call's arguments, their shape checked: throws the words that say what to fix. */
export function settingsRequest(args: Record<string, unknown>): SettingsRequest {
  if (isGiven(args.restore) && isGiven(args.changes)) throw new Error(MESSAGE.OneOf);
  if (isGiven(args.restore)) {
    const undo = String(args.restore).trim();
    if (!UNDO_NAME.test(undo)) throw new Error(MESSAGE.BadUndo(undo));
    return { changes: null, restore: undo };
  }
  const changes = Object.entries(objectArg(args.changes) ?? {});
  if (changes.length === 0 || changes.length > MAX_FILES) throw new Error(MESSAGE.BadChanges);
  return {
    restore: null,
    changes: changes.map(([file, change]) => {
      const stamp = isJsonObject(change) ? change.stamp : null;
      const set = isJsonObject(change) ? change.set : null;
      if (typeof stamp !== "string" || !isJsonObject(set)) throw new Error(MESSAGE.NeedsStamp(file));
      return { file, stamp, set };
    }),
  };
}

/** A named file's `.import`, read inside the project's real folder; null when it isn't such a file. */
async function importedAt(project: string, named: string): Promise<Imported | null> {
  const relative = relativeFile(named);
  if (relative === null || relative.endsWith(IMPORT_SUFFIX)) return null;
  const inside = await realInside(project, path.join(project, ...relative.split("/"))).catch(() => false);
  return inside ? readImported(project, relative) : null;
}

/** The settings to change in one file, each on the list, in its range and in the file. */
function checkedSet(item: Imported, set: Record<string, unknown>): { was: Values; now: Values } {
  const file = `${RES}${item.file}`;
  const { importer } = item.import;
  const was: Values = {};
  const now: Values = {};
  if (Object.keys(set).length === 0) throw new Error(MESSAGE.NothingSet(file));
  for (const [key, asked] of Object.entries(set)) {
    const words = allowedWords(importer, key);
    if (words === null) throw new Error(MESSAGE.NotAllowed(file, key));
    const value = checkedValue(importer, key, asked);
    if (value === null) throw new Error(MESSAGE.BadValue(file, key, words));
    const before = settingValue(item.import, key);
    if (before === null) throw new Error(MESSAGE.NoSetting(file, key));
    if (before === value) continue;
    was[key] = before;
    now[key] = value;
  }
  return { was, now };
}

/** Every file to change, checked whole before the first is written. */
async function plan(
  project: string,
  changes: NonNullable<Extract<SettingsRequest, { restore: null }>["changes"]>,
): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const { file, stamp, set } of changes) {
    const item = await importedAt(project, file);
    if (!item) throw new Error(MESSAGE.BadFile(file));
    const values = checkedSet(item, set);
    if (item.stamp !== stamp) throw new Error(MESSAGE.Changed(file));
    if (Object.keys(values.now).length > 0) planned.push({ item, file: item.file, ...values });
  }
  if (planned.length === 0) throw new Error(MESSAGE.Already);
  return planned;
}

/** A file's `.import` written whole, never through a link. */
async function writeImport(project: string, file: string, data: string | Buffer): Promise<void> {
  const full = path.join(project, ...`${file}${IMPORT_SUFFIX}`.split("/"));
  await writeFileInDir(await realpath(path.dirname(full)), path.basename(full), data);
}

const setIn = (item: Imported, values: Values) =>
  withSettings(item.bytes.toString("utf8"), item.import.importer, new Map(Object.entries(values)));

const megabytes = (bytes: number) => Math.round((bytes / MEGABYTE) * 100) / 100;

/** What a file costs as it is imported now; a size that can't be told is left out. */
async function costOf(project: string, read: ImportFile): Promise<Record<string, number>> {
  const bytes = await importedBytes(project, read);
  const { desktop, phone } =
    read.importer === Importer.Texture ? await textureCost(project, read) : { desktop: null, phone: null };
  return {
    ...(desktop ? { desktopMb: megabytes(desktop.videoBytes) } : {}),
    ...(phone ? { mobileMb: megabytes(phone.videoBytes) } : {}),
    ...(bytes === null ? {} : { importedKb: Math.round(bytes / KILOBYTE) }),
  };
}

/** When Godot last made a file's imported ones; 0 when there are none. */
async function madeAt(project: string, read: ImportFile): Promise<number> {
  const files = [...read.paths.values()].map(importedFile).filter((file) => file !== null);
  const times = files.map((file) =>
    lstat(path.join(project, ...file.split("/"))).then(
      (info) => info.mtimeMs,
      () => 0,
    ),
  );
  return Math.max(0, ...(await Promise.all(times)));
}

/** What a file costs and when it was made, before its settings change. */
const stateOf = async (project: string, read: ImportFile) => ({
  cost: await costOf(project, read),
  made: await madeAt(project, read),
});
type State = Awaited<ReturnType<typeof stateOf>>;

/** Each file's values and costs then and now, and the files Godot didn't import again. */
async function outcome(project: string, files: readonly Kept[], before: ReadonlyMap<string, State>) {
  const stale: string[] = [];
  const told = [];
  for (const { file, was, now } of files) {
    const item = await readImported(project, file);
    const then = before.get(file);
    const after = item && (await stateOf(project, item.import));
    if (then && then.made > 0 && after?.made === then.made) stale.push(`${RES}${file}`);
    told.push({
      file: `${RES}${file}`,
      was,
      now,
      before: then?.cost ?? {},
      after: after?.cost ?? {},
      stamp: item?.stamp ?? "",
    });
  }
  return { told, stale };
}

const notesOf = (editorOpen: boolean, stale: readonly string[]): string[] => [
  ...(stale.length ? [MESSAGE.NotAgain(stale)] : []),
  ...(editorOpen ? [MESSAGE.EditorOpen] : []),
];

/** An undo's name from the time: one that sorts by it. */
const undoName = (now: number) => new Date(now).toISOString().replace(/[-:Z]/g, "").replace(/[T.]/g, "-");

/** Keeps the values before, and drops the oldest undos past {@link MAX_UNDOS}. */
async function keepUndo(project: string, undo: string, files: readonly Kept[]): Promise<string> {
  const folder = await ensureDirBelow(project, UNDO_FOLDER);
  const kept = files.map(({ file, was, now }) => ({ file, was, now }));
  await writeFileInDir(folder, `${undo}.json`, `${JSON.stringify({ version: UNDO_VERSION, files: kept }, null, 1)}\n`);
  const names = (await readdir(folder)).filter((name) => UNDO_NAME.test(path.parse(name).name)).sort();
  for (const name of names.slice(0, -MAX_UNDOS)) await rm(path.join(folder, name), { force: true });
  return path.join(folder, `${undo}.json`);
}

/** Changes the planned files, imports them again, and puts the old bytes back when that fails. */
async function change(project: string, planned: readonly Planned[], deps: SettingsDeps) {
  const before = new Map<string, State>();
  for (const { file, item } of planned) before.set(file, await stateOf(project, item.import));
  const undo = undoName(deps.now());
  const kept = await keepUndo(project, undo, planned);
  const putBack = async () => {
    for (const { file, item } of planned) await writeImport(project, file, item.bytes);
    await rm(kept, { force: true });
  };
  try {
    for (const { file, item, now } of planned) await writeImport(project, file, setIn(item, now));
    if ((await deps.importProject()).timedOut) throw new Error(MESSAGE.TimedOut);
  } catch (error) {
    await putBack();
    throw error;
  }
  const failed: string[] = [];
  for (const { file } of planned) {
    const item = await readImported(project, file);
    if (!item || item.import.failed) failed.push(`${RES}${file}`);
  }
  if (failed.length > 0) {
    await putBack();
    await deps.importProject();
    throw new Error(MESSAGE.Failed(failed));
  }
  const { told, stale } = await outcome(project, planned, before);
  return {
    files: told,
    undo,
    notes: [MESSAGE.Look, ...notesOf(await deps.editorOpen(), stale)],
    summary: MESSAGE.Applied(planned.length, undo),
  };
}

/** One file of an undo, checked as any input: its settings on the list and in range for what the file is now. */
async function undone(project: string, kept: unknown, undo: string): Promise<Planned | { file: string; why: string }> {
  const bad = new Error(MESSAGE.BadUndo(undo));
  if (!isJsonObject(kept) || typeof kept.file !== "string" || relativeFile(kept.file) !== kept.file) throw bad;
  const { file, was, now } = kept;
  if (!isJsonObject(was) || !isJsonObject(now) || Object.keys(was).length === 0) throw bad;
  const item = await importedAt(project, file);
  if (!item) return { file: `${RES}${file}`, why: MESSAGE.Gone };
  const values: { was: Values; now: Values } = { was: {}, now: {} };
  for (const [key, value] of Object.entries(was)) {
    const old = checkedValue(item.import.importer, key, value);
    const wrote = checkedValue(item.import.importer, key, now[key]);
    if (old === null || wrote === null) throw bad;
    values.was[key] = wrote;
    values.now[key] = old;
  }
  const theirs = Object.keys(values.was).filter((key) => settingValue(item.import, key) !== values.was[key]);
  if (theirs.length > 0) return { file: `${RES}${file}`, why: MESSAGE.Theirs(theirs) };
  return { item, file, ...values };
}

/** Puts an undo's values back where nobody changed them since, and imports again. */
async function putUndoBack(project: string, undo: string, deps: SettingsDeps) {
  const folder = path.join(await realpath(project), ...UNDO_FOLDER);
  const bytes = await readFileInDir(folder, `${undo}.json`, MAX_UNDO_BYTES).catch(() => null);
  const read = objectArg(bytes?.toString("utf8"));
  if (!read || !Array.isArray(read.files) || read.files.length > MAX_FILES) throw new Error(MESSAGE.BadUndo(undo));
  const all = await Promise.all(read.files.map((kept) => undone(project, kept, undo)));
  const planned = all.filter((one) => "item" in one);
  const left = all.filter((one) => "why" in one);
  const before = new Map<string, State>();
  for (const { file, item } of planned) before.set(file, await stateOf(project, item.import));
  for (const { file, item, now } of planned) await writeImport(project, file, setIn(item, now));
  const timedOut = planned.length > 0 && (await deps.importProject()).timedOut;
  await rm(path.join(folder, `${undo}.json`), { force: true });
  const { told, stale } = await outcome(project, planned, before);
  return {
    files: told,
    ...(left.length ? { left } : {}),
    notes: [...(timedOut ? [MESSAGE.RestoreTimedOut] : []), ...notesOf(await deps.editorOpen(), stale)],
    summary: MESSAGE.Restored(planned.length),
  };
}

/** `apply-import-settings`: the changes of a call, or an undo put back. */
export async function applySettings(project: string, request: SettingsRequest, deps: SettingsDeps) {
  if (request.restore !== null) return putUndoBack(project, request.restore, deps);
  return change(project, await plan(project, request.changes), deps);
}
