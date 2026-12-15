/**
 * The game files a call names: a plain relative path to a regular file inside the bound game, reached
 * through no link, of a kind the argument takes. These checks only read; the host checks each file
 * again when it stages it for the job.
 */
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const MIB = 1024 * 1024;
/** The largest one input may be, and all of a job's together. */
const MAX_FILE_BYTES = 512 * MIB;
const MAX_TOTAL_BYTES = 1024 * MIB;
const MAX_PATH_CHARS = 240;
/** What Windows or a shell reads as more than a name, control characters included. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point: they are refused.
const UNSAFE_CHARACTERS = /[\x00-\x1f\x7f\\:*?"<>|]/;
/** Names Windows reads as a device or without their last characters. */
const WINDOWS_TRAPS = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)|[. ]$/i;
/** What no job reads: dependencies, agent files and key material, as the host refuses them too. */
const PROTECTED = /^(node_modules|agents\.md|claude\.md)$|^(credentials|secrets|id_rsa|id_ed25519)(\.|$)/i;

const MESSAGE = {
  Shape: (file: string) =>
    `${quoted(file)} is no path in this game: name a file by its plain relative path with / between folders, no .., no dotfiles, at most ${MAX_PATH_CHARS} characters.`,
  Kind: (file: string, kinds: readonly string[]) => `${quoted(file)} can't be used here: it takes ${kinds.join(", ")}.`,
  Missing: (file: string) => `${quoted(file)} does not exist in this game.`,
  Link: (file: string) => `${quoted(file)} goes through a link; name the file itself.`,
  NotFile: (file: string) => `${quoted(file)} is not a file.`,
  TooLarge: (file: string) => `${quoted(file)} is more than ${MAX_FILE_BYTES / MIB} MiB.`,
  TotalTooLarge: `The job's files are more than ${MAX_TOTAL_BYTES / MIB} MiB together.`,
} as const;

/** A value as a refusal repeats it: on one line, cut short. */
export const quoted = (value: string) => JSON.stringify(value.length > 80 ? `${value.slice(0, 80)}…` : value);

const isPlainSegment = (segment: string) =>
  segment !== "" && !segment.startsWith(".") && !WINDOWS_TRAPS.test(segment) && !PROTECTED.test(segment);

/** Whether `file` is written as a plain relative path, before anything looks at the disk. */
export function isPlainPath(file: string): boolean {
  if (!file || file.length > MAX_PATH_CHARS || UNSAFE_CHARACTERS.test(file)) return false;
  return file.split("/").every(isPlainSegment);
}

/** The path's size, after its shape and kind; every step of it is a real folder or file. */
async function checkedSize(directory: string, file: string, kinds: readonly string[]): Promise<number> {
  if (!isPlainPath(file)) throw new Error(MESSAGE.Shape(file));
  if (!kinds.includes(path.posix.extname(file).toLowerCase())) throw new Error(MESSAGE.Kind(file, kinds));
  let at = await realpath(directory);
  for (const segment of file.split("/")) {
    at = path.join(at, segment);
    const step = await lstat(at).catch(() => null);
    if (!step) throw new Error(MESSAGE.Missing(file));
    // A junction is a link to lstat as well; its real path settles any other kind of redirection.
    if (step.isSymbolicLink() || (await realpath(at)) !== at) throw new Error(MESSAGE.Link(file));
  }
  const found = await lstat(at);
  if (!found.isFile()) throw new Error(MESSAGE.NotFile(file));
  if (found.size > MAX_FILE_BYTES) throw new Error(MESSAGE.TooLarge(file));
  return found.size;
}

/** A game file with the kinds the place it was named in takes. */
export interface NamedFile {
  file: string;
  kinds: readonly string[];
}

/** Check every named file; answers them once each, smallest last (it fills a job's unused slots). */
export async function checkGameFiles(directory: string, named: readonly NamedFile[]): Promise<string[]> {
  const sizes = new Map<string, number>();
  for (const { file, kinds } of named) sizes.set(file, await checkedSize(directory, file, kinds));
  const total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  if (total > MAX_TOTAL_BYTES) throw new Error(MESSAGE.TotalTooLarge);
  return [...sizes].sort(([, a], [, b]) => b - a).map(([file]) => file);
}
