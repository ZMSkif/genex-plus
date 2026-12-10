/**
 * Starts the bundled chrome-devtools-mcp against the person's own Chrome, where they are signed in
 * to Tencent's web studio. Studio gives a plugin's server its own home and AppData folders, so
 * Chrome's profile is found through the account's real profile folder (`os.userInfo()` asks
 * Windows for it, not the environment), and handed over as `--userDataDir`. Nothing is sent to
 * Google: usage statistics, CrUX lookups and update checks are off.
 */
import { userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Where the build puts chrome-devtools-mcp beside this script. */
const SERVER = ["chrome-devtools-mcp", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"];

/** Chrome's default profile folder on this system, under the account's real home. */
function chromeUserData(home = userInfo().homedir, platform = process.platform) {
  if (platform === "win32") return path.join(home, "AppData", "Local", "Google", "Chrome", "User Data");
  if (platform === "darwin") return path.join(home, "Library", "Application Support", "Google", "Chrome");
  return path.join(home, ".config", "google-chrome");
}

process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS = "1";
process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = "1";
process.argv.push("--autoConnect", "--userDataDir", chromeUserData(), "--no-usage-statistics", "--no-performance-crux");
await import(pathToFileURL(path.join(import.meta.dirname, ...SERVER)).href);
