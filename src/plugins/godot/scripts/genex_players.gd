# Genex's launcher for a scenario with players: starts each player's copy of the game as a headless
# Godot that plays its own plan (genex_scenario.gd), all in this one job, and ends every one of them.
# Run as
#   godot --headless --path <run folder> -s genex_players.gd -- project=<folder> run=<res:// folder>
#   scenario=<genex_scenario.gd> player=<genex_play.gd>
# The run folder is a project of its own, so nothing of the game runs in the launcher. It holds
# `players.json`: limit (seconds), ports ([low, high]) and copies ([{args, away, waits}]: the game's
# own start arguments, the seconds before each of its starts, and whether the next copy waits for
# this one's `ready` step); and a folder for each copy, by its number, with its plans.
# The copies start in their order, each once the one before it plays (or says it is ready). One that
# has played its steps stays in the game until every copy has (the file `steps`), then each checks,
# and they close together (the file `checks`). `ended.json` says the port, and which copies were
# stopped at the limit and which never started.
extends SceneTree

const LOOK_SECONDS := 0.05
const FPS := "60"
const PORT_WORD := "{port}"
const LOOPBACK := "127.0.0.1"
## A run holds the port this far above its own for as long as it lasts, so another run takes another
## one even before this run's game listens.
const CLAIM := 100
## What the copies that still answer get after the limit, to check and close.
const GRACE_MS := 10_000
const GATES: Array[String] = ["steps", "checks"]


class Copy:
	var folder := ""
	var args: Array[String] = []
	var away: Array = []
	var waits := false
	var part := 0
	var pid := 0
	var starts_at := 0
	var begun := false
	var ready := false
	var done := false
	var ended := false
	var never := false
	var stopped := false
	## The gates it waits at, or has passed.
	var gates := {}


var args := {}
var copies: Array[Copy] = []
var claim := TCPServer.new()
var since := 0


func _initialize() -> void:
	for arg in OS.get_cmdline_user_args():
		args[arg.get_slice("=", 0)] = arg.substr(arg.find("=") + 1)
	var plan: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://players.json"))
	if not plan is Dictionary:
		quit(1)
		return
	var port := _free_port(int(plan.ports[0]), int(plan.ports[1]))
	if port > 0:
		since = int(Time.get_unix_time_from_system() * 1000)
		for at in plan.copies.size():
			copies.append(_copy(plan.copies[at], at, port))
		await _play(Time.get_ticks_msec() + int(plan.limit * 1000))
	_tell(port)
	quit(0)


func _copy(asked: Dictionary, at: int, port: int) -> Copy:
	var copy := Copy.new()
	copy.folder = str(at)
	copy.away = asked.away
	copy.waits = asked.waits
	for arg: String in asked.args:
		copy.args.append(arg.replace(PORT_WORD, str(port)))
	return copy


# A port both a TCP and a UDP server can open now and no other run has claimed, or 0.
func _free_port(low: int, high: int) -> int:
	var ports := range(low, high + 1)
	ports.shuffle()
	for port: int in ports:
		if claim.listen(port + CLAIM, LOOPBACK) != OK:
			continue
		var tcp := TCPServer.new()
		var udp := PacketPeerUDP.new()
		var free := tcp.listen(port, LOOPBACK) == OK and udp.bind(port, LOOPBACK) == OK
		tcp.stop()
		udp.close()
		if free:
			return port
		claim.stop()
	return 0


func _play(limit: int) -> void:
	while copies.any(func(copy: Copy) -> bool: return not copy.ended):
		for at in copies.size():
			_look(copies[at], copies[at - 1] if at > 0 else null)
		_open_gates()
		var now := Time.get_ticks_msec()
		if now > limit:
			_stop_late(now > limit + GRACE_MS)
		await create_timer(LOOK_SECONDS).timeout


# One look at a copy: started when its time has come, and its end seen.
func _look(copy: Copy, before: Copy) -> void:
	if copy.ended:
		return
	if copy.pid == 0:
		if copy.part == 0 and before != null and not before.ready:
			# The copy before it will never get there: this one has nothing to join.
			copy.never = before.ended or before.gates.has("steps")
			copy.ended = copy.never
		elif Time.get_ticks_msec() >= copy.starts_at:
			_start(copy)
		return
	var running := OS.is_process_running(copy.pid)
	_read(copy)
	if running:
		return
	copy.pid = 0
	# A start that went well and has another after it: the player left, and comes back.
	if copy.done and not copy.gates.has("steps") and copy.part + 1 < copy.away.size():
		copy.part += 1
		copy.starts_at = Time.get_ticks_msec() + int(copy.away[copy.part] * 1000)
	else:
		copy.ended = true


func _start(copy: Copy) -> void:
	copy.done = false
	var log := ProjectSettings.globalize_path("res://%s/log-%d.txt" % [copy.folder, copy.part])
	var line: Array[String] = ["--headless", "--path", args.project, "--max-fps", FPS, "--log-file", log]
	line.append_array(["-s", args.scenario, "--"])
	line.append_array(copy.args)
	line.append_array(["run=%s/%s" % [args.run, copy.folder], "part=%d" % copy.part])
	line.append_array(["player=%s" % args.player, "since=%d" % since])
	copy.pid = OS.create_process(OS.get_executable_path(), line)
	copy.ended = copy.pid <= 0


func _read(copy: Copy) -> void:
	for line in _said(copy).split("\n", false):
		# A line still being written is read whole at the next look.
		var json := JSON.new()
		if json.parse(line) != OK or not json.data is Dictionary:
			continue
		match String(json.data.get("type", "")):
			"start":
				copy.begun = true
			"ready":
				copy.ready = true
			"gate":
				copy.gates[json.data.gate] = true
			"done":
				copy.done = true
	copy.ready = copy.ready or (copy.begun and not copy.waits)


func _said(copy: Copy) -> String:
	var file := FileAccess.open("res://%s/said-%d.jsonl" % [copy.folder, copy.part], FileAccess.READ)
	return file.get_as_text() if file != null else ""


# A gate opens once every copy still playing waits at it.
func _open_gates() -> void:
	for gate in GATES:
		var all := copies.all(func(copy: Copy) -> bool: return copy.ended or copy.gates.has(gate))
		if all and not FileAccess.file_exists("res://" + gate):
			FileAccess.open("res://" + gate, FileAccess.WRITE).store_string("open")


# Past the limit: a copy still at its steps is stopped, and after the grace every copy is.
func _stop_late(all: bool) -> void:
	for copy in copies:
		if copy.ended or (copy.gates.has("steps") and not all):
			continue
		if copy.pid > 0:
			OS.kill(copy.pid)
		copy.never = copy.pid == 0 and not copy.begun
		copy.stopped = not copy.never
		copy.ended = true


func _tell(port: int) -> void:
	var numbers := func(which: Callable) -> Array: return range(copies.size()).filter(func(at: int) -> bool: return which.call(copies[at]))
	var ended := {
		"port": port,
		"stopped": numbers.call(func(copy: Copy) -> bool: return copy.stopped),
		"never": numbers.call(func(copy: Copy) -> bool: return copy.never),
	}
	FileAccess.open("res://ended.json", FileAccess.WRITE).store_string(JSON.stringify(ended))
