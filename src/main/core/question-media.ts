/**
 * What a question shows, copied as it is asked: only a picture, video or sound that really is in
 * the asking session's folder or in the game's, whatever links say, so the person still sees it
 * once a worker's copy is gone and nobody can change it after it was asked.
 */
import { copyFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { QUESTION_MEDIA_TYPES, type QuestionMedia, QuestionMediaKind } from "../../shared/questions.ts";
import { ensureDirBelow } from "../../substrate/fsx.ts";
import { isBelow, toPosixRelative } from "../../substrate/paths.ts";
import { QUESTION_ANSWER } from "./question-tools-prompts.ts";

const MEGABYTE = 1024 * 1024;
/** The largest file of each kind a question shows, in megabytes. */
const MAX_MEGABYTES = {
  [QuestionMediaKind.Image]: 40,
  [QuestionMediaKind.Video]: 500,
  [QuestionMediaKind.Audio]: 100,
} as const satisfies Record<QuestionMediaKind, number>;
/** The longest name of a file a question shows. */
const LABEL_MAX = 120;

/** A file an agent asked to show: how it named it, and what the person reads under it. */
export interface MediaAsked {
  file: string;
  label: string;
}

/** A file checked and ready to copy. */
export interface MediaFound extends MediaAsked {
  real: string;
  extension: string;
  kind: QuestionMediaKind;
}

/** Why a file cannot be shown, for the agent. */
export class MediaRefused extends Error {}

/** The real file an agent named, below one of its folders; null for anything else. */
async function realBelow(folders: readonly string[], file: string): Promise<string | null> {
  for (const folder of folders) {
    const root = await realpath(folder).catch(() => null);
    const real = root ? await realpath(path.resolve(root, file)).catch(() => null) : null;
    if (root && real && isBelow(root, real)) return real;
  }
  return null;
}

/** The file as the answer names it back: from its game's folder when it is there, else as it was asked. */
async function namedFrom(game: string, real: string, asked: string): Promise<string> {
  const root = await realpath(game).catch(() => null);
  return root && isBelow(root, real) ? toPosixRelative(path.relative(root, real)) : asked;
}

/** A file an agent may show, checked on real paths; throws {@link MediaRefused} with the reason. */
export async function findMedia(asked: MediaAsked, folders: { own: string; game: string }): Promise<MediaFound> {
  const refuse = (why: string) => new MediaRefused(QUESTION_ANSWER.badFile(asked.file, why));
  const real = await realBelow([folders.own, folders.game], asked.file);
  const info = real ? await stat(real).catch(() => null) : null;
  if (!real || !info?.isFile()) throw refuse(QUESTION_ANSWER.notInFolder);
  // The real file's own extension: a link cannot show a file as another kind.
  const extension = path.extname(real).toLowerCase();
  const type = QUESTION_MEDIA_TYPES[extension];
  if (!type) throw refuse(QUESTION_ANSWER.notShown);
  const most = MAX_MEGABYTES[type.kind];
  if (info.size > most * MEGABYTE) throw refuse(QUESTION_ANSWER.tooLarge(most));
  const label = (asked.label || path.basename(asked.file)).slice(0, LABEL_MAX);
  return { file: await namedFrom(folders.game, real, asked.file), label, real, extension, kind: type.kind };
}

/** Copy the files into the question's own folder, named by their place: `1.png`, `2.mp4`. */
export async function keepMedia(
  root: string,
  question: string,
  files: readonly MediaFound[],
): Promise<QuestionMedia[]> {
  if (!files.length) return [];
  const folder = await ensureDirBelow(root, [question]);
  const kept: QuestionMedia[] = [];
  for (const [index, { real, extension, kind, label, file }] of files.entries()) {
    const id = `${index + 1}${extension}`;
    await copyFile(real, path.join(folder, id));
    kept.push({ id, kind, label, file });
  }
  return kept;
}
