// Godot Studio: the one tool behind its skills, log-asset, which keeps ASSET-SOURCES.md at the
// game's root: a table with one row per outside file, so the game can always say where each asset
// came from and under what terms. Everything else this plugin gives is skill text.

/** The log's file, at the game's root (project.write needs a folder that is there). */
const LOG_FILE = "ASSET-SOURCES.md";
const HEADER = [
  "# Asset sources",
  "",
  "Where every outside file in this game came from. Written by godot-studio__log-asset; one row per file.",
  "",
  "| File | Source | Plan | License | Date | Prompt | Link |",
  "| --- | --- | --- | --- | --- | --- | --- |",
];
/** The table's rule line: a log without it is not one this tool wrote. */
const RULE = "| ---";
/** The longest value a cell keeps; a file path must fit one whole, or its row would never match again. */
const MAX_CELL = 300;
const MAX_PATH = MAX_CELL;
/** The most rows the log keeps before it refuses more (a game with this many needs a real ledger). */
const MAX_ROWS = 2000;
/** A game path's part: no character Windows refuses in a name, no control character. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a path part refuses every control character on purpose.
const PLAIN_PART = /^[^<>:"|?*\u0000-\u001f]+$/;
/** The links a row may name: a web page. */
const LINK_PROTOCOLS = new Set(["http:", "https:"]);

/** The codes a refusal carries, which Studio counts and the agent reads. */
export const GodotStudioFailure = {
  BadFile: "bad-file",
  Missing: "missing",
  BadUrl: "bad-url",
  LogFull: "log-full",
  LogForeign: "log-foreign",
  UnknownTool: "unknown-tool",
};

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The file argument as a game-relative path with forward slashes, or a refusal. */
function gamePath(raw) {
  if (typeof raw !== "string" || raw.length > MAX_PATH)
    throw failure(
      GodotStudioFailure.BadFile,
      "file must be the asset's path inside the game, as assets/kenney/tree.glb.",
    );
  const text = raw.trim().replaceAll("\\", "/");
  const parts = text.split("/").filter((part) => part && part !== ".");
  const outside = !text || text.startsWith("/") || /^[A-Za-z]:/.test(text) || parts.includes("..");
  if (outside || parts.length === 0 || !parts.every((part) => PLAIN_PART.test(part))) {
    throw failure(
      GodotStudioFailure.BadFile,
      "file must be the asset's path inside the game, as assets/kenney/tree.glb.",
    );
  }
  return parts.join("/");
}

/** One table cell: one line, cut short, then its backslashes and pipes escaped so the row keeps its columns. */
function cell(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_CELL).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
}

/** A text argument the row needs, or a refusal naming both. */
function required(raw) {
  const value = cell(raw);
  if (!value)
    throw failure(
      GodotStudioFailure.Missing,
      "source and license are both needed: say who made it and under what terms.",
    );
  return value;
}

/** The link argument: absent, or an http(s) address. */
function link(raw) {
  if (raw === undefined || raw === null || raw === "") return "-";
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw failure(GodotStudioFailure.BadUrl, "url must be the http(s) page the file came from.");
  }
  if (!LINK_PROTOCOLS.has(url.protocol))
    throw failure(GodotStudioFailure.BadUrl, "url must be the http(s) page the file came from.");
  return cell(url.href);
}

/**
 * The log's rows as they stand (lines after the table's rule that start with `|`); none for a game
 * without the log. A log that has no table is somebody else's file of the same name: refused.
 */
function rowsOf(text) {
  if (!text.trim()) return [];
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(RULE));
  if (start < 0)
    throw failure(
      GodotStudioFailure.LogForeign,
      `${LOG_FILE} at the game's root is not a log this tool wrote; rename it first.`,
    );
  return lines.slice(start + 1).filter((line) => line.startsWith("| "));
}

/** The file a row is for: its first cell, with its code ticks taken off. */
const rowFile = (row) => row.slice(2).split(" | ")[0]?.replace(/^`|`$/g, "");

/** Log calls run one after another: each reads the log the one before it wrote, so no row is lost. */
let queue = Promise.resolve();

/** Add or replace the row of one outside file in the game's log; `now` gives the row's date. */
export function logAsset(args, ctx, now = () => new Date()) {
  const run = queue.then(() => writeRow(args ?? {}, ctx, now));
  queue = run.catch(() => undefined);
  return run;
}

async function writeRow(args, ctx, now) {
  const file = gamePath(args.file);
  const source = required(args.source);
  const license = required(args.license);
  const url = link(args.url);
  const existing = await ctx.host("project.read", { path: LOG_FILE }).catch(() => "");
  const rows = rowsOf(typeof existing === "string" ? existing : "").filter((row) => rowFile(row) !== file);
  if (rows.length >= MAX_ROWS) throw failure(GodotStudioFailure.LogFull, `${LOG_FILE} already has ${MAX_ROWS} rows.`);
  const date = now().toISOString().slice(0, 10);
  const plan = cell(args.plan) || "-";
  const prompt = cell(args.prompt) || "-";
  const row = `| \`${cell(file)}\` | ${source} | ${plan} | ${license} | ${date} | ${prompt} | ${url} |`;
  const text = [...HEADER, ...rows, row, ""].join("\n");
  await ctx.host("project.write", { path: LOG_FILE, text });
  return { log: LOG_FILE, file, rows: rows.length + 1 };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "log-asset") return logAsset(args, ctx);
    throw failure(GodotStudioFailure.UnknownTool, `No tool named ${name}.`);
  },
});
