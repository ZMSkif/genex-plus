/**
 * What belongs together: an agent, the branch it worked on, the pull request of that branch, and the
 * tasks the pull request names. Read off what the server and git say, never guessed from words.
 */
import type { Agent } from "./agents.ts";
import { type Listing, type Pull, referencesIn, type Task } from "./forge.ts";

/** The task a branch is named for before it has a pull request: `claude/MENU-7` and "MENU-7: …". */
const CODE = /^[A-ZА-ЯЁ][A-ZА-ЯЁ0-9]*(?:-[A-ZА-ЯЁ0-9.]+)+$/iu;

const codeOf = (branch: string): string | null => {
  const last = branch.split("/").at(-1) ?? "";
  return CODE.test(last) && /\d/.test(last) ? last.toLowerCase() : null;
};

/** Whether a title opens with the code, as "MENU-7: …" or "[MENU-7] …" does. */
function opensWith(title: string, code: string): boolean {
  const opening = title.replace(/^[[(]/, "").toLowerCase();
  return opening.startsWith(code) && !/^[\p{L}\p{N}-]|^\.\d/u.test(opening.slice(code.length));
}

/** The pull requests and tasks one agent worked on. */
export interface Work {
  pulls: number[];
  tasks: number[];
}

const unique = (numbers: readonly number[]): number[] => [...new Set(numbers)];

/** The numbers among `refs` that are tasks, not pull requests, of this listing. */
const tasksAmong = (refs: readonly number[], listing: Listing): number[] =>
  refs.filter((number) => listing.tasks.some((task) => task.number === number));

/** What an agent worked on: by its branches' pull requests, else its branches' codes, and by numbers in its title. */
export function workOf(agent: Agent, listing: Listing): Work {
  const pulls = listing.pulls.filter((pull) => agent.branches.includes(pull.branch));
  const named = referencesIn(agent.title);
  const namedPulls = listing.pulls.filter((pull) => named.includes(pull.number));
  const own = [...pulls, ...namedPulls];
  const codes = agent.branches.flatMap((branch) => codeOf(branch) ?? []);
  const coded = listing.tasks.filter(({ title }) => codes.some((code) => opensWith(title, code)));
  const refs = [...named, ...own.flatMap((pull) => pull.refs), ...coded.map(({ number }) => number)];
  return { pulls: unique(own.map(({ number }) => number)), tasks: unique(tasksAmong(refs, listing)) };
}

/** The pull requests that name a task. */
export const pullsOf = (task: Pick<Task, "number">, listing: Listing): Pull[] =>
  listing.pulls.filter((pull) => pull.refs.includes(task.number));
