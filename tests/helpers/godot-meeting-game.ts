/**
 * A small made-up Godot game for several players: one copy hosts (`--host`), the others join
 * (`--join`) on the port they are started with (`--port=`), space asks the host for a point that
 * every copy then shows, and each copy counts its own visits in its saves. The host listens on this
 * computer's own address only, so Windows asks nobody about its firewall. H hangs the copy, Q closes
 * it and B prints an error.
 */
import { writeFiles } from "./godot-neutral-game.ts";

const PROJECT = `config_version=5

[application]
config/name="Meeting"
run/main_scene="res://room.tscn"

[autoload]
Net="*res://net.gd"

[rendering]
renderer/rendering_method="gl_compatibility"
`;

const NET = `extends Node
const VISITS := "user://visits.cfg"
var players := 1
var points := 0
var visits := 0

func _ready() -> void:
	_count_visit()
	var port := 0
	for arg in OS.get_cmdline_user_args():
		if arg.begins_with("--port="):
			port = int(arg.get_slice("=", 1))
	var peer := ENetMultiplayerPeer.new()
	if "--host" in OS.get_cmdline_user_args():
		peer.set_bind_ip("127.0.0.1")
		peer.create_server(port, 4)
	elif "--join" in OS.get_cmdline_user_args():
		peer.create_client("127.0.0.1", port)
	else:
		return
	multiplayer.multiplayer_peer = peer
	multiplayer.peer_connected.connect(_changed)
	multiplayer.peer_disconnected.connect(_changed)

func _changed(_id: int) -> void:
	if multiplayer.is_server():
		tell.rpc(multiplayer.get_peers().size() + 1, points)

func ask() -> void:
	if multiplayer.is_server():
		earn()
	else:
		earn.rpc_id(1)

@rpc("any_peer")
func earn() -> void:
	points += 1
	tell.rpc(players, points)

@rpc("authority", "call_local", "reliable")
func tell(now_players: int, now_points: int) -> void:
	players = now_players
	points = now_points

func _count_visit() -> void:
	var file := ConfigFile.new()
	file.load(VISITS)
	visits = int(file.get_value("me", "visits", 0)) + 1
	file.set_value("me", "visits", visits)
	file.save(VISITS)
`;

const ROOM = `extends Control

func _process(_delta: float) -> void:
	$Points.text = str(Net.points)

func _unhandled_key_input(event: InputEvent) -> void:
	if not event.is_pressed():
		return
	match event.keycode:
		KEY_SPACE:
			Net.ask()
		KEY_B:
			push_error("the room broke")
		KEY_Q:
			get_tree().quit()
		KEY_H:
			while true:
				pass
`;

const ROOM_SCENE = `[gd_scene load_steps=2 format=3]

[ext_resource type="Script" path="res://room.gd" id="1"]

[node name="Room" type="Control"]
script = ExtResource("1")

[node name="Points" type="Label" parent="."]
text = "0"
`;

/** The made-up game for several players in `project`. */
export const writeMeetingGame = (project: string): Promise<void> =>
  writeFiles(project, { "project.godot": PROJECT, "net.gd": NET, "room.gd": ROOM, "room.tscn": ROOM_SCENE });

const net = (property: string, equals: number) => ({ node: "/root/Net", property, equals });
const until = (property: string, equals: number) => ({ until: net(property, equals), within: 15 });

/**
 * Three players meet once the host says it is ready, one's point is seen by all, and another leaves
 * and comes back to the same points with its own saves.
 */
export const meeting = () => ({
  about: "Everyone sees the same points, and a player who left finds them again",
  players: [
    {
      name: "host",
      args: ["--host", "--port={port}"],
      steps: [
        { wait: 1 },
        { ready: true },
        until("players", 3),
        until("points", 1),
        until("players", 2),
        until("players", 3),
      ],
      checks: [{ node: "Points", property: "text", equals: "1" }],
    },
    {
      name: "anna",
      args: ["--join", "--port={port}"],
      steps: [until("players", 3), { press: "space" }],
      checks: [net("points", 1), net("players", 3), net("visits", 1)],
    },
    {
      name: "ben",
      args: ["--join", "--port={port}"],
      steps: [until("points", 1), { restart: true, away: 1 }, until("players", 3)],
      checks: [net("points", 1), net("visits", 2)],
    },
  ],
});
