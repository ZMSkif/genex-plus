/**
 * Where a game's tasks live: the Gitea (or Forgejo) server or GitHub its git remote names. Only an
 * address is read here. A login inside the remote's address is dropped, never kept or shown.
 */
import { isIP } from "node:net";

/** The kinds of server the plugin reads. */
export const ForgeKind = { Gitea: "gitea", GitHub: "github" } as const;
export type ForgeKind = (typeof ForgeKind)[keyof typeof ForgeKind];

/** A repository on its server. */
export interface Repo {
  kind: ForgeKind;
  /** The server's address, with the folder it is served under when it has one; a token belongs to it. */
  server: string;
  owner: string;
  name: string;
  /** The address its API requests start with. */
  api: string;
}

const GITHUB_HOSTS: ReadonlySet<string> = new Set(["github.com", "www.github.com"]);
const GITHUB_SERVER = "https://github.com";
const GITHUB_API = "https://api.github.com";
const GITEA_API = "/api/v1";
/** `git@host:owner/repo.git`; a one-letter host is a Windows drive. */
const SCP_ADDRESS = /^(?:[\w.-]+@)?([\w.-]{2,}):(?!\/\/)(.+)$/;
const WEB_PROTOCOLS: ReadonlySet<string> = new Set(["https:", "http:"]);
const SSH_PROTOCOLS: ReadonlySet<string> = new Set(["ssh:", "git+ssh:"]);
const PATH_PART = /^[\w.-]+$/;
/** Addresses of this computer and of a home or office network. */
const PRIVATE_IPV4 = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** Whether `host` is this computer or a machine on its own network, where plain http is usual. */
function isNear(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "");
  return bare === "localhost" || bare === "::1" || (isIP(bare) === 4 && PRIVATE_IPV4.test(bare));
}

const isPathPart = (part: string): boolean => PATH_PART.test(part) && part !== "." && part !== "..";

/** The server part of a remote's address and the path after it; null for a folder or another protocol. */
function partsOf(remote: string): { origin: string; host: string; path: string } | null {
  const scp = remote.includes("://") ? null : SCP_ADDRESS.exec(remote);
  if (scp?.[1] && scp[2])
    return { origin: `https://${scp[1].toLowerCase()}`, host: scp[1].toLowerCase(), path: scp[2] };
  const url = URL.canParse(remote) ? new URL(remote) : null;
  if (!url?.hostname) return null;
  // The web address of a server reached over ssh is taken to be its plain https one.
  if (SSH_PROTOCOLS.has(url.protocol))
    return { origin: `https://${url.hostname}`, host: url.hostname, path: url.pathname };
  if (!WEB_PROTOCOLS.has(url.protocol)) return null;
  const plain = url.protocol === "http:" && isNear(url.hostname);
  return { origin: `${plain ? "http" : "https"}://${url.host}`, host: url.hostname, path: url.pathname };
}

/** The repository a git remote's address names; null when it names none this plugin can read. */
export function repoOf(remote: string): Repo | null {
  const parts = partsOf(remote.trim());
  const folders = (parts?.path ?? "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/")
    .filter(Boolean);
  const [owner, name] = folders.slice(-2);
  if (!parts || !owner || !name || !folders.every(isPathPart)) return null;
  if (GITHUB_HOSTS.has(parts.host)) {
    if (folders.length !== 2) return null;
    const server = GITHUB_SERVER;
    return { kind: ForgeKind.GitHub, server, owner, name, api: `${GITHUB_API}/repos/${owner}/${name}` };
  }
  const server = [parts.origin, ...folders.slice(0, -2)].join("/");
  return { kind: ForgeKind.Gitea, server, owner, name, api: `${server}${GITEA_API}/repos/${owner}/${name}` };
}

/** The page of a task or a pull request: both servers lead from a task's address to its pull request. */
export const pageOf = ({ server, owner, name }: Repo, number: number): string =>
  `${server}/${owner}/${name}/issues/${number}`;

/** The page of a commit. */
export const commitPageOf = ({ server, owner, name }: Repo, sha: string): string =>
  `${server}/${owner}/${name}/commit/${sha}`;
