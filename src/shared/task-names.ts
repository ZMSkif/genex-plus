/**
 * The names a text gives to tasks: a number as Gitea and GitHub write it (`#42`) and a code as
 * teams title their tasks (`MENU-7`, `AUDIO-RULES`). The Tasks plugin reads pull requests and
 * agents' titles with it, and a question holds its task by it (`shared/questions.ts`).
 */

/** `#42`, but not the `#42` of an address or of `&#42;`. */
const NUMBER = /(?<![\w/&])#(\d{1,7})\b/g;
/** A code of two or more capital parts, as a word of its own. */
const CODE = /(?<![\p{L}\p{N}_./-])\p{Lu}[\p{Lu}\p{N}]*(?:-[\p{Lu}\p{N}]+(?:\.\p{N}+)*)+(?![\p{L}\p{N}_-])/gu;

/** The task numbers a text names, each once, in their order. */
export function taskNumbersIn(text: string): number[] {
  return [...new Set([...text.matchAll(NUMBER)].map(([, digits]) => Number(digits)))];
}

/** Every name a text gives to a task: its numbers as `#42`, then its codes, each once. */
export function taskNamesIn(text: string): string[] {
  const codes = [...text.matchAll(CODE)].map(([code]) => code);
  return [...new Set([...taskNumbersIn(text).map((number) => `#${number}`), ...codes])];
}
