/**
 * A Godot game played on Windows the way Genex's computer tool plays it there: its `bin/play`
 * launcher started inside the real process sandbox (srt-win, Git Bash), with a window and the GPU,
 * driven through the Play Protocol. Off a Mac `startEngine` starts no engine of its own, so this
 * launcher is the path. Machine-dependent, so skipped unless a provisioned sandbox and a Godot are
 * named: `GENEX_WINDOWS_SANDBOX=ready STUDIO_GODOT_BIN=C:/Tools/Godot/godot.exe node --test
 * tests/conformance/godot-play-windows-live.test.ts`.
 */
import assert from "node:assert/strict";
import { cp, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, describe, it } from "node:test";
import { launchGameBridge } from "../../src/main/core/game-bridge-target.ts";
import { launcherText } from "../../src/plugins/godot/genex-addon.ts";
import { CaptureSurface } from "../../src/shared/preview-contract.ts";
import { ProcessSandbox } from "../../src/substrate/spawn.ts";
import { ADDON } from "../helpers/godot-fake-engine.ts";
import { tmpDir } from "../helpers/tmp.ts";

const GODOT = process.env.STUDIO_GODOT_BIN ?? "";
const SKIP = process.platform !== "win32" || process.env.GENEX_WINDOWS_SANDBOX !== "ready" || !GODOT;
/** A first import compiles shaders: generous for a cold machine. */
const LIVE_TIMEOUT_MS = 3 * 60 * 1000;
const STOP_GRACE_MS = 3_000;
const JPEG_START = [0xff, 0xd8];

/** A game folder holding a one-label project, the Genex addon and the launcher naming `GODOT`. */
async function gameWithLauncher(): Promise<{ root: string; game: string }> {
  const root = await realpath(await tmpDir("studio-godot-win-play-"));
  const game = path.join(root, "game");
  await mkdir(path.join(game, "addons"), { recursive: true });
  await mkdir(path.join(game, "bin"));
  await cp(ADDON, path.join(game, "addons", "genex"), { recursive: true });
  await writeFile(
    path.join(game, "project.godot"),
    'config_version=5\n\n[application]\nconfig/name="win-play"\nrun/main_scene="res://main.tscn"\n\n[autoload]\nGenexPlay="*res://addons/genex/play_protocol.gd"\n',
  );
  await writeFile(
    path.join(game, "main.tscn"),
    '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n\n[node name="Label" type="Label" parent="."]\ntext = "probe"\n',
  );
  await writeFile(path.join(game, "bin", "play"), launcherText(".", GODOT), { mode: 0o755 });
  return { root, game };
}

describe("a Godot game played in the Windows sandbox", { skip: SKIP, timeout: LIVE_TIMEOUT_MS }, () => {
  after(async () => {
    const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
    await SandboxManager.reset();
  });

  it("starts through its launcher, says hello and answers a real screenshot", async () => {
    const { root, game } = await gameWithLauncher();
    const sandbox = await ProcessSandbox.create({
      writableRoots: [root],
      scratchDir: path.join(root, "scratch"),
      secretPaths: [],
    });
    const command = `'${path.join(game, "bin", "play").replaceAll("\\", "/")}'`;
    const launched = await launchGameBridge({ sandbox, command, cwd: game, stopGraceMs: STOP_GRACE_MS });
    try {
      assert.equal(launched.target.hello?.protocol, 3);
      assert.match(launched.target.hello?.build?.id ?? "", /^godot-4\./);
      const shot = await launched.target.screenshot({ quality: 70, surface: CaptureSurface.Auto });
      assert.deepEqual([...shot.jpeg.subarray(0, 2)], JPEG_START, "a JPEG came back");
      assert.ok(shot.jpeg.length > 1_000, "the frame has content");
    } finally {
      await launched.stop();
      await sandbox.dispose();
    }
  });
});
