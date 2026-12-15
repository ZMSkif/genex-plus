/**
 * The bundled Godot Studio plugin's one tool, log-asset: it keeps ASSET-SOURCES.md at the game's
 * root as a table with one row per outside file, replaces a file's row on a second call, keeps every
 * row when calls come at once, never overwrites a file of the same name it did not write, and refuses
 * a hostile path, link or argument without writing anything. A fake host holds the game's files.
 * And no bundled plugin seats a worker that needs plugin tools as a reader.
 */
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { activate, GodotStudioFailure, logAsset } from "../../src/plugins/godot-studio/backend.mjs";

const LOG = "ASSET-SOURCES.md";
const DAY = new Date("2026-12-12T10:00:00Z");

/** A game's files in memory, read and written as the host's project services do. */
function fakeGame(files: Record<string, string> = {}) {
  const kept = new Map(Object.entries(files));
  const writes: string[] = [];
  const host = async (method: string, args: { path: string; text?: string }) => {
    // A turn of the event loop, as a real host answer takes, so calls at once interleave.
    await new Promise((resolve) => setImmediate(resolve));
    if (method === "project.read") {
      const text = kept.get(args.path);
      if (text === undefined) throw new Error(`ENOENT: ${args.path}`);
      return text;
    }
    if (method === "project.write") {
      writes.push(args.path);
      kept.set(args.path, String(args.text));
      return true;
    }
    throw new Error(`unexpected ${method}`);
  };
  return { ctx: { host }, kept, writes };
}

/** The log's rows: the table lines after its rule. */
const rowsOf = (text: string) =>
  text.split("\n").filter((line) => line.startsWith("| ") && !line.startsWith("| File") && !line.startsWith("| ---"));
/** A row's cells as Markdown reads them: a pipe splits unless a backslash escapes it, and `\\` is one backslash. */
function cellsOf(row: string) {
  const cells: string[] = [];
  let current = "";
  let escaped = false;
  for (const ch of row.slice(1)) {
    if (!escaped && ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    escaped = !escaped && ch === "\\";
    current += ch;
  }
  return cells;
}

const CRATE = { file: "assets/free-assets/x/crate.gltf", source: "Poly Haven", license: "CC0" };

describe("godot studio: log-asset", () => {
  it("writes the log with its header and one row per file, replacing a file's row on a second call", async () => {
    const { ctx, kept } = fakeGame();
    const first = await logAsset({ ...CRATE, url: "https://polyhaven.com/a/crate" }, ctx, () => DAY);
    assert.deepEqual(first, { log: LOG, file: CRATE.file, rows: 1 });
    await logAsset({ file: "assets/a.ogg", source: "ACE-Step", license: "MIT", prompt: "calm loop" }, ctx, () => DAY);
    const again = await logAsset({ ...CRATE, license: "CC0 1.0" }, ctx, () => DAY);
    assert.equal(again.rows, 2);
    const text = kept.get(LOG) ?? "";
    assert.match(text, /^# Asset sources\n/);
    const rows = rowsOf(text);
    assert.equal(rows.length, 2);
    assert.deepEqual(cellsOf(rows[1]), [
      "`assets/free-assets/x/crate.gltf`",
      "Poly Haven",
      "-",
      "CC0 1.0",
      "2026-12-12",
      "-",
      "-",
    ]);
  });

  it("is reached through the plugin's tool by name", async () => {
    const { ctx, kept } = fakeGame();
    const plugin = await activate({} as never);
    const tool = plugin.tool;
    assert.ok(tool);
    await tool("log-asset", CRATE, ctx as never);
    assert.equal(rowsOf(kept.get(LOG) ?? "").length, 1);
    await assert.rejects(() => tool("other", {}, ctx as never), { code: GodotStudioFailure.UnknownTool });
  });

  it("keeps every row when several files are logged at once", async () => {
    const { ctx, kept } = fakeGame();
    await Promise.all(
      ["a", "b", "c", "d"].map((name) => logAsset({ ...CRATE, file: `assets/${name}.glb` }, ctx, () => DAY)),
    );
    assert.equal(rowsOf(kept.get(LOG) ?? "").length, 4);
  });

  it("keeps the table whole when a value holds a backslash before a pipe or a line break", async () => {
    const { ctx, kept } = fakeGame();
    await logAsset({ ...CRATE, source: "Kenney \\| tools", prompt: "two\nlines | here" }, ctx, () => DAY);
    const [row] = rowsOf(kept.get(LOG) ?? "");
    assert.equal(cellsOf(row).length, 7, row);
  });

  it("starts the log over an empty ASSET-SOURCES.md", async () => {
    const { ctx, kept } = fakeGame({ [LOG]: "  \n\n" });
    await logAsset(CRATE, ctx, () => DAY);
    assert.equal(rowsOf(kept.get(LOG) ?? "").length, 1);
  });

  it("never overwrites an ASSET-SOURCES.md it did not write", async () => {
    const mine = "# My notes\n\nThe crate came from a friend.\n";
    const { ctx, kept, writes } = fakeGame({ [LOG]: mine });
    await assert.rejects(() => logAsset(CRATE, ctx, () => DAY), { code: GodotStudioFailure.LogForeign });
    assert.equal(kept.get(LOG), mine);
    assert.deepEqual(writes, []);
  });

  const hostile: Array<[string, Record<string, unknown> | null, string]> = [
    ["no arguments", null, GodotStudioFailure.BadFile],
    ["a climbing path", { ...CRATE, file: "../outside.glb" }, GodotStudioFailure.BadFile],
    ["a climbing path in the middle", { ...CRATE, file: "assets/../../x.glb" }, GodotStudioFailure.BadFile],
    ["an absolute path", { ...CRATE, file: "/etc/passwd" }, GodotStudioFailure.BadFile],
    ["a drive path", { ...CRATE, file: "C:\\Windows\\x.glb" }, GodotStudioFailure.BadFile],
    ["a path with a control character", { ...CRATE, file: "assets/a\u0000.glb" }, GodotStudioFailure.BadFile],
    ["a path that is not text", { ...CRATE, file: 42 }, GodotStudioFailure.BadFile],
    ["a path longer than a row keeps", { ...CRATE, file: `assets/${"a".repeat(300)}.glb` }, GodotStudioFailure.BadFile],
    ["a source that is not text", { ...CRATE, source: { name: "x" } }, GodotStudioFailure.Missing],
    ["no license", { ...CRATE, license: "" }, GodotStudioFailure.Missing],
    ["a script link", { ...CRATE, url: "javascript:alert(1)" }, GodotStudioFailure.BadUrl],
    ["a file link", { ...CRATE, url: "file:///C:/Users/x/secret.txt" }, GodotStudioFailure.BadUrl],
    ["a link that is not one", { ...CRATE, url: "polyhaven crate" }, GodotStudioFailure.BadUrl],
  ];
  for (const [what, args, code] of hostile) {
    it(`refuses ${what} without writing anything`, async () => {
      const { ctx, writes } = fakeGame();
      await assert.rejects(() => logAsset(args, ctx, () => DAY), { code });
      assert.deepEqual(writes, []);
    });
  }
});

describe("the bundled plugins' worker types", () => {
  it("never seat a worker that calls plugin tools as a reader, who is given none", async () => {
    const plugins = path.join(import.meta.dirname, "../../src/plugins");
    const readers: string[] = [];
    for (const id of await readdir(plugins)) {
      const text = await readFile(path.join(plugins, id, "plugin.json"), "utf8").catch(() => "{}");
      const types: Array<{ id: string; isolation: string }> = JSON.parse(text).workerTypes ?? [];
      readers.push(...types.filter((type) => type.isolation === "read").map((type) => `${id}: ${type.id}`));
    }
    assert.deepEqual(readers, []);
  });
});
