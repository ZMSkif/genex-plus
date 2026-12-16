/** Why a game's tasks could not be read, as the code the panel words and an agent reads. */
export const ProblemCode = {
  /** git is not there, or the game's folder holds no repository. */
  NoGit: "no-git",
  /** No remote, or one that is not on a server this plugin reads. */
  NoRemote: "no-remote",
  /** The repository is not open to everybody and no token for its server is saved. */
  NeedsToken: "needs-token",
  TokenRefused: "token-refused",
  /** The token is good and does not reach this repository. */
  NoAccess: "no-access",
  /** The server answers only so many requests an hour. */
  Busy: "busy",
  Unreachable: "unreachable",
  /** Something answered, and it was not a Gitea or GitHub API. */
  NotAForge: "not-a-forge",
  NoSuchTask: "no-such-task",
} as const;
export type ProblemCode = (typeof ProblemCode)[keyof typeof ProblemCode];

/** What each says to an agent; the panel has its own words. */
const WORDS: Record<ProblemCode, string> = {
  "no-git": "This game's folder has no git repository, so there are no tasks to read.",
  "no-remote": "This game's git repository has no remote on a Gitea, Forgejo or GitHub server.",
  "needs-token":
    "The repository is private and no access token is saved: ask the person to add one under Tasks, above the game.",
  "token-refused": "The server refused the saved access token: ask the person to save a new one under Tasks.",
  "no-access": "The saved access token does not reach this repository: it needs to read its issues and code.",
  busy: "The server takes no more requests for now: try again later.",
  unreachable: "The server did not answer.",
  "not-a-forge": "The remote's server did not answer as Gitea, Forgejo or GitHub does.",
  "no-such-task": "There is no task or pull request with that number.",
};

/** A failure with its code. */
export class TasksProblem extends Error {
  readonly code: ProblemCode;
  constructor(code: ProblemCode, options?: ErrorOptions) {
    super(WORDS[code], options);
    this.name = "TasksProblem";
    this.code = code;
  }
}
