/**
 * A scenario with players in Windows's real sandbox (srt-win), as the app runs it: three copies of a
 * small made-up game meet over loopback as the sandbox user, with the ports Genex's install leaves
 * open and no other, and a stopped call ends all of them. Windows only, on a machine whose sandbox is
 * set up (`GENEX_WINDOWS_SANDBOX=ready`), with `STUDIO_GODOT_BIN` naming a Godot, which is copied
 * into the test's own folder: nothing but that folder is opened to the sandbox user, and no Godot
 * but the copy is looked at or ended.
 */
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { PluginSandboxJobs } from "../../src/substrate/plugins/sandbox-jobs.ts";
import { ProcessSandbox } from "../../src/substrate/spawn.ts";
import { windowsProcesses } from "../../src/substrate/windows-processes.ts";
import { meeting, writeMeetingGame } from "../helpers/godot-meeting-game.ts";
import { liveGame, writeFiles } from "../helpers/godot-neutral-game.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
const READY = process.platform === "win32" && process.env.GENEX_WINDOWS_SANDBOX === "ready" && GODOT !== "";
const SKIP = !READY && "Windows with a provisioned sandbox and STUDIO_GODOT_BIN only";
const LIVE_TIMEOUT_MS = 4 * 60 * 1000;
const WAIT_MS = 30_000;
const LOOK_MS = 500;
/** This run's own name for Godot: the sandbox user's command lines can't be read, so its copies are told by it. */
const OWN_GODOT = `godot-players-${process.pid}.exe`;

let sandbox: ProcessSandbox;
let jobs: PluginSandboxJobs;
let game: Awaited<ReturnType<typeof liveGame>>;

const running = async (): Promise<number> => (await windowsProcesses([OWN_GODOT]))?.length ?? -1;

/** Waits until exactly `count` of this run's Godots run, or the time is up. */
async function until(count: number): Promise<void> {
  for (const ends = Date.now() + WAIT_MS; (await running()) !== count && Date.now() < ends; ) await sleep(LOOK_MS);
  assert.equal(await running(), count);
}

describe("a scenario with players in Windows's sandbox", { skip: SKIP, timeout: LIVE_TIMEOUT_MS }, () => {
  before(async () => {
    const root = realpathSync.native(await tmpDir("godot-players-win-"));
    const [engine, games, scratch] = ["engine", "Game & Co", "scratch"].map((name) => path.join(root, name)) as [
      string,
      string,
      string,
    ];
    for (const folder of [engine, games, scratch]) await mkdir(folder, { recursive: true });
    const godot = path.join(engine, OWN_GODOT);
    await copyFile(GODOT, godot);
    sandbox = await ProcessSandbox.create({
      writableRoots: [games],
      scratchDir: scratch,
      secretPaths: [],
      readableRoots: [engine],
    });
    jobs = new PluginSandboxJobs({ run: (request) => sandbox.run(request), scratch: path.join(scratch, "jobs") });
    const binding = { project: "meeting", directory: games };
    game = await liveGame(root, godot, (method, args) => jobs.call("godot", method, args, binding));
    await writeMeetingGame(game.project);
  });

  after(async () => {
    await jobs?.stopAll();
    await sandbox?.dispose();
    const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
    if (sandbox) await SandboxManager.reset();
  });

  it("three players meet as the sandbox user, and one leaves and comes back", async () => {
    await writeFiles(game.project, { "playtests/meeting.json": JSON.stringify(meeting()) });
    const answer = await game.call("play-scenario", { name: "meeting" });
    assert.equal(answer.ok, true, JSON.stringify(answer, null, 2));
    await until(0);
  });

  it("ends the launcher and every copy when the call is stopped", async () => {
    const wait = [{ wait: 50 }];
    const checks = [{ node: "Points", exists: true }];
    const players = ["--host", "--join"].map((role, index) => ({
      name: `p${index}`,
      args: [role, "--port={port}"],
      steps: wait,
      checks,
    }));
    await writeFiles(game.project, { "playtests/waiting.json": JSON.stringify({ players }) });
    const stop = new AbortController();
    const playing = game.call("play-scenario", { name: "waiting" }, { signal: stop.signal });
    const ended = assert.rejects(playing);
    await until(3);
    stop.abort();
    await ended;
    await until(0);
  });
});
