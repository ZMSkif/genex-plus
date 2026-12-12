/**
 * The client of Genex control (`shared/genex-control.ts`): one request to the running Genex, its
 * answer printed as JSON. The app's Settings → Harness → "Let tools on this computer control
 * Genex" must be on.
 *
 *   node scripts/genex-control.ts status
 *   node scripts/genex-control.ts read <chat id> [lines]
 *   node scripts/genex-control.ts send <chat id> <words…>
 *   node scripts/genex-control.ts stop <chat id>
 *   node scripts/genex-control.ts workers <chat id>
 *
 * `--data <folder>` names the app's data folder (default: Genex Plus's in %APPDATA% on Windows,
 * Application Support on macOS, ~/.config on Linux).
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { GENEX_CONTROL_FILE, type GenexControlAddress, GenexControlOp } from "../src/shared/genex-control.ts";

/** How long the client waits for Genex's answer before it gives up. */
const ANSWER_TIMEOUT_MS = 90_000;

/** The app's own name for its data folder. */
const PRODUCT = "Genex Plus";

/** Where the app keeps its data on this computer. */
function dataFolder(): string {
  if (process.platform === "win32")
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), PRODUCT);
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", PRODUCT);
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), PRODUCT);
}

/** The request a command line asks for. */
function requestOf(args: string[]): Record<string, unknown> {
  const [op, threadId, ...rest] = args;
  switch (op) {
    case GenexControlOp.Status:
      return { op };
    case GenexControlOp.Read:
      return { op, threadId, ...(rest[0] ? { lines: Number(rest[0]) } : {}) };
    case GenexControlOp.Send:
      return { op, threadId, text: rest.join(" ") };
    case GenexControlOp.Stop:
    case GenexControlOp.Workers:
      return { op, threadId };
    default:
      throw new Error(`unknown command ${op ?? "(none)"}: status, read, send, stop or workers`);
  }
}

/** Send one request line and resolve with the answer line. */
function call(address: GenexControlAddress, request: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address.pipe);
    let answer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      answer += chunk;
    });
    socket.on("end", () => resolve(answer.trim()));
    socket.on("error", reject);
    socket.setTimeout(ANSWER_TIMEOUT_MS, () => {
      socket.destroy();
      reject(new Error(`Genex did not answer within ${ANSWER_TIMEOUT_MS / 1000} s`));
    });
    socket.write(`${JSON.stringify({ ...request, token: address.token })}\n`);
  });
}

const argv = process.argv.slice(2);
const at = argv.indexOf("--data");
const folder = at >= 0 ? (argv[at + 1] ?? "") : dataFolder();
const args = at >= 0 ? argv.filter((_, i) => i !== at && i !== at + 1) : argv;
const file = path.join(folder, GENEX_CONTROL_FILE);
if (!fs.existsSync(file)) {
  process.stderr.write(
    `${file} is missing: start Genex and turn on Settings → Harness → Let tools on this computer control Genex.\n`,
  );
  process.exit(2);
}
const address = JSON.parse(fs.readFileSync(file, "utf8")) as GenexControlAddress;
process.stdout.write(`${await call(address, requestOf(args))}\n`);
