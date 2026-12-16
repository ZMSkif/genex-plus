/**
 * The server's side: tasks, pull requests, commits and comments of one repository, read through the
 * API Gitea and Forgejo share with GitHub and told in one shape. It only reads. A token goes to the
 * server it was saved for and nowhere else: a redirect is refused, never followed.
 */
import { DAY_MS, SECOND_MS } from "../../shared/duration.ts";
import { ProblemCode, TasksProblem } from "./problem.ts";
import { commitPageOf, ForgeKind, pageOf, type Repo } from "./repo.ts";

const REQUEST_TIMEOUT_MS = 15 * SECOND_MS;
/** The longest answer read: a page of fifty tasks with long texts stays far below it. */
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
/** A page of either server's lists, as long as both allow. */
const PAGE_SIZE = 50;
const MAX_CLOSED = 30;
/** How far back tasks count as recently closed, and how many pages of changed ones are read for them. */
const CLOSED_WITHIN_MS = 14 * DAY_MS;
const MAX_CLOSED_PAGES = 4;
const COMMENTS_PAGE = 100;
const MAX_COMMITS = 30;
const MAX_COMMENTS = 50;
const MAX_TEXT_CHARS = 20_000;
/** How many tasks one text may be linked to: a list of every task is no link. */
const MAX_REFS = 12;
const CLIENT = "Genex-Tasks";
const REFERENCE = /(?<![\w/&])#(\d{1,7})\b/g;

/** How a task or a pull request stands. */
export const TaskState = { Open: "open", Closed: "closed", Merged: "merged" } as const;
export type TaskState = (typeof TaskState)[keyof typeof TaskState];

export interface Label {
  name: string;
  /** Six hex digits, or none. */
  color: string | null;
}

/** A task, or the part of a pull request it shares with one. */
export interface Task {
  number: number;
  title: string;
  state: TaskState;
  author: string;
  labels: Label[];
  assignees: string[];
  milestone: string | null;
  comments: number;
  updatedAt: string | null;
  closedAt: string | null;
  url: string;
  /** The numbers its title and text name. */
  refs: number[];
}

export interface Pull extends Task {
  /** The branch it brings in. */
  branch: string;
  draft: boolean;
}

export interface Commit {
  sha: string;
  title: string;
  author: string;
  at: string | null;
  url: string;
  refs: number[];
}

export interface Comment {
  author: string;
  at: string | null;
  text: string;
}

/** What the overview is made of. */
export interface Listing {
  tasks: Task[];
  pulls: Pull[];
  commits: Commit[];
  /** How many tasks are open on the server, when it says. */
  openCount: number | null;
}

/** One task or pull request in full. */
export interface Detail {
  task: Task;
  pull: Pull | null;
  text: string;
  comments: Comment[];
  /** Comments before the ones told. */
  earlier: number;
  /** A pull request's own commits. */
  commits: Commit[];
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const rowOf = (value: unknown): Row => (isRow(value) ? value : {});
const rowsOf = (value: unknown): Row[] => (Array.isArray(value) ? value.filter(isRow) : []);
const textOf = (value: unknown): string => (typeof value === "string" ? value : "");
const timeOf = (value: unknown): string | null => {
  const said = textOf(value);
  return Number.isNaN(Date.parse(said)) ? null : said;
};
const countOf = (value: unknown): number => (typeof value === "number" && value > 0 ? Math.floor(value) : 0);
const loginOf = (value: unknown): string => textOf(rowOf(value).login);

/** The task numbers a text names, each once, in their order. */
export function referencesIn(text: string): number[] {
  const numbers = [...text.matchAll(REFERENCE)].map(([, digits]) => Number(digits));
  return [...new Set(numbers)].slice(0, MAX_REFS);
}

function labelOf(value: Row): Label {
  const color = textOf(value.color).replace(/^#/, "");
  return { name: textOf(value.name), color: /^[0-9a-f]{6}$/i.test(color) ? color : null };
}

function stateOf(value: Row): TaskState {
  // GitHub says when a pull request went in; Gitea says that it did.
  if (value.merged === true || timeOf(value.merged_at)) return TaskState.Merged;
  return value.state === "open" ? TaskState.Open : TaskState.Closed;
}

/** A task as the server tells it. Its page's address is made here, so no answer chooses what opens. */
function taskOf(repo: Repo, value: Row): Task {
  const number = countOf(value.number);
  const title = textOf(value.title);
  return {
    number,
    title,
    state: stateOf(value),
    author: loginOf(value.user),
    labels: rowsOf(value.labels).map(labelOf),
    assignees: rowsOf(value.assignees).map(loginOf).filter(Boolean),
    milestone: textOf(rowOf(value.milestone).title) || null,
    comments: countOf(value.comments),
    updatedAt: timeOf(value.updated_at),
    closedAt: timeOf(value.closed_at),
    url: pageOf(repo, number),
    refs: referencesIn(`${title}\n${textOf(value.body)}`).filter((named) => named !== number),
  };
}

const pullOf = (repo: Repo, value: Row): Pull => ({
  ...taskOf(repo, value),
  branch: textOf(rowOf(value.head).ref),
  draft: value.draft === true,
});

function commitOf(repo: Repo, value: Row): Commit {
  const commit = rowOf(value.commit);
  const message = textOf(commit.message);
  const author = rowOf(commit.author);
  const sha = textOf(value.sha);
  return {
    sha,
    title: message.split("\n", 1)[0] ?? "",
    author: textOf(author.name) || loginOf(value.author),
    at: timeOf(author.date),
    url: commitPageOf(repo, sha),
    refs: referencesIn(message),
  };
}

const commentOf = (value: Row): Comment => ({
  author: loginOf(value.user),
  at: timeOf(value.created_at),
  text: textOf(value.body).slice(0, MAX_TEXT_CHARS),
});

/** What a refusal means: with no token kept, one is needed; a kept one was refused or does not reach. */
function refusalOf(response: Response, token: string | null): ProblemCode {
  const { status, headers } = response;
  const spent = status === 403 && headers.get("x-ratelimit-remaining") === "0";
  if (status === 429 || spent) return ProblemCode.Busy;
  if (status >= 500) return ProblemCode.Unreachable;
  // GitHub answers 404 for a private repository, as a server does for one that is not there.
  if (!token && [401, 403, 404].includes(status)) return ProblemCode.NeedsToken;
  if (status === 401) return ProblemCode.TokenRefused;
  return [403, 404].includes(status) ? ProblemCode.NoAccess : ProblemCode.NotAForge;
}

/** The body of an answer, given up on once it is longer than any real one. */
async function bodyOf(response: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of response.body ?? []) {
    size += part.byteLength;
    if (size > MAX_ANSWER_BYTES) throw new TasksProblem(ProblemCode.NotAForge);
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** Who asks the server: the repository, the token kept for its server, and the call's own stop. */
export interface Asking {
  repo: Repo;
  token: string | null;
  signal: AbortSignal;
}

interface Answer {
  value: unknown;
  /** How many there are in all, when the server counts them. */
  total: number | null;
}

async function ask({ repo, token, signal }: Asking, route: string): Promise<Answer> {
  const scheme = repo.kind === ForgeKind.GitHub ? "Bearer" : "token";
  const headers = { accept: "application/json", "user-agent": CLIENT };
  const limit = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${repo.api}${route}`, {
      headers: token ? { ...headers, authorization: `${scheme} ${token}` } : headers,
      redirect: "error",
      signal: limit,
    });
    text = await bodyOf(response);
  } catch (cause) {
    if (signal.aborted || cause instanceof TasksProblem) throw cause;
    throw new TasksProblem(ProblemCode.Unreachable, { cause });
  }
  if (!response.ok) throw new TasksProblem(refusalOf(response, token));
  try {
    const counted = response.headers.get("x-total-count");
    return { value: JSON.parse(text), total: counted && /^\d+$/.test(counted) ? Number(counted) : null };
  } catch (cause) {
    throw new TasksProblem(ProblemCode.NotAForge, { cause });
  }
}

/** A list's question, the newest change first where the server can: Gitea sorts pull requests so, never tasks. */
function listQuery(kind: ForgeKind, state: "open" | "closed", most: number): string {
  if (kind === ForgeKind.GitHub) return `state=${state}&per_page=${most}&sort=updated&direction=desc`;
  return `state=${state}&limit=${most}&sort=recentupdate`;
}

/** GitHub lists pull requests among the tasks; Gitea is asked to leave them out. */
const isPullRow = (value: Row): boolean => isRow(value.pull_request);

/** Whether the token (or no token) reaches the repository: throws the reason when it doesn't. */
export async function checkAccess(asking: Asking): Promise<void> {
  const { value } = await ask(asking, "");
  if (!textOf(rowOf(value).name)) throw new TasksProblem(ProblemCode.NotAForge);
}

const newestFirst =
  <T>(timeAt: (one: T) => string | null) =>
  (a: T, b: T): number =>
    (Date.parse(timeAt(b) ?? "") || 0) - (Date.parse(timeAt(a) ?? "") || 0);

/** The tasks closed lately, the last one first. Both servers are asked by change, so their pages are sorted here. */
async function closedTasks(asking: Asking, only: string): Promise<Task[]> {
  const { repo } = asking;
  const since = new Date(Date.now() - CLOSED_WITHIN_MS).toISOString();
  const route = `/issues?${listQuery(repo.kind, "closed", PAGE_SIZE)}${only}&since=${since}`;
  const first = await ask(asking, route);
  const pages = Math.min(Math.ceil((first.total ?? 0) / PAGE_SIZE), MAX_CLOSED_PAGES);
  const more = Array.from({ length: Math.max(0, pages - 1) }, (_, index) => ask(asking, `${route}&page=${index + 2}`));
  return [first, ...(await Promise.all(more))]
    .flatMap(({ value }) => rowsOf(value))
    .filter((row) => !isPullRow(row))
    .map((row) => taskOf(repo, row))
    .sort(newestFirst((task) => task.closedAt))
    .slice(0, MAX_CLOSED);
}

/** The repository's tasks, pull requests and newest commits. */
export async function readListing(asking: Asking): Promise<Listing> {
  const { repo } = asking;
  const gitea = repo.kind === ForgeKind.Gitea;
  const only = gitea ? "&type=issues" : "";
  const commitQuery = gitea
    ? `limit=${MAX_COMMITS}&stat=false&files=false&verification=false`
    : `per_page=${MAX_COMMITS}`;
  const [open, closed, openPulls, closedPulls, commits] = await Promise.all([
    ask(asking, `/issues?${listQuery(repo.kind, "open", PAGE_SIZE)}${only}`),
    closedTasks(asking, only),
    ask(asking, `/pulls?${listQuery(repo.kind, "open", PAGE_SIZE)}`),
    ask(asking, `/pulls?${listQuery(repo.kind, "closed", MAX_CLOSED)}`),
    ask(asking, `/commits?${commitQuery}`).catch(noCommits),
  ]);
  const tasks = rowsOf(open.value)
    .filter((row) => !isPullRow(row))
    .map((row) => taskOf(repo, row))
    .sort(newestFirst((task) => task.updatedAt));
  return {
    tasks: [...tasks, ...closed],
    pulls: [...rowsOf(openPulls.value), ...rowsOf(closedPulls.value)].map((row) => pullOf(repo, row)),
    commits: rowsOf(commits.value).map((row) => commitOf(repo, row)),
    openCount: open.total,
  };
}

/** A repository with no commit yet answers its commits with an error: its tasks are still read. */
function noCommits(error: unknown): Answer {
  const empty: readonly ProblemCode[] = [ProblemCode.NotAForge, ProblemCode.NoAccess, ProblemCode.NeedsToken];
  if (error instanceof TasksProblem && empty.includes(error.code)) return { value: [], total: null };
  throw error;
}

/** The newest comments of a task with `count` of them, and how many came before those. */
async function commentsOf(
  asking: Asking,
  number: number,
  count: number,
): Promise<Pick<Detail, "comments" | "earlier">> {
  if (count === 0) return { comments: [], earlier: 0 };
  // Gitea hands over every comment at once; GitHub pages them, the oldest first.
  const last = Math.max(1, Math.ceil(count / COMMENTS_PAGE));
  const page = asking.repo.kind === ForgeKind.GitHub ? `?per_page=${COMMENTS_PAGE}&page=${last}` : "";
  const { value } = await ask(asking, `/issues/${number}/comments${page}`);
  const comments = rowsOf(value).map(commentOf).slice(-MAX_COMMENTS);
  return { comments, earlier: Math.max(0, count - comments.length) };
}

/** The task's own row. An answer of "not there" is the task's only where the repository itself can be read. */
async function taskRow(asking: Asking, number: number): Promise<Row> {
  try {
    return rowOf((await ask(asking, `/issues/${number}`)).value);
  } catch (cause) {
    const missing: readonly ProblemCode[] = [ProblemCode.NoAccess, ProblemCode.NeedsToken];
    if (!(cause instanceof TasksProblem) || !missing.includes(cause.code)) throw cause;
    await checkAccess(asking);
    throw new TasksProblem(ProblemCode.NoSuchTask, { cause });
  }
}

/** One task or pull request with its text and comments. */
export async function readDetail(asking: Asking, number: number): Promise<Detail> {
  const { repo } = asking;
  const row = await taskRow(asking, number);
  const task = taskOf(repo, row);
  const base = {
    task,
    text: textOf(row.body).slice(0, MAX_TEXT_CHARS),
    ...(await commentsOf(asking, number, task.comments)),
  };
  if (!isPullRow(row)) return { ...base, pull: null, commits: [] };
  const [pull, commits] = await Promise.all([
    ask(asking, `/pulls/${number}`),
    ask(asking, `/pulls/${number}/commits`).catch(noCommits),
  ]);
  return {
    ...base,
    pull: pullOf(repo, rowOf(pull.value)),
    commits: rowsOf(commits.value)
      .map((one) => commitOf(repo, one))
      .slice(0, MAX_COMMITS),
  };
}
