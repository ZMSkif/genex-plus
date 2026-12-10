/**
 * A Godot game's own tests, run by the test framework the project carries: GUT
 * (`addons/gut/gut_cmdln.gd`) or gdUnit4 (`addons/gdUnit4/bin/GdUnitCmdTool.gd`). Genex ships
 * neither, since each Godot minor version wants its own branch of them. A run is a headless Godot
 * job in the sandbox that writes a JUnit report into the project's `.godot` folder, and the answer
 * is read from that report alone: the runner keeps no exit code, and a run that wrote no report
 * failed whatever it printed. The report folder is emptied before each run, so an earlier report is
 * never read as this run's.
 */
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { MINUTE_MS } from "../../shared/duration.ts";
import { isInside } from "../../substrate/paths.ts";
import { type GodotCall, GodotJob } from "./godot-run.ts";

/** The test frameworks Genex knows by their command-line runner. */
export const TestFramework = { Gut: "gut", GdUnit4: "gdunit4" } as const;
export type TestFramework = (typeof TestFramework)[keyof typeof TestFramework];

/** Each framework's command-line runner, as a project path. */
const RUNNER: Record<TestFramework, string> = {
  [TestFramework.Gut]: "addons/gut/gut_cmdln.gd",
  [TestFramework.GdUnit4]: "addons/gdUnit4/bin/GdUnitCmdTool.gd",
};
/** Where a run's JUnit report goes, in the project's own cache folder Godot keeps out of the game. */
export const TEST_REPORT_FOLDER = ".godot/genex-tests";
/** GUT's report file in that folder; gdUnit4 writes `report_<n>/results.xml` there. */
const GUT_REPORT = "junit.xml";
/** The test folders looked for when the call names none. */
const DEFAULT_TEST_FOLDERS = ["test", "tests"] as const;
/** A suite of a small game runs in seconds; a first run compiles every script. */
const TEST_TIMEOUT_MS = 4 * MINUTE_MS;
/** Failures named in an answer, and the characters of each. */
export const MAX_FAILURES = 20;
const MAX_FAILURE_CHARS = 300;
const RES = "res://";

const MESSAGE = {
  NoFramework:
    "This Godot project has no test framework. Add GUT (addons/gut, from the Godot Asset Library or github.com/bitwes/Gut, the branch for this Godot version) or gdUnit4 (addons/gdUnit4, github.com/MikeSchulze/gdUnit4), put tests in res://test, then call test again.",
  Outside: "The test folder must be a folder inside the project, as res://test or test.",
  Missing: (folder: string) => `There is no folder ${folder} in the project.`,
  NoFolder: "There is no test folder: put tests in res://test, or name their folder.",
} as const;

/** The framework the project carries, GUT first; null with none. */
export async function findTestFramework(project: string): Promise<TestFramework | null> {
  for (const framework of [TestFramework.Gut, TestFramework.GdUnit4]) {
    const found = await lstat(path.join(project, RUNNER[framework])).catch(() => null);
    if (found?.isFile()) return framework;
  }
  return null;
}

/** Throws the words that tell the agent how to add a framework. */
export function noFramework(): never {
  throw new Error(MESSAGE.NoFramework);
}

/** A folder named by the call as a project-relative path, or null when it could lead out of the project. */
function relativeFolder(input: string): string | null {
  const bare = input.startsWith(RES) ? input.slice(RES.length) : input;
  const slashed = bare.replaceAll("\\", "/");
  const absolute = slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed) || path.isAbsolute(bare);
  const parts = slashed.split("/").filter((part) => part && part !== ".");
  if (absolute || parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

/** Whether a project-relative folder is a real folder whose real path stays in the project. */
async function folderInside(project: string, relative: string): Promise<"inside" | "outside" | "missing"> {
  const full = path.join(project, relative);
  if (!(await stat(full).catch(() => null))?.isDirectory()) return "missing";
  const [root, real] = await Promise.all([realpath(project), realpath(full)]);
  return isInside(root, real) ? "inside" : "outside";
}

/** The test folder as `res://…`: the one the call names, else the first of res://test and res://tests there. */
export async function testFolder(project: string, named: unknown): Promise<string> {
  if (named === undefined || named === "") {
    for (const folder of DEFAULT_TEST_FOLDERS)
      if ((await folderInside(project, folder)) === "inside") return `${RES}${folder}`;
    throw new Error(MESSAGE.NoFolder);
  }
  const relative = typeof named === "string" ? relativeFolder(named) : null;
  if (relative === null) throw new Error(MESSAGE.Outside);
  const where = await folderInside(project, relative);
  if (where === "outside") throw new Error(MESSAGE.Outside);
  if (where === "missing") throw new Error(MESSAGE.Missing(`${RES}${relative}`));
  return `${RES}${relative}`;
}

/**
 * The report folder, empty, before a run: an earlier report is never read as this one's, and GUT
 * writes its report only into a folder that is there. A link there is removed, never followed.
 */
export async function clearReports(project: string): Promise<void> {
  const folder = path.join(project, TEST_REPORT_FOLDER);
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
}

/** The framework's runner on `folder`, headless, its JUnit report in {@link TEST_REPORT_FOLDER}. */
export function testCall(project: string, framework: TestFramework, folder: string): GodotCall {
  const runner = `${RES}${RUNNER[framework]}`;
  const reports = `${RES}${TEST_REPORT_FOLDER}`;
  const options =
    framework === TestFramework.Gut
      ? [`-gdir=${folder}`, "-ginclude_subdirs", "-gexit", `-gjunit_xml_file=${reports}/${GUT_REPORT}`]
      : ["-a", folder, "--ignoreHeadlessMode", "-c", "-rd", reports];
  return {
    job: GodotJob.Test,
    args: ["--headless", "--path", project, "-s", runner, ...options],
    cwd: project,
    reads: [],
    writes: [project],
    timeoutMs: TEST_TIMEOUT_MS,
    gpu: false,
  };
}

/** The XML files a run left in the report folder, newest first. */
async function reportFiles(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".xml"))
    .map((entry) => path.join(entry.parentPath, entry.name));
  const dated = await Promise.all(files.map(async (file) => ({ file, at: (await stat(file)).mtimeMs })));
  return dated.sort((a, b) => b.at - a.at).map((entry) => entry.file);
}

/** The run's report, or null when it wrote none. */
export async function readReport(project: string): Promise<string | null> {
  const [newest] = await reportFiles(path.join(project, TEST_REPORT_FOLDER));
  return newest ? readFile(newest, "utf8") : null;
}

/** What a JUnit report says: counts, and each failure as `suite › test: message`. */
export type JunitResult = { tests: number; failed: number; skipped: number; failures: string[] };

const XML_ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&" };
const unescapeXml = (text: string): string =>
  text.replace(/&(lt|gt|quot|apos|amp);/g, (found) => XML_ENTITIES[found] ?? found);
const attribute = (attributes: string, name: string): string =>
  unescapeXml(new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1] ?? "");

/** A failure's words: its text (CDATA kept), else its message, on one line and cut short. */
function failureText(body: string): string {
  const found = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
  const inner = (found?.[3] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  const text = unescapeXml(inner).trim() || attribute(found?.[2] ?? "", "message");
  return text.replace(/\s+/g, " ").slice(0, MAX_FAILURE_CHARS);
}

/** Reads a JUnit report as GUT and gdUnit4 write it. */
export function readJunit(xml: string): JunitResult {
  const result: JunitResult = { tests: 0, failed: 0, skipped: 0, failures: [] };
  for (const found of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const [, attributes = "", body = ""] = found;
    result.tests += 1;
    if (/<(failure|error)\b/.test(body)) {
      result.failed += 1;
      const name = `${attribute(attributes, "classname")} › ${attribute(attributes, "name")}`;
      if (result.failures.length < MAX_FAILURES) result.failures.push(`${name}: ${failureText(body)}`);
    } else if (/<skipped\b/.test(body)) result.skipped += 1;
  }
  return result;
}
