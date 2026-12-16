/** Opens a page of the game's repository in the person's browser. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";

const WINDOWS_ROOT = "C:\\Windows";
const MAC_OPEN = "/usr/bin/open";
const LINUX_OPEN = "xdg-open";

/** The system's own program that hands an address to the person's browser. */
export function pageOpener(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  if (platform === "win32") return path.win32.join(env.SystemRoot ?? WINDOWS_ROOT, "explorer.exe");
  return platform === "darwin" ? MAC_OPEN : LINUX_OPEN;
}

/** Open `page`, an address this plugin made itself (`repo.ts`), never one a server or an agent gave. */
export async function openPage(page: string): Promise<void> {
  const child = spawn(pageOpener(process.platform, process.env), [page], { detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}
