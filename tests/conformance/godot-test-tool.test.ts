/**
 * The Godot plugin's `test`: the game's own GUT or gdUnit4 tests run headless in the sandbox, and
 * the answer comes from the JUnit report they write (never from a report an earlier run left).
 * No test framework is shipped: a project without one is told how to add one.
 */
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { GodotTool } from "../../src/plugins/godot/backend.ts";
import { GodotJob, type GodotCall } from "../../src/plugins/godot/godot-run.ts";
import { readJunit, TEST_REPORT_FOLDER } from "../../src/plugins/godot/godot-tests.ts";
import { godotBackendFixture } from "../helpers/godot-fake-engine.ts";

type Answer = Record<string, unknown>;
const GUT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="GutTests" failures="1" tests="3">
  <testsuite name="res://test/test_player.gd" tests="3" failures="1" skipped="1">
    <testcase name="test_moves" assertions="1" status="pass" classname="res://test/test_player.gd" time="0.01"></testcase>
    <testcase name="test_jumps" assertions="1" status="fail" classname="res://test/test_player.gd" time="0.01">
      <failure message="failed">[Failed]:  [1] expected to equal [2] &lt;jump&gt;
	at line 12</failure>
    </testcase>
    <testcase name="test_later" assertions="0" status="pending" classname="res://test/test_player.gd" time="0"><skipped message="pending"/></testcase>
  </testsuite>
</testsuites>`;
const GDUNIT_XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites id="2026-12-10" name="report_1" tests="2" failures="0" skipped="0" flaky="0" time="0.2">
  <testsuite id="0" name="ScoreTest" package="test" tests="2" failures="0" errors="0" skipped="0">
    <testcase name="test_adds" classname="ScoreTest" time="0.01" />
    <testcase name="test_resets" classname="ScoreTest" time="0.01" />
  </testsuite>
</testsuites>`;

const valueOf = (call: GodotCall, prefix: string) =>
  call.args.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? "";
const afterFlag = (call: GodotCall, flag: string) => call.args[call.args.indexOf(flag) + 1] ?? "";
const resPath = (project: string, res: string) => path.join(project, res.replace(/^res:\/\//, ""));

async function withFramework(framework: "gut" | "gdunit4" | null, answer?: (call: GodotCall) => Promise<string>) {
  const fixture = await godotBackendFixture({ answers: answer ? { [GodotJob.Test]: answer } : {} });
  await fixture.backend.tool?.(GodotTool.NewGame, { template: "2d", name: "Valley" }, fixture.context());
  fixture.jobs.length = 0;
  const project = path.join(fixture.gameDir, "godot");
  await mkdir(path.join(project, "test"), { recursive: true });
  if (framework === "gut") {
    await mkdir(path.join(project, "addons", "gut"), { recursive: true });
    await writeFile(path.join(project, "addons", "gut", "gut_cmdln.gd"), "extends SceneTree\n");
  }
  if (framework === "gdunit4") {
    await mkdir(path.join(project, "addons", "gdUnit4", "bin"), { recursive: true });
    await writeFile(path.join(project, "addons", "gdUnit4", "bin", "GdUnitCmdTool.gd"), "extends SceneTree\n");
  }
  const run = async (args: Record<string, string | number> = {}) =>
    (await fixture.backend.tool?.(GodotTool.Test, args, fixture.context())) as Answer;
  return { ...fixture, project, run };
}

describe("the Godot test tool", () => {
  it("runs GUT headless after an import and answers from its JUnit report", async () => {
    const game = await withFramework("gut", async (call) => {
      await writeFile(resPath(game.project, valueOf(call, "-gjunit_xml_file=")), GUT_XML);
      return "Run Summary\n";
    });
    const answer = await game.run();
    assert.equal(answer.framework, "gut");
    assert.equal(answer.ok, false);
    assert.deepEqual([answer.tests, answer.passed, answer.failed, answer.skipped], [3, 1, 1, 1]);
    assert.deepEqual(answer.failures, [
      "res://test/test_player.gd › test_jumps: [Failed]: [1] expected to equal [2] <jump> at line 12",
    ]);
    const [imported, ran] = game.jobs;
    assert.equal(imported?.call.job, GodotJob.Import);
    assert.equal(ran?.call.job, GodotJob.Test);
    assert.deepEqual(ran?.call.args.slice(0, 5), [
      "--headless",
      "--path",
      game.project,
      "-s",
      "res://addons/gut/gut_cmdln.gd",
    ]);
    assert.ok(ran?.call.args.includes("-gdir=res://test") && ran.call.args.includes("-gexit"));
    assert.deepEqual(ran?.call.writes, [game.project], "writes only the project");
    assert.equal(ran?.call.gpu, false);
  });

  it("runs gdUnit4 headless with its report in Genex's folder, and passes when every test does", async () => {
    const game = await withFramework("gdunit4", async (call) => {
      const folder = path.join(resPath(game.project, afterFlag(call, "-rd")), "report_1");
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, "results.xml"), GDUNIT_XML);
      return "";
    });
    const answer = await game.run({ path: "test" });
    assert.equal(answer.framework, "gdunit4");
    assert.equal(answer.ok, true);
    assert.deepEqual([answer.tests, answer.passed, answer.failed], [2, 2, 0]);
    const ran = game.jobs.find((job) => job.call.job === GodotJob.Test)?.call;
    assert.equal(afterFlag(ran as GodotCall, "-s"), "res://addons/gdUnit4/bin/GdUnitCmdTool.gd");
    assert.equal(afterFlag(ran as GodotCall, "-a"), "res://test");
    assert.ok(ran?.args.includes("--ignoreHeadlessMode"), "gdUnit4 refuses headless without it");
    assert.equal(afterFlag(ran as GodotCall, "-rd"), `res://${TEST_REPORT_FOLDER}`);
  });

  it("never answers from an earlier run's report: no report this time is a failed run", async () => {
    const game = await withFramework("gut", async () => "SCRIPT ERROR: Parse Error: bad\n");
    const old = path.join(game.project, TEST_REPORT_FOLDER);
    await mkdir(old, { recursive: true });
    await writeFile(path.join(old, "junit.xml"), GDUNIT_XML);
    const answer = await game.run();
    assert.equal(answer.ok, false);
    assert.equal(answer.tests, 0);
    assert.match(String(answer.summary), /no report/i);
    assert.match(String(answer.output), /Parse Error: bad/);
  });

  it("tells how to add a framework when the project has none, running nothing", async () => {
    const game = await withFramework(null);
    await assert.rejects(game.run(), /GUT.*gdUnit4/s);
    assert.equal(game.jobs.length, 0);
  });

  it("refuses a test folder outside the project, running nothing", async () => {
    const game = await withFramework("gut");
    for (const hostile of [
      "../outside",
      "res://../x",
      "C:/Windows",
      "/etc",
      "res://test/../../x",
      "\\\\server\\share",
      7,
    ]) {
      await assert.rejects(game.run({ path: hostile }), /inside the project/, String(hostile));
    }
    await assert.rejects(game.run({ path: "missing" }), /no folder/i);
    assert.equal(game.jobs.length, 0);
    assert.equal(await readFile(path.join(game.project, "project.godot"), "utf8").then(() => true), true);
  });
});

describe("a JUnit report", () => {
  it("counts every test once and names each failure with its first lines", () => {
    const read = readJunit(GUT_XML);
    assert.deepEqual([read.tests, read.failed, read.skipped], [3, 1, 1]);
    assert.equal(readJunit("<testsuites/>").tests, 0);
    assert.equal(readJunit('<testcase name="a" classname="b"><error message="crash"/></testcase>').failed, 1);
  });
});
