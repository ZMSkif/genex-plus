/**
 * A small made-up Godot game for the live tests of the Godot plugin: a title screen
 * whose Start button opens a level, a square that walks and picks up a coin, an autoload that keeps
 * the coins and saves them, a shop, and a door to a second level. And the real Windows runner over a
 * host that starts each sandbox job as a plain process, so a live test goes the way the product does
 * (staged scripts, the project's own folder) short of the sandbox user.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginContext, PluginScalar } from "../../src/plugin-sdk/index.d.ts";
import { createGodotBackend } from "../../src/plugins/godot/backend.ts";
import { windowsCmd, windowsRunner } from "../../src/plugins/godot/godot-run.ts";
import type { PluginSandboxJob, PluginSandboxRunArgs } from "../../src/shared/plugins.ts";
import { killProcessTree } from "../../src/substrate/process-tree.ts";
import {
  ADDON,
  fakeWindows,
  GODOT_472,
  MULTIPLAYER,
  recordingEditor,
  SCRIPTS,
  TEMPLATES,
} from "./godot-fake-engine.ts";

const PROJECT = `config_version=5

[application]
config/name="Coins"
run/main_scene="res://title.tscn"

[autoload]
Purse="*res://purse.gd"

[display]
window/size/viewport_width=640
window/size/viewport_height=360
window/stretch/mode="canvas_items"
window/stretch/aspect="expand"

[rendering]
renderer/rendering_method="gl_compatibility"
`;

const PURSE = `extends Node
const FILE := "user://purse.cfg"
var coins := 0
var starts := 0

func _ready() -> void:
	var file := ConfigFile.new()
	if file.load(FILE) == OK:
		coins = file.get_value("purse", "coins", 0)
		starts = file.get_value("purse", "starts", 0)
	starts += 1

func earn(amount: int) -> void:
	coins += amount

func save() -> void:
	var file := ConfigFile.new()
	file.set_value("purse", "coins", coins)
	file.set_value("purse", "starts", starts)
	file.save(FILE)
`;

const TITLE = `extends Control

func _ready() -> void:
	$Start.pressed.connect(func() -> void: get_tree().change_scene_to_file("res://level.tscn"))
	$Quit.pressed.connect(func() -> void: get_tree().quit())
	$Hang.pressed.connect(_hang)
	$Break.pressed.connect(func() -> void: push_error("the title broke"))

func _hang() -> void:
	while true:
		pass
`;

const button = (name: string, left: number, top: number, more = "") =>
  `\n[node name="${name}" type="Button" parent="."]\noffset_left = ${left}.0\noffset_top = ${top}.0\noffset_right = ${left + 100}.0\noffset_bottom = ${top + 40}.0\ntext = "${name}"\n${more}`;

const TITLE_SCENE = `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://title.gd" id="1"]

[node name="Title" type="Control"]
layout_mode = 3
anchors_preset = 15
anchor_right = 1.0
anchor_bottom = 1.0
script = ExtResource("1")
${button("Start", 40, 40)}${button("Quit", 40, 100)}${button("Hang", 40, 160)}${button("Break", 40, 220)}${button("Later", 200, 40, "disabled = true\n")}${button("Secret", 200, 100, "visible = false\n")}${button("Far", 2000, 40)}`;

const LEVEL = `extends Node2D
const SPEED := 200.0
var near_shop := false

func _ready() -> void:
	$Screen/Buy.pressed.connect(_buy)

func _physics_process(delta: float) -> void:
	$Player.position.x += Input.get_axis("ui_left", "ui_right") * SPEED * delta
	if has_node("Coin") and $Player.position.distance_to($Coin.position) < 20.0:
		$Coin.queue_free()
		Purse.earn(5)
	$Screen/Coins.text = str(Purse.coins)
	if $Player.position.x > 560.0:
		get_tree().change_scene_to_file("res://second.tscn")

func _buy() -> void:
	if Purse.coins >= 3:
		Purse.coins -= 3
		Purse.save()
`;

const LEVEL_SCENE = `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://level.gd" id="1"]

[node name="Level" type="Node2D"]
script = ExtResource("1")

[node name="Player" type="ColorRect" parent="."]
offset_left = 100.0
offset_top = 200.0
offset_right = 120.0
offset_bottom = 220.0
color = Color(0.2, 0.6, 1, 1)

[node name="Coin" type="ColorRect" parent="."]
offset_left = 300.0
offset_top = 200.0
offset_right = 310.0
offset_bottom = 210.0
color = Color(1, 0.8, 0.1, 1)

[node name="HeroCamera" type="Camera2D" parent="." groups=["genex_shot"]]
position = Vector2(320, 180)

[node name="Screen" type="CanvasLayer" parent="."]

[node name="Coins" type="Label" parent="Screen"]
offset_left = 20.0
offset_top = 10.0
offset_right = 80.0
offset_bottom = 34.0
text = "0"

[node name="Buy" type="Button" parent="Screen"]
offset_left = 500.0
offset_top = 10.0
offset_right = 600.0
offset_bottom = 50.0
text = "Buy"
`;

const SECOND_SCENE = `[gd_scene format=3]

[node name="Second" type="Node2D"]
`;

/** The game's files, by project path. */
const FILES: Record<string, string> = {
  "project.godot": PROJECT,
  "purse.gd": PURSE,
  "title.gd": TITLE,
  "title.tscn": TITLE_SCENE,
  "level.gd": LEVEL,
  "level.tscn": LEVEL_SCENE,
  "second.tscn": SECOND_SCENE,
};

/** Writes files into a project, by project path. */
export async function writeFiles(project: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(project, name)), { recursive: true });
    await writeFile(path.join(project, name), text);
  }
}

/** The made-up game in `project`. */
export const writeNeutralGame = (project: string): Promise<void> => writeFiles(project, FILES);

/** A started job: its process's end, and its record while it runs. */
type Running = { ended: Promise<void>; record: PluginSandboxJob; stop: () => Promise<void> };

/**
 * The host's sandbox services as plain processes: each job started as asked, its output kept, killed
 * at its deadline with whatever it started. `home` stands in for the sandbox user's own folders, so nothing a job writes
 * there reaches the person's.
 */
export function plainSandboxHost(home: string, also: Record<string, (args: never) => unknown> = {}) {
  const jobs = new Map<string, Running>();
  const requests: PluginSandboxRunArgs[] = [];
  const env = { ...process.env, APPDATA: path.join(home, "Roaming"), LOCALAPPDATA: path.join(home, "Local") };
  const start = async (request: PluginSandboxRunArgs) => {
    await mkdir(env.APPDATA, { recursive: true });
    await mkdir(env.LOCALAPPDATA, { recursive: true });
    requests.push(request);
    const id = String(requests.length);
    const own = { ...env, ...request.env };
    const child = spawn(request.program, request.args, { env: own, stdio: ["ignore", "pipe", "pipe"] });
    const record: PluginSandboxJob = { id, state: "running", stdout: "", stderr: "" };
    child.stdout.on("data", (text) => {
      record.stdout += String(text);
    });
    child.stderr.on("data", (text) => {
      record.stderr += String(text);
    });
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      void killProcessTree(child.pid);
    }, request.timeoutMs);
    const ended = new Promise<void>((resolve) => {
      child.once("close", (code) => {
        clearTimeout(deadline);
        record.state = timedOut ? "timed-out" : "exited";
        record.exitCode = code;
        resolve();
      });
    });
    jobs.set(id, { ended, record, stop: () => killProcessTree(child.pid) });
    return { id };
  };
  const host = (async (method: string, args: never) => {
    const { id } = (args ?? {}) as { id: string };
    if (method === "sandbox.run") return start(args);
    if (method === "sandbox.result") return jobs.get(id)?.record ?? null;
    if (method === "sandbox.stop") return jobs.get(id)?.stop();
    const own = also[method];
    if (own) return own(args);
    throw new Error(`unexpected host call ${method}`);
  }) as PluginContext["host"];
  return { host, requests };
}

/**
 * A made-up game open in a Genex that runs a real Godot: the project's folder and the plugin's
 * tools. Its jobs are plain processes unless `sandbox` answers the host's `sandbox.*` calls.
 */
export async function liveGame(
  root: string,
  godot: string,
  sandbox?: (method: string, args: unknown) => Promise<unknown>,
) {
  const game = path.join(root, "Game & Co");
  const project = path.join(game, "godot");
  const storage = path.join(root, "storage");
  for (const folder of [project, storage]) await mkdir(folder, { recursive: true });
  /** Where the job's user keeps its data: Godot's `user://` folders are below it. */
  const userData = path.join(root, "home", "Roaming");
  const plain = plainSandboxHost(path.join(root, "home"), {
    "storage.root": () => storage,
    "game.engine.read": () => null,
    "runtime.detect": () => ({ state: "ready", path: godot }),
  });
  const host = (async (method: string, args: never) =>
    sandbox && method.startsWith("sandbox.")
      ? sandbox(method, args)
      : (plain.host as (method: string, args: never) => Promise<unknown>)(method, args)) as PluginContext["host"];
  const { env } = await fakeWindows();
  const backend = createGodotBackend({
    env: { ...env, version: async () => GODOT_472 },
    editor: recordingEditor([], "win32").editor,
    run: windowsRunner(undefined, windowsCmd(process.env)),
    scripts: SCRIPTS,
    templates: TEMPLATES,
    addon: ADDON,
    multiplayer: MULTIPLAYER,
  });
  const signal = new AbortController().signal;
  const context: PluginContext = { project: "coins", directory: game, signal, callId: 1, host };
  const call = async (name: string, args: Record<string, PluginScalar> = {}, more: Partial<PluginContext> = {}) =>
    (await backend.tool?.(name, args, { ...context, ...more })) as Record<string, unknown>;
  return { game, project, userData, context, call };
}
