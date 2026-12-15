/**
 * The report `test-report` leaves in the game, `playtests/report.md`: what was found by priority,
 * each with how to see it again, what ran, what was not tested, and the rules the priorities follow.
 * Each report replaces the last one; the game's own history keeps the old.
 */
import { writeFileInDir } from "../../substrate/fsx.ts";
import { ownPlaytests, PLAYTESTS_FOLDER } from "./scenario-file.ts";
import { Finding, Priority, RULES } from "./test-priority.ts";

const REPORT_FILE = "report.md";
/** The longest one finding's words are in the file. */
const MAX_LINE = 600;

/** One thing found: how bad, what, and the call that shows it again. */
export type Found = { priority: Priority; kind: Finding; what: string; repeat: string };
/** A report before it is written. */
export type Report = { at: Date; godot: string; findings: Found[]; ran: string[]; notTested: string[] };

/** A game's own words on one line of the file: no line break, no markup of their own. */
const line = (text: string): string =>
  text
    .replace(/\s+/g, " ")
    .slice(0, MAX_LINE)
    .replace(/[\\`*<>[\]|]/g, "\\$&");

const section = (title: string, lines: readonly string[]): string[] => [
  `## ${title}`,
  "",
  ...(lines.length ? lines.map((one) => `- ${one}`) : ["Nothing."]),
  "",
];

const foundLine = ({ priority, what, repeat }: Found): string =>
  `**${priority}** ${line(what)} Again: \`${repeat.replaceAll("`", "'")}\``;

/** The report as Markdown. */
export function reportText({ at, godot, findings, ran, notTested }: Report): string {
  const counts = Object.values(Priority).map(
    (one) => `${one}: ${findings.filter(({ priority }) => priority === one).length}`,
  );
  const when = at.toISOString().slice(0, 16).replace("T", " ");
  return [
    "# Test report",
    "",
    `${when} UTC, Godot ${line(godot)}. ${counts.join(", ")}.`,
    "",
    ...section("Found", findings.map(foundLine)),
    ...section("Ran", ran.map(line)),
    ...section("Not tested", notTested.map(line)),
    ...section(
      "How priorities are given",
      Object.values(Finding).map((kind) => `${RULES[kind].priority}: ${RULES[kind].rule}`),
    ),
  ].join("\n");
}

/** Writes the report into the game; answers its path in the project. */
export async function writeReport(project: string, text: string): Promise<string> {
  await writeFileInDir(await ownPlaytests(project), REPORT_FILE, text);
  return `${PLAYTESTS_FOLDER}/${REPORT_FILE}`;
}
