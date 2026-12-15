# Genex's scenario player: plays one start of a scenario (`playtests/<name>.json`, checked and
# written out by Genex) in a headless Godot and says what each step and check found. Run as
#   godot --headless --path <project> --fixed-fps 60 -s genex_scenario.gd -- run=<res:// folder>
#   part=<n> player=<genex_play.gd>
# The folder holds `plan-<part>.json`: scene, size, dice, saves (the name of this start's own user://
# folder), frame (where the last start stopped), last, steps ([{index, do, ...}]) and checks. The script
# writes `said-<part>.jsonl` there, a line as each thing happens, so a game that closes or hangs still
# leaves what it did. `saves/` and `kept.json` in it carry the game's save files and the remembered
# values over a `restart`: a real second start of the game, which reads its saves as a player's does.
# The player's own saves are never touched: user:// is a new folder for each start, removed after it.
# One copy of a scenario with players (genex_players.gd starts it) has `limit` in its plan and `since=`,
# the moment every copy counts from: it plays in real time, without --fixed-fps, waits for the others
# before its checks and before it closes, and closes by itself past the limit.
# Keys and gamepads are pressed by genex_play.gd, whose tables and senders it uses.
extends SceneTree

const FPS := 60
const VALUE_CHARS := 200
const MAX_ERRORS := 50
## The most files and bytes of saves carried over a restart.
const MAX_SAVES := 500
const MAX_SAVE_BYTES := 64 * 1024 * 1024
## How near two numbers must be to be the same.
const NEAR := 0.001
## A click's press and a drag's steps, in frames.
const CLICK_FRAMES := 4
const WARNING := 1
## The logger only Godot 4.5 and newer has, so it is compiled only where there is one.
const LOGGER_SOURCE := "extends Logger
var sink: Callable
func _log_error(_function, _file, _line, code, rationale, _notify, type, _backtraces) -> void:
	sink.call(String(rationale if rationale != '' else code), int(type))
func _log_message(_message, _error) -> void:
	pass
"


## Gives the window its size once the tree has taken the window in and before any other node enters it.
class Sizer:
	extends Node
	var wanted := Vector2i.ZERO

	func _enter_tree() -> void:
		get_tree().root.size = wanted


var plan := {}
var folder := ""
var part := 0
var player: GDScript
var said: FileAccess
var frame := 0
var kept := {}
## What a `changes` check compares with: each property's first value.
var firsts := {}
var errors: Array[Dictionary] = []
var told_errors := 0
var lock := Mutex.new()
var logger: Object
var pointer := Vector2.ZERO
## Whether this is one copy of several, and what its clock adds to Godot's to count from their moment.
var together := false
var shift := 0


func _init() -> void:
	var args := _arguments()
	folder = String(args.get("run", ""))
	part = int(args.get("part", "0"))
	var read: Variant = JSON.parse_string(FileAccess.get_file_as_string("%s/plan-%d.json" % [folder, part]))
	if not read is Dictionary:
		return
	plan = read
	together = plan.has("limit")
	shift = int(Time.get_unix_time_from_system() * 1000) - int(args.get("since", "0")) - Time.get_ticks_msec()
	frame = _clock() if together else int(plan.frame)
	said = FileAccess.open("%s/said-%d.jsonl" % [folder, part], FileAccess.WRITE)
	_listen()
	player = load(String(args.get("player", "")))
	player.start_clean(plan.saves, int(plan.dice))
	if part > 0:
		_copy_saves(folder + "/saves", OS.get_user_data_dir())
		_read_kept()


func _initialize() -> void:
	if plan.is_empty():
		quit(1)
		return
	var sizer := Sizer.new()
	sizer.wanted = Vector2i(int(plan.size[0]), int(plan.size[1]))
	root.add_child(sizer, false, Node.INTERNAL_MODE_FRONT)
	var scene_path := String(plan.scene)
	if scene_path == "":
		scene_path = String(ProjectSettings.get_setting("application/run/main_scene", ""))
	var packed := load(scene_path) as PackedScene if scene_path != "" else null
	if packed == null:
		_say({"type": "no-scene", "scene": scene_path})
		quit(1)
		return
	var scene := packed.instantiate()
	root.add_child(scene)
	current_scene = scene
	_say({"type": "start", "scene": packed.resource_path, "timesErrors": logger != null})
	await _run()
	_finish()


func _arguments() -> Dictionary:
	var args := {}
	for arg in OS.get_cmdline_user_args():
		var at := arg.find("=")
		if at > 0:
			args[arg.substr(0, at)] = arg.substr(at + 1)
	return args


# Every step of this start in order, then the checks when it is the last one. A step the game didn't
# let happen stops the scenario; a check that fails is said, and the play goes on.
func _run() -> void:
	await _tick()
	for step in plan.steps:
		_say({"type": "begin", "index": int(step.index)})
		var found: Dictionary = await _step(step)
		found.merge({"type": "step", "index": int(step.index)})
		_say(found)
		if not found.ok and step.do != "check":
			await _gate("steps")
			await _gate("checks")
			return
	if not plan.last:
		return
	await _gate("steps")
	await _tick()
	for index in plan.checks.size():
		var found := _holds(plan.checks[index], firsts)
		found.merge({"type": "check", "index": index})
		_say(found)
	await _gate("checks")


# One copy of several stays in the game until the others are as far, so none sees it leave too early.
func _gate(gate: String) -> void:
	if not together:
		return
	_say({"type": "gate", "gate": gate})
	while not FileAccess.file_exists(folder.get_base_dir().path_join(gate)):
		await _tick()


# The end of this start: the game is told it is closing and its scene leaves, as when a player closes
# it, and what it saved is kept for the next start.
func _finish() -> void:
	if not plan.last:
		root.propagate_notification(Node.NOTIFICATION_WM_CLOSE_REQUEST)
		if is_instance_valid(current_scene):
			current_scene.free()
		_copy_saves(OS.get_user_data_dir(), folder + "/saves")
		_write_kept()
	_say({"type": "done"})
	player.end_clean(plan.saves)
	quit(0)


func _tick() -> void:
	await process_frame
	frame = maxi(frame, _clock()) if together else frame + 1
	if together and frame > plan.limit * FPS:
		quit(1)
	_note_firsts()
	_tell_errors()


# The moment of a copy of several, as frames of real time from the one they all count from.
func _clock() -> int:
	return (Time.get_ticks_msec() + shift) * FPS / 1000


func _wait(seconds: float) -> void:
	var ends := frame + maxi(1, roundi(seconds * FPS))
	while frame < ends:
		await _tick()


# ---- Steps: each answers {ok, why, node, property, found}

func _step(step: Dictionary) -> Dictionary:
	match String(step.do):
		"press":
			return await _press(step)
		"hold":
			_send(step.keys, true)
		"release":
			_send(step.keys, false)
		"click", "tap":
			return await _point_at(step)
		"drag":
			return await _drag(step)
		"wait":
			await _wait(step.seconds)
			return {"ok": true}
		"until":
			return await _until(step)
		"check":
			return _holds(step.check, firsts)
		"remember":
			return _remember(step)
		"ready":
			_say({"type": "ready"})
	await _tick()
	return {"ok": true}


func _press(step: Dictionary) -> Dictionary:
	_send(step.keys, true)
	await _wait(step.seconds)
	_send(step.keys, false)
	await _tick()
	return {"ok": true}


func _send(keys: Array, pressed: bool) -> void:
	for key in keys:
		player._send_key(player._keycode(key), pressed)


func _point_at(step: Dictionary) -> Dictionary:
	var place := _place(step.at)
	if not place.ok:
		return place
	var touch: bool = step.do == "tap"
	_move(place.point, touch, false)
	await _tick()
	_button(place.point, touch, true)
	for _n in CLICK_FRAMES:
		await _tick()
	_button(place.point, touch, false)
	await _tick()
	return {"ok": true}


func _drag(step: Dictionary) -> Dictionary:
	var from := _place(step.from)
	var to := _place(step.to)
	for place in [from, to]:
		if not place.ok:
			return place
	_move(from.point, step.touch, false)
	_button(from.point, step.touch, true)
	var frames := maxi(2, roundi(step.seconds * FPS))
	for n in frames:
		await _tick()
		_move(from.point.lerp(to.point, float(n + 1) / frames), step.touch, true)
	await _tick()
	_button(to.point, step.touch, false)
	await _tick()
	return {"ok": true}


func _until(step: Dictionary) -> Dictionary:
	var from := {}
	_note_first(step.check, from)
	var found := _holds(step.check, from)
	var ends := frame + roundi(step.within * FPS)
	while not found.ok and frame < ends:
		await _tick()
		_note_first(step.check, from)
		found = _holds(step.check, from)
	if not found.ok:
		found.late = true
	return found


func _remember(step: Dictionary) -> Dictionary:
	var read := _read(step.node, step.property)
	if read.ok:
		kept[step.as] = read.value
	read.erase("value")
	return read


# ---- The pointer

# Where a step points, in the window's own pixels: a share of the window, or the middle of a node,
# which must be on the screen and take a press.
func _place(target: Variant) -> Dictionary:
	if target is Array:
		return {"ok": true, "point": Vector2(target[0] * root.size.x, target[1] * root.size.y)}
	var path := String(target)
	var node := _node(path)
	if node == null:
		return {"ok": false, "why": "no-node", "node": path}
	if (node is CanvasItem or node is Node3D) and not node.is_visible_in_tree():
		return {"ok": false, "why": "hidden", "node": path}
	if node is BaseButton and node.disabled:
		return {"ok": false, "why": "disabled", "node": path}
	var at: Variant = _middle(node)
	if at == null:
		return {"ok": false, "why": "no-place", "node": path}
	var point: Vector2 = root.get_final_transform() * at
	if not Rect2(Vector2.ZERO, root.size).has_point(point):
		return {"ok": false, "why": "off-screen", "node": path, "found": "%d, %d" % [point.x, point.y]}
	return {"ok": true, "point": point}


func _middle(node: Node) -> Variant:
	if node is Control:
		return node.get_global_transform_with_canvas() * (node.size * 0.5)
	if node is CanvasItem:
		return node.get_global_transform_with_canvas().origin
	var camera := root.get_camera_3d()
	if node is Node3D and camera != null and not camera.is_position_behind(node.global_position):
		return camera.unproject_position(node.global_position)
	return null


func _move(point: Vector2, touch: bool, down: bool) -> void:
	var moved := point - pointer
	pointer = point
	if touch:
		if not down:
			return
		var drag := InputEventScreenDrag.new()
		drag.position = point
		drag.relative = moved
		_input(drag)
		return
	var motion := InputEventMouseMotion.new()
	motion.position = point
	motion.global_position = point
	motion.relative = moved
	motion.button_mask = MOUSE_BUTTON_MASK_LEFT if down else 0
	_input(motion)


func _button(point: Vector2, touch: bool, pressed: bool) -> void:
	if touch:
		var finger := InputEventScreenTouch.new()
		finger.position = point
		finger.pressed = pressed
		_input(finger)
		return
	var button := InputEventMouseButton.new()
	button.button_index = MOUSE_BUTTON_LEFT
	button.position = point
	button.global_position = point
	button.pressed = pressed
	button.button_mask = MOUSE_BUTTON_MASK_LEFT if pressed else 0
	_input(button)


func _input(event: InputEvent) -> void:
	Input.parse_input_event(event)
	Input.flush_buffered_events()


# ---- Nodes, values and checks

# A node now: by its path in the scene that plays, or from the root (/root/<autoload>).
func _node(path: String) -> Node:
	if path.begins_with("/root/"):
		return root.get_node_or_null(path)
	if not is_instance_valid(current_scene):
		return null
	return current_scene if path == "." else current_scene.get_node_or_null(path)


func _read(path: String, property: String) -> Dictionary:
	var node := _node(path)
	if node == null:
		return {"ok": false, "why": "no-node", "node": path, "property": property}
	if not (property.get_slice(":", 0) in node):
		return {"ok": false, "why": "no-property", "node": path, "property": property}
	var value: Variant = node.get_indexed(NodePath(property))
	return {"ok": true, "node": path, "property": property, "value": value, "found": _text(value)}


func _text(value: Variant) -> String:
	return var_to_str(value).replace("\n", " ").left(VALUE_CHARS)


func _holds(check: Dictionary, from: Dictionary) -> Dictionary:
	if check.kind == "scene":
		var now := current_scene.scene_file_path if is_instance_valid(current_scene) else ""
		return _verdict(now == check.value, {"found": now})
	if check.kind == "exists":
		var there := _node(check.node) != null
		return _verdict(there == check.value, {"node": check.node, "found": "there" if there else "not there"})
	var read := _read(check.node, check.property)
	if not read.ok:
		return read
	var value: Variant = read.value
	read.erase("value")
	if check.op == "changes":
		var first: String = from.get(_key(check), read.found)
		read.first = first
		return _verdict((first != read.found) == check.value, read)
	var wanted: Variant = check.value
	if wanted is Dictionary:
		if not kept.has(wanted.remembered):
			return _verdict(false, read, "not-remembered")
		wanted = kept[wanted.remembered]
		if check.value.has("plus"):
			if not _is_number(wanted):
				return _verdict(false, read, "not-number")
			wanted += check.value.plus
		read.wanted = _text(wanted)
	if check.op == "equals":
		return _verdict(_same(value, wanted), read)
	if not _is_number(value) or not _is_number(wanted):
		return _verdict(false, read, "not-number")
	return _verdict(value > wanted if check.op == "above" else value < wanted, read)


func _verdict(ok: bool, about: Dictionary, why := "value") -> Dictionary:
	about.ok = ok
	if not ok:
		about.why = why
	return about


func _is_number(value: Variant) -> bool:
	return value is int or value is float


# Whether a game's value is the one a JSON file can write: numbers nearly, texts by their letters,
# vectors and colours as lists.
func _same(value: Variant, wanted: Variant) -> bool:
	if _is_number(value) and _is_number(wanted):
		return absf(value - wanted) <= NEAR * maxf(1.0, absf(wanted))
	if typeof(value) in [TYPE_STRING, TYPE_STRING_NAME, TYPE_NODE_PATH]:
		return (wanted is String or wanted is StringName) and String(value) == String(wanted)
	if wanted is Array and not value is Array:
		var parts := _parts(value)
		return parts.size() == wanted.size() and _same_list(parts, wanted)
	if value is Array and wanted is Array:
		return value.size() == wanted.size() and _same_list(value, wanted)
	return typeof(value) == typeof(wanted) and value == wanted


func _same_list(values: Array, wanted: Array) -> bool:
	for index in values.size():
		if not _same(values[index], wanted[index]):
			return false
	return true


func _parts(value: Variant) -> Array:
	if value is Vector2 or value is Vector2i:
		return [value.x, value.y]
	if value is Vector3 or value is Vector3i:
		return [value.x, value.y, value.z]
	if value is Color:
		return [value.r, value.g, value.b, value.a]
	return Array(value) if typeof(value) >= TYPE_PACKED_BYTE_ARRAY else []


func _key(check: Dictionary) -> String:
	return "%s:%s" % [check.node, check.property]


# The first value each `changes` check will compare with: the scenario's own, or the one its node first had.
func _note_firsts() -> void:
	for step in plan.steps:
		if step.do == "check":
			_note_first(step.check, firsts)
	for check in plan.checks:
		_note_first(check, firsts)


func _note_first(check: Dictionary, into: Dictionary) -> void:
	if check.kind != "property" or check.op != "changes" or into.has(_key(check)):
		return
	var read := _read(check.node, check.property)
	if read.ok:
		into[_key(check)] = read.found


# ---- What is said, and errors as they happen

func _say(what: Dictionary) -> void:
	_tell_errors()
	what.frame = frame
	said.store_line(JSON.stringify(what))
	said.flush()


func _listen() -> void:
	if not ClassDB.class_exists("Logger"):
		return
	var source := GDScript.new()
	source.source_code = LOGGER_SOURCE
	if source.reload() != OK:
		return
	logger = source.new()
	logger.sink = _heard
	OS.call("add_logger", logger)


# Godot may say an error from any thread: it is only noted here, and told at the next frame.
func _heard(message: String, type: int) -> void:
	if type == WARNING:
		return
	lock.lock()
	if errors.size() < MAX_ERRORS:
		errors.append({"type": "error", "message": message.left(VALUE_CHARS * 2), "frame": frame})
	lock.unlock()


func _tell_errors() -> void:
	lock.lock()
	var fresh := errors.slice(told_errors)
	told_errors = errors.size()
	lock.unlock()
	for error in fresh:
		said.store_line(JSON.stringify(error))
	if not fresh.is_empty():
		said.flush()


# ---- Over a restart

func _write_kept() -> void:
	var file := FileAccess.open(folder + "/kept.json", FileAccess.WRITE)
	var values := {}
	for name in kept:
		values[name] = var_to_str(kept[name])
	file.store_string(JSON.stringify({"kept": values, "firsts": firsts}))


func _read_kept() -> void:
	var carried: Variant = JSON.parse_string(FileAccess.get_file_as_string(folder + "/kept.json"))
	if not carried is Dictionary:
		return
	firsts = carried.firsts
	for name in carried.kept:
		kept[name] = str_to_var(carried.kept[name])


func _copy_saves(from: String, to: String) -> void:
	var left := {"files": MAX_SAVES, "bytes": MAX_SAVE_BYTES}
	DirAccess.make_dir_recursive_absolute(to)
	_copy_folder(from, to, left)
	if left.files < 0 or left.bytes < 0:
		_say({"type": "saves-cut"})


func _copy_folder(from: String, to: String, left: Dictionary) -> void:
	var dir := DirAccess.open(from)
	if dir == null:
		return
	dir.include_hidden = true
	for name in dir.get_files():
		var source := from.path_join(name)
		left.files -= 1
		left.bytes -= _size(source)
		if left.files < 0 or left.bytes < 0:
			return
		DirAccess.copy_absolute(source, to.path_join(name))
	for name in dir.get_directories():
		if dir.is_link(name):
			continue
		DirAccess.make_dir_recursive_absolute(to.path_join(name))
		_copy_folder(from.path_join(name), to.path_join(name), left)


func _size(path: String) -> int:
	var file := FileAccess.open(path, FileAccess.READ)
	return file.get_length() if file != null else 0
