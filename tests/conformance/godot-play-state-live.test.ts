/**
 * The Godot addon's Play Protocol `state` against a real Godot: its `volatile` part carries the
 * engine's frame metrics (draw calls, objects, nodes, frame times, memory), and the checksum
 * leaves them out. Machine-dependent, so skipped unless a Godot is named:
 * `STUDIO_GODOT_BIN=C:/Tools/Godot/godot.exe node --test tests/conformance/godot-play-state-live.test.ts`.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { ADDON } from "../helpers/godot-fake-engine.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
/** A first import compiles shaders: generous for a cold machine. */
const LIVE_TIMEOUT_MS = 3 * 60 * 1000;
const FRAME_METRICS = ["drawCalls", "objects", "nodes", "processMs", "physicsMs", "memoryMb"] as const;

async function gameWithAddon(): Promise<string> {
  const project = await tmpDir("studio-godot-state-");
  await mkdir(path.join(project, "addons"), { recursive: true });
  await cp(ADDON, path.join(project, "addons", "genex"), { recursive: true });
  await writeFile(
    path.join(project, "project.godot"),
    'config_version=5\n\n[application]\nconfig/name="state"\nrun/main_scene="res://main.tscn"\n\n[autoload]\nGenexPlay="*res://addons/genex/play_protocol.gd"\n',
  );
  await writeFile(path.join(project, "main.tscn"), '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n');
  return project;
}

describe("the Play Protocol's state on a real Godot", { skip: !GODOT, timeout: LIVE_TIMEOUT_MS }, () => {
  it("reports frame metrics under volatile, and the checksum does not move with them", async () => {
    const project = await gameWithAddon();
    const game = spawn(GODOT, ["--headless", "--path", project, "--", "--play-protocol"], { stdio: "pipe" });
    const lines = createInterface({ input: game.stdout })[Symbol.asyncIterator]();
    const next = async (): Promise<Record<string, unknown>> => {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error("Godot closed its output");
        if (value.trim().startsWith("{")) return JSON.parse(value);
      }
    };
    try {
      assert.equal((await next()).event, "ready");
      const ask = async (id: number, op: string) => {
        game.stdin.write(`${JSON.stringify({ id, op })}\n`);
        const reply = await next();
        assert.equal(reply.ok, true, JSON.stringify(reply));
        return reply.result as { checksum: string; volatile: Record<string, unknown> };
      };
      // Paused, the simulation stands still: only what volatile carries may differ between two reads.
      await ask(1, "pause");
      const first = await ask(4, "state");
      for (const metric of FRAME_METRICS) {
        const value = first.volatile[metric];
        assert.equal(typeof value, "number", `${metric} is a number`);
        assert.ok((value as number) >= 0, `${metric} is not negative`);
      }
      assert.ok((first.volatile.nodes as number) > 0, "the scene has nodes");
      const second = await ask(2, "state");
      assert.equal(second.checksum, first.checksum, "metrics stay out of the checksum");
      await ask(3, "quit");
    } finally {
      game.kill();
    }
  });
});
