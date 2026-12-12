/**
 * Starts the bundled chrome-devtools-mcp against the person's own Chrome, where they are signed in
 * to the studio's site. Studio gives a plugin's server its own home and AppData folders, so
 * Chrome's profile is found through the account's real profile folder (`os.userInfo()` asks
 * Windows for it, not the environment), and handed over as `--userDataDir`. Nothing is sent to
 * Google: usage statistics, CrUX lookups and update checks are off. The flags are
 * `chromeLinkArgs` in browser-check.mjs, where the tests read them.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";
import { chromeLinkArgs } from "./browser-check.mjs";

/**
 * Where the build puts chrome-devtools-mcp beside this script: in `cdm`, a short name, so its deepest
 * file stays under Windows' 260-character paths in an install under the longest user name.
 */
const SERVER = ["cdm", "out", "Default", "gen", "src", "bin", "chrome-devtools-mcp.js"];

process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS = "1";
process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = "1";
process.argv.push(...chromeLinkArgs());
await import(pathToFileURL(path.join(import.meta.dirname, ...SERVER)).href);
