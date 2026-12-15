/** The Python on this computer, for the parts of shipped Blender scripts that run without Blender. */
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Python's command here, or null where there is none (on Windows `python3` may only open the Store). */
export const PYTHON =
  ["python3", "python"].find((name) => {
    const { status, stdout } = spawnSync(name, ["-c", "print(1)"], { encoding: "utf8", windowsHide: true });
    return status === 0 && stdout.trim() === "1";
  }) ?? null;

/** Run a script that prints one line of JSON, and read it. */
export async function pythonJson<T>(script: string, args: readonly string[]): Promise<T> {
  const { stdout } = await run(PYTHON ?? "python3", ["-B", script, ...args], { windowsHide: true });
  return JSON.parse(stdout) as T;
}
