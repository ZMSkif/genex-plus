/**
 * What this fork has not taken from upstream Genex yet: it fetches the upstream branch (read only,
 * nothing is pushed), counts the commits waiting, and lists each bundled plugin whose version
 * upstream raised or changed since the fork last merged, beside the version this build ships. It
 * also checks the pinned npm packages the fork's own plugins carry. It merges nothing: merging is
 * `git merge <branch>`, by hand, after reading the list.
 *
 * Usage: node scripts/fork-updates.ts [--from upstream/dev] [--offline]
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** The branch the fork follows unless `--from` names another. */
const DEFAULT_UPSTREAM = "upstream/dev";
/** npm packages a fork plugin ships pinned, each with the plugin that carries it. */
const PINNED_PACKAGES = [{ name: "chrome-devtools-mcp", plugin: "hunyuan-web" }] as const;
const PLUGINS = "src/plugins";

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
const gitOrEmpty = (...args: string[]): string => {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/** A plugin's manifest version at `ref`, or nothing when the plugin is not there. */
function versionAt(ref: string, id: string): string | undefined {
  const text = gitOrEmpty("show", `${ref}:${PLUGINS}/${id}/plugin.json`);
  return text ? (JSON.parse(text) as { version?: string }).version : undefined;
}

/** The version npm's registry calls latest. */
async function latestVersion(name: string): Promise<string> {
  const response = await fetch(`https://registry.npmjs.org/${name}/latest`);
  if (!response.ok) return `unknown (${response.status})`;
  return ((await response.json()) as { version?: string }).version ?? "unknown";
}

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function pluginRows(upstream: string, base: string): string[] {
  const ids = new Set([
    ...readdirSync(PLUGINS),
    ...gitOrEmpty("ls-tree", "--name-only", `${upstream}:${PLUGINS}`).split("\n").filter(Boolean),
  ]);
  const rows: string[] = [];
  for (const id of [...ids].sort()) {
    const ours = versionAt("HEAD", id);
    const theirs = versionAt(upstream, id);
    const touched = gitOrEmpty("diff", "--name-only", base, upstream, "--", `${PLUGINS}/${id}`) !== "";
    if (!touched && ours === theirs) continue;
    rows.push(
      `  ${id.padEnd(24)} ours ${ours ?? "-"}  upstream ${theirs ?? "-"}  ${touched ? "upstream changed it" : ""}`,
    );
  }
  return rows;
}

async function pinnedRows(offline: boolean): Promise<string[]> {
  const manifest = JSON.parse(readFileSync("package.json", "utf8")) as {
    devDependencies?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const rows: string[] = [];
  for (const { name, plugin } of PINNED_PACKAGES) {
    const pinned = manifest.devDependencies?.[name] ?? manifest.dependencies?.[name] ?? "-";
    const latest = offline ? "not checked" : await latestVersion(name);
    rows.push(`  ${name.padEnd(24)} pinned ${pinned}  latest ${latest}  (${plugin})`);
  }
  return rows;
}

async function main() {
  const upstream = argument("--from") ?? DEFAULT_UPSTREAM;
  const offline = process.argv.includes("--offline");
  const remote = upstream.split("/")[0] ?? "upstream";
  if (!offline) git("fetch", "--quiet", remote);
  const base = git("merge-base", "HEAD", upstream);
  const waiting = git("rev-list", "--count", `HEAD..${upstream}`);
  console.log(`${upstream}: ${waiting} commit(s) not merged into ${git("rev-parse", "--abbrev-ref", "HEAD")}`);
  const plugins = pluginRows(upstream, base);
  console.log(plugins.length ? `Bundled plugins:\n${plugins.join("\n")}` : "Bundled plugins: no upstream changes");
  console.log(`Pinned packages:\n${(await pinnedRows(offline)).join("\n")}`);
  console.log(
    [
      "",
      `To take them: git merge ${upstream}, then npm run deps and a build.`,
      "A plugin this fork changed ships only when its version is above the profile's copy: after a",
      "merge keep our version above upstream's (a conflict on the version line is the reminder).",
      `A pinned package: npm install --save-dev --save-exact <name>@<version>, then raise ${path.join(PLUGINS, "<plugin>", "plugin.json")}'s version.`,
    ].join("\n"),
  );
}

await main();
