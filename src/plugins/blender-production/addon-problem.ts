/**
 * What can go wrong when the person adds or removes add-ons, as codes with their facts: the page says
 * them in the person's language. The English here is for logs and for a page that doesn't know a code.
 */

/** Why an add-on could not be added, installed or removed. */
export const AddonProblem = {
  Choice: "choice",
  Busy: "busy",
  Stopped: "stopped",
  NotOffered: "not-offered",
  Blocked: "blocked",
  SiteUnreachable: "site-unreachable",
  SiteRefused: "site-refused",
  SiteElsewhere: "site-elsewhere",
  SiteAnswer: "site-answer",
  SiteBroke: "site-broke",
  BadDownload: "bad-download",
  CopyChanged: "copy-changed",
  NoBlender: "no-blender",
  NoOwnBlender: "no-own-blender",
  BlenderRunning: "blender-running",
  CannotTell: "cannot-tell",
  AlreadyThere: "already-there",
  NotOurs: "not-ours",
  CommandFailed: "command-failed",
  PackagesLost: "packages-lost",
  SwitchedOff: "switched-off",
  NotSwitchedOn: "not-switched-on",
  NoSpace: "no-space",
  Unexpected: "unexpected",
} as const;
export type AddonProblem = (typeof AddonProblem)[keyof typeof AddonProblem];

/** What the system calls a full disk. */
const NO_SPACE = "ENOSPC";

/** The facts a problem's words name. */
export type ProblemFacts = Readonly<Record<string, string | number>>;

/** A problem as it is thrown. */
export class AddonError extends Error {
  readonly code: AddonProblem;
  readonly facts: ProblemFacts;
  constructor(code: AddonProblem, facts: ProblemFacts = {}) {
    super(`Blender add-ons: ${code}${Object.keys(facts).length ? ` ${JSON.stringify(facts)}` : ""}`);
    this.code = code;
    this.facts = facts;
  }
}

/** A problem to throw. */
export const problem = (code: AddonProblem, facts?: ProblemFacts) => new AddonError(code, facts);

/** Any error as a code with facts, for the page. */
export function problemOf(error: unknown): { code: AddonProblem; facts: ProblemFacts } {
  if (error instanceof AddonError) return { code: error.code, facts: error.facts };
  if ((error as { code?: unknown } | null)?.code === NO_SPACE) return { code: AddonProblem.NoSpace, facts: {} };
  return { code: AddonProblem.Unexpected, facts: { detail: error instanceof Error ? error.message : String(error) } };
}
