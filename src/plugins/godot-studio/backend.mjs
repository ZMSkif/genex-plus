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
/** The longest value a cell keeps. */
const MAX_CELL = 300;
/** The most rows the log keeps before it refuses more (a game with this many needs a real ledger). */
const MAX_ROWS = 2000;
/** A game path: plain parts, no traversal, no drive or leading slash. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: a path part refuses every control character on purpose.
const PLAIN_PART = /^[^<>:"|?*\u0000-\u001f]+$/;

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The file argument as a game-relative path with forward slashes, or a refusal. */
function gamePath(raw) {
  const text = String(raw ?? "")
    .trim()
    .replaceAll("\\", "/");
  const parts = text.split("/").filter((part) => part && part !== ".");
  const unsafe = !text || text.startsWith("/") || /^[A-Za-z]:/.test(text) || parts.includes("..");
  if (unsafe || parts.length === 0 || !parts.every((part) => PLAIN_PART.test(part))) {
    throw failure("bad-file", "file must be the asset's path inside the game, as assets/kenney/tree.glb.");
  }
  return parts.join("/");
}

/** One table cell: one line, pipes escaped, cut short. */
function cell(raw) {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replaceAll("|", "\\|")
    .slice(0, MAX_CELL);
}

/** The log's rows as they stand (lines after the header that start with `|`), keyed by their file. */
function rowsOf(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith("| ---"));
  if (start < 0) return [];
  return lines.slice(start + 1).filter((line) => line.startsWith("| "));
}

/** The file a row is for: its first cell, with its code ticks taken off. */
const rowFile = (row) => row.slice(2).split(" | ")[0]?.replace(/^`|`$/g, "");

async function logAsset(args, ctx) {
  const file = gamePath(args.file);
  const source = cell(args.source);
  const license = cell(args.license);
  if (!source || !license)
    throw failure("missing", "source and license are both needed: say who made it and under what terms.");
  const existing = await ctx.host("project.read", { path: LOG_FILE }).catch(() => "");
  const rows = rowsOf(existing).filter((row) => rowFile(row) !== file);
  if (rows.length >= MAX_ROWS) throw failure("log-full", `${LOG_FILE} already has ${MAX_ROWS} rows.`);
  const date = new Date().toISOString().slice(0, 10);
  const row = `| \`${cell(file)}\` | ${source} | ${cell(args.plan) || "-"} | ${license} | ${date} | ${cell(args.prompt) || "-"} | ${cell(args.url) || "-"} |`;
  const text = [...HEADER, ...rows, row, ""].join("\n");
  await ctx.host("project.write", { path: LOG_FILE, text });
  return { log: LOG_FILE, file, rows: rows.length + 1 };
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "log-asset") return logAsset(args, ctx);
    throw failure("unknown-tool", `No tool named ${name}.`);
  },
});
