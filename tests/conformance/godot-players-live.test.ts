/**
 * Scenarios with players against a real Godot, on a small made-up game three copies play together
 * (`godot-meeting-game.ts`): they meet, one's point reaches the others, one leaves and comes back to
 * its own saves; a copy that hangs, closes, errs or sees a wrong value is told by its player's name;
 * and no copy outlives its run, a stop included. Each job goes through the product's Windows runner
 * over a host that starts it as a plain process; `godot-players-windows-live.test.ts` goes through
 * Windows's real sandbox. Machine-dependent, so skipped unless a Godot is named:
 * `STUDIO_GODOT_BIN=C:/Tools/Godot/godot.exe node --test tests/conformance/godot-players-live.test.ts`.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { readdir } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { afterEach, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { SRT_PROXY_PORT_RANGE } from "../../src/substrate/sandbox-unavailable.ts";
import { windowsProcesses } from "../../src/substrate/windows-processes.ts";
import { meeting, writeMeetingGame } from "../helpers/godot-meeting-game.ts";
import { liveGame, writeFiles } from "../helpers/godot-neutral-game.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
const SKIP = (process.platform !== "win32" || !GODOT) && "Windows with STUDIO_GODOT_BIN only";
const LIVE_TIMEOUT_MS = 4 * 60 * 1000;
/** How far above its own port a run holds one, so that no other run takes the same (`genex_players.gd`). */
const CLAIM = 100;
/** How long a stopped copy may take to leave the process list. */
const GONE_MS = 5_000;
const LOOK_MS = 500;

type Play = { result: string; steps: string[]; checks: string[]; failures?: string[]; errors?: string[] };
type Game = Awaited<ReturnType<typeof liveGame>>;

let game: Game;

/** The Godots that run this test's project or one of its runs, and no other's. */
async function ownGodots(): Promise<string[]> {
  const rows = (await windowsProcesses([path.basename(GODOT)])) ?? [];
  const own = game.project.replaceAll("\\", "/").toLowerCase();
  return rows.map(({ args }) => args).filter((args) => args.replaceAll("\\", "/").toLowerCase().includes(own));
}

async function play(name: string, scenario: object, more = {}): Promise<Play> {
  await writeFiles(game.project, { [`playtests/${name}.json`]: JSON.stringify(scenario) });
  const answer = await game.call("play-scenario", { name }, more);
  const [only] = answer.plays as Play[];
  return only ?? assert.fail(JSON.stringify(answer));
}

/** One wrong turn for anna, the others only there. */
const turning = (key: string, checks: object[] = []) => {
  const there = { until: { node: "/root/Net", property: "players", above: 1 }, within: 15 };
  return {
    players: [
      { name: "host", args: ["--host", "--port={port}"], steps: [there, { wait: 1 }], checks },
      { name: "anna", args: ["--join", "--port={port}"], steps: [there, { press: key }, { wait: 1 }], checks },
    ],
  };
};

describe("scenarios with players on a real Godot", { skip: SKIP, timeout: LIVE_TIMEOUT_MS }, () => {
  before(async () => {
    game = await liveGame(await tmpDir("godot-players-"), GODOT);
    await writeMeetingGame(game.project);
  });

  afterEach(async () => {
    for (const ends = Date.now() + GONE_MS; (await ownGodots()).length > 0 && Date.now() < ends; ) await sleep(LOOK_MS);
    assert.deepEqual(await ownGodots(), [], "a copy outlived its run");
    assert.deepEqual(await readdir(path.join(game.project, ".godot", "genex-scenarios")), []);
  });

  it("three players meet, see one another's points, and one leaves and comes back to its own saves", async () => {
    const played = await play("meeting", meeting());
    assert.equal(played.result, "passed", JSON.stringify(played, null, 2));
    assert.equal(played.checks.length, 6);
    assert.ok(played.steps.some((line) => /^ben: \d+\.\ds until .*players equals 3: ok/.test(line)));
    const moment = (line: RegExp) => Number(played.steps.find((one) => line.test(one))?.match(/(\d+\.\d)s/)?.[1]);
    assert.ok(moment(/^host: .*ready for the next/) >= 1, "the host said when the others may come");
    assert.ok(moment(/^anna: /) > moment(/^host: .*ready for the next/), "nobody started before that");
    assert.deepEqual(await readdir(path.join(game.userData, "Genex", "plays")), [], "a copy's saves stayed");
  });

  it("plays two runs at once apart, and none while every port is another run's", async () => {
    const both = await Promise.all(["one", "two"].map((name) => play(name, turning("space"))));
    assert.deepEqual(
      both.map(({ result }) => result),
      ["passed", "passed"],
    );
    const [low, high] = SRT_PROXY_PORT_RANGE;
    const held = [];
    for (let port = low; port <= high; port += 1) held.push(createServer().listen(port + CLAIM, "127.0.0.1"));
    await Promise.all(held.map((server) => once(server, "listening")));
    try {
      const answer = await game.call("play-scenario", { name: "one" });
      assert.deepEqual([answer.ok, answer.plays], [false, []]);
      assert.match(String(answer.notPlayed), /^one at 1280x720: none of the ports 60080 to 60089/);
    } finally {
      for (const server of held) server.close();
    }
  });

  it("names the player that saw a wrong value, and the one whose copy printed an error", async () => {
    const wrong = [{ node: "/root/Net", property: "points", equals: 2 }];
    const played = await play("wrong", turning("space", wrong));
    assert.equal(played.result, "failed");
    assert.match(String(played.failures?.[0]), /^host: \d+\.\ds \/root\/Net:points equals 2: FAILED: .* is 1$/);
    assert.match(String(played.failures?.[1]), /^anna: /);
    const broke = await play("broke", turning("b"));
    assert.equal(broke.result, "errors");
    assert.match(String(broke.errors), /^anna: \d+\.\ds .*the room broke/);
  });

  it("tells a copy that closes itself and one that hangs, and ends the others with it", async () => {
    const closed = await play("closed", turning("q"));
    assert.equal(closed.result, "closed");
    assert.match(String(closed.failures?.[0]), /^anna: The game closed itself/);
    const started = Date.now();
    const hung = await play("hung", turning("h", [{ node: "Points", exists: true }]));
    assert.equal(hung.result, "hung");
    assert.match(String(hung.failures?.[0]), /^anna: The game stopped answering during "press h/);
    assert.ok(
      hung.checks.some((line) => line.startsWith("host: ")),
      "the copy that still answers is checked",
    );
    assert.ok(Date.now() - started < 100_000);
  });

  it("ends every copy when the call is stopped", async () => {
    const stop = new AbortController();
    const steps = [{ wait: 40 }];
    const waiting = turning("h");
    const players = waiting.players.map((player) => ({ ...player, steps, checks: [{ node: "Points", exists: true }] }));
    const playing = play("stopped", { players }, { signal: stop.signal });
    for (const ends = Date.now() + 30_000; (await ownGodots()).length < 3 && Date.now() < ends; ) await sleep(LOOK_MS);
    assert.equal((await ownGodots()).length, 3, "the launcher and two copies run");
    stop.abort();
    await assert.rejects(playing);
  });
});
