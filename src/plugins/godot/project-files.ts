/**
 * A Godot project's files as Godot sees them: every file below the project except hidden folders
 * and those with a `.gdignore`, never through a link, as paths relative to the project. A file is
 * read by the same rules, a piece of it or whole up to a limit.
 */
import { constants as FS } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { openNoFollow, readRegularFile } from "../../substrate/fsx.ts";

/** The most files looked at: a project past it is audited folder by folder. */
export const MAX_PROJECT_FILES = 60_000;
const IGNORE_FILE = ".gdignore";
/** Where Godot keeps what it imports, as an `.import` file names it. */
const IMPORTED = /^res:\/\/(\.?godot\/imported\/[^/\\:]+)$/;

/** What a folder of the project holds: its files and the folders to go on in; nothing when Godot ignores it. */
async function contents(project: string, folder: string): Promise<{ files: string[]; folders: string[] }> {
  const found = await readdir(path.join(project, folder), { withFileTypes: true }).catch(() => []);
  if (folder && found.some((entry) => entry.name === IGNORE_FILE)) return { files: [], folders: [] };
  const below = (name: string) => (folder ? `${folder}/${name}` : name);
  return {
    files: found.filter((entry) => entry.isFile()).map((entry) => below(entry.name)),
    folders: found
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => below(entry.name)),
  };
}

/** The project's files, relative with forward slashes, in name order; `more` when there were too many. */
export async function projectFiles(project: string): Promise<{ files: string[]; more: boolean }> {
  const files: string[] = [];
  const folders = [""];
  for (let folder = folders.pop(); folder !== undefined && files.length <= MAX_PROJECT_FILES; folder = folders.pop()) {
    const found = await contents(project, folder);
    files.push(...found.files);
    folders.push(...found.folders);
  }
  return { files: files.slice(0, MAX_PROJECT_FILES).sort(), more: files.length > MAX_PROJECT_FILES };
}

/** The project's own path of an imported file an `.import` names, or null when it isn't in Godot's folder for them. */
export const importedFile = (named: string): string | null => IMPORTED.exec(named)?.[1] ?? null;

/** A file's whole bytes, or null when it isn't a plain file or is past `most`. */
export const bytesOf = (project: string, relative: string, most: number): Promise<Buffer | null> =>
  readRegularFile(path.join(project, ...relative.split("/")), most).catch(() => null);

/** A piece of a file, shorter at its end; null when it isn't a plain file. */
export async function pieceOf(project: string, relative: string, from: number, length: number): Promise<Buffer | null> {
  const file = path.join(project, ...relative.split("/"));
  const handle = await openNoFollow(file, FS.O_RDONLY | FS.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    if (!(await handle.stat()).isFile()) return null;
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, from);
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
