# Genex's player for a Godot scene: plays it at a fixed 60 frames a second, presses keys on a
# timeline, and saves stills at chosen frames: every camera in the `genex_shot` group, or only the
# first one (a recording's frames). Run as
#   godot [--headless] --path <project> --fixed-fps 60 -s genex_play.gd -- key=value ...
# with scene=<res:// path or empty for the main scene>, frames=<frames to play>,
# keys=<key@start:length;...> (frames), shots=<frame:all|first;...>, out=<file prefix>, most=<cameras>,
# watch=<node path>@<property>,<property>;... (printed as GENEX_WATCH <frame> <node>@<property> <value>
# each whole second and at the end).
# A game may move its hero shot with project settings genex/shot_seconds and genex/shot_keys
# (`hero=1` asks for them). It writes only the PNGs named by the prefix, and prints one
# `GENEX_SHOT <camera> <frame> <file>` line per still and `GENEX_PLAYED <frames>` at the end.
# With `ui=1` it also names, at the stills' moment, each visible control past the screen's edge
# (`GENEX_UI_OUT <node> <x> <y> <width> <height>`) and each pair of text or button controls on top
# of each other (`GENEX_UI_OVERLAP <node> <node>`).
# With `measure=<genex_measure.gd>` it plays in real time instead, without --fixed-fps, and that
# script measures the frames (warmup=, seconds=, windows=) and prints what it found.
# With `saves=<folder name>` the play starts as a player's first one does: user:// is a new folder of
# that name, gone at the end, and the game's random numbers are the same each time (`dice=`).
extends SceneTree

const SHOT_GROUP := "genex_shot"
## How old a folder of saves must be before another play takes it for one left behind.
const LEFT_SECONDS := 3600
const FPS := 60
const SHOT_LINE := "GENEX_SHOT %s %d %s"
const PLAYED_LINE := "GENEX_PLAYED %d"
const WATCH_LINE := "GENEX_WATCH %d %s@%s %s"
## The most of one watched value a line carries.
const WATCH_VALUE_CHARS := 200
const NO_SCENE := "GENEX_NO_SCENE %s"
const SHOT_SECONDS_SETTING := "genex/shot_seconds"
const SHOT_KEYS_SETTING := "genex/shot_keys"
const UI_OUT_LINE := "GENEX_UI_OUT %s %d %d %d %d"
const UI_OVERLAP_LINE := "GENEX_UI_OVERLAP %s %s"
const MAX_UI_LINES := 20
# Rounding and a hairline border are not a problem: a control must cross the edge or another by more.
const UI_SLACK := 2.0
const KEYS := {
	"left": KEY_LEFT, "right": KEY_RIGHT, "up": KEY_UP, "down": KEY_DOWN, "space": KEY_SPACE,
	"enter": KEY_ENTER, "escape": KEY_ESCAPE, "tab": KEY_TAB, "shift": KEY_SHIFT, "ctrl": KEY_CTRL,
	"alt": KEY_ALT, "backspace": KEY_BACKSPACE,
}
# A gamepad's buttons and sticks, pressed as device 0: a button as a press, a stick or trigger held
# all the way while it is down.
const PAD_BUTTONS := {
	"pad_a": JOY_BUTTON_A, "pad_b": JOY_BUTTON_B, "pad_x": JOY_BUTTON_X, "pad_y": JOY_BUTTON_Y,
	"pad_start": JOY_BUTTON_START, "pad_back": JOY_BUTTON_BACK, "pad_lb": JOY_BUTTON_LEFT_SHOULDER,
	"pad_rb": JOY_BUTTON_RIGHT_SHOULDER, "pad_up": JOY_BUTTON_DPAD_UP, "pad_down": JOY_BUTTON_DPAD_DOWN,
	"pad_left": JOY_BUTTON_DPAD_LEFT, "pad_right": JOY_BUTTON_DPAD_RIGHT,
}
const PAD_AXES := {
	"stick_left": [JOY_AXIS_LEFT_X, -1.0], "stick_right": [JOY_AXIS_LEFT_X, 1.0],
	"stick_up": [JOY_AXIS_LEFT_Y, -1.0], "stick_down": [JOY_AXIS_LEFT_Y, 1.0],
	"rstick_left": [JOY_AXIS_RIGHT_X, -1.0], "rstick_right": [JOY_AXIS_RIGHT_X, 1.0],
	"rstick_up": [JOY_AXIS_RIGHT_Y, -1.0], "rstick_down": [JOY_AXIS_RIGHT_Y, 1.0],
	"pad_lt": [JOY_AXIS_TRIGGER_LEFT, 1.0], "pad_rt": [JOY_AXIS_TRIGGER_RIGHT, 1.0],
}

var args := {}
## Node properties read as the scene plays (`watch=<node>@<prop>,<prop>;...`): each whole second and at the end.
var watches: Array[Dictionary] = []
var presses: Array[Dictionary] = []
var shots: Array[Dictionary] = []


func _init() -> void:
	_read_args()
	if args.has("saves"):
		start_clean(String(args["saves"]), int(args.get("dice", "1")))


## user:// as a folder of this play's own, and the same random numbers each time; called before any autoload loads.
static func start_clean(saves: String, dice: int) -> void:
	seed(dice)
	ProjectSettings.set_setting("application/config/use_custom_user_dir", true)
	ProjectSettings.set_setting("application/config/custom_user_dir_name", saves)
	var folder := OS.get_user_data_dir()
	# Made first: on a computer's first play the folder the sweep reads isn't there, and Godot's error
	# about that would count as the game's.
	DirAccess.make_dir_recursive_absolute(folder)
	if saves.contains("/") and folder.ends_with("/" + saves):
		_sweep(folder.get_base_dir())


# A play that crashed or was stopped left its folder: each name starts with the second it was made,
# and one older than any play lasts goes now.
static func _sweep(plays: String) -> void:
	for name in DirAccess.get_directories_at(plays):
		var made := name.get_slice("-", 0)
		if made.is_valid_int() and int(made) < int(Time.get_unix_time_from_system()) - LEFT_SECONDS:
			_remove_folder(plays.path_join(name))


## Removes the folder `start_clean` made, and only that one: the user folder must still be the one named.
static func end_clean(saves: String) -> void:
	var folder := OS.get_user_data_dir()
	if saves.contains("/") and folder.ends_with("/" + saves):
		_remove_folder(folder)


static func _remove_folder(folder: String) -> void:
	var dir := DirAccess.open(folder)
	if dir == null:
		return
	dir.include_hidden = true
	for name in dir.get_files():
		dir.remove(name)
	for name in dir.get_directories():
		if dir.is_link(name):
			dir.remove(name)
		else:
			_remove_folder(folder.path_join(name))
	DirAccess.remove_absolute(folder)


func _initialize() -> void:
	var scene_path := String(args.get("scene", ""))
	if scene_path == "":
		scene_path = String(ProjectSettings.get_setting("application/run/main_scene", ""))
	var asked := Time.get_ticks_msec()
	var packed := load(scene_path) as PackedScene
	if packed == null:
		print(NO_SCENE % scene_path)
		quit(1)
		return
	var scene := packed.instantiate()
	root.add_child(scene)
	current_scene = scene
	if args.has("measure"):
		await _measure({"scene": packed.resource_path, "engineMs": asked, "sceneMs": Time.get_ticks_msec() - asked})
	else:
		await _play(int(args.get("frames", "1")))
	if args.has("saves"):
		end_clean(String(args["saves"]))
	quit(0)


# `measure=<genex_measure.gd>`: the scene plays in real time (no --fixed-fps) while that script measures its frames.
func _measure(started: Dictionary) -> void:
	var pressed := [-1]
	var press_to := func(seconds: float) -> void:
		# Real frames come at their own pace: every step of the 60-a-second timeline passed since is pressed, none twice.
		for frame in range(pressed[0] + 1, int(seconds * FPS) + 1):
			_press_keys(frame)
			pressed[0] = frame
	var meter: RefCounted = load(String(args["measure"])).new()
	await meter.run(self, args, started, press_to)


func _read_args() -> void:
	for arg in OS.get_cmdline_user_args():
		var at := arg.find("=")
		if at > 0:
			args[arg.substr(0, at)] = arg.substr(at + 1)
	presses = _parse_keys(String(args.get("keys", "")), 0)
	shots = _parse_shots(String(args.get("shots", "")))
	watches = _parse_watches(String(args.get("watch", "")))
	if args.get("hero", "") == "1":
		_apply_hero_settings()


# A game's own hero moment: its keys come first, and every still moves to its time.
func _apply_hero_settings() -> void:
	var seconds := float(ProjectSettings.get_setting(SHOT_SECONDS_SETTING, -1.0))
	var keys := String(ProjectSettings.get_setting(SHOT_KEYS_SETTING, ""))
	if keys != "":
		presses = _parse_named_keys(keys)
	if seconds < 0.0:
		return
	var frame := maxi(1, int(seconds * FPS))
	for shot in shots:
		if shot.mode == "all":
			shot.frame = frame
	args["frames"] = str(maxi(int(args.get("frames", "1")), frame + 1))


func _play(frames: int) -> void:
	for frame in maxi(frames, 1):
		_press_keys(frame)
		await process_frame
		for shot in shots:
			if shot.frame == frame:
				await _shoot(shot.mode == "all", frame)
				if shot.mode == "all" and args.get("ui", "") == "1":
					_report_ui()
		if (frame + 1) % FPS == 0 or frame == maxi(frames, 1) - 1:
			_report_watches(frame + 1)
	print(PLAYED_LINE % frames)


func _press_keys(frame: int) -> void:
	for press in presses:
		if frame == press.start:
			_send_key(press.key, true)
		elif frame == press.start + press.length:
			_send_key(press.key, false)


static func _send_key(key: Variant, pressed: bool) -> void:
	if key is String:
		_send_pad(key, pressed)
		return
	var keycode: Key = key
	var event := InputEventKey.new()
	event.keycode = keycode
	event.physical_keycode = keycode
	event.pressed = pressed
	Input.parse_input_event(event)
	Input.flush_buffered_events()


static func _send_pad(name: String, pressed: bool) -> void:
	if PAD_BUTTONS.has(name):
		var button := InputEventJoypadButton.new()
		button.device = 0
		button.button_index = PAD_BUTTONS[name]
		button.pressed = pressed
		button.pressure = 1.0 if pressed else 0.0
		Input.parse_input_event(button)
	else:
		var motion := InputEventJoypadMotion.new()
		motion.device = 0
		motion.axis = PAD_AXES[name][0]
		motion.axis_value = PAD_AXES[name][1] if pressed else 0.0
		Input.parse_input_event(motion)
	Input.flush_buffered_events()


func _shoot(every_camera: bool, frame: int) -> void:
	var prefix := String(args.get("out", ""))
	if prefix == "":
		return
	var most := maxi(1, int(args.get("most", "4")))
	var cameras := get_nodes_in_group(SHOT_GROUP).filter(func(node): return node is Camera3D or node is Camera2D)
	if not every_camera:
		cameras = cameras.slice(0, 1)
	if cameras.is_empty():
		await _save("main", prefix, frame, 0)
		return
	for index in mini(cameras.size(), most):
		var camera = cameras[index]
		camera.make_current()
		await _save(String(camera.name), prefix, frame, index)


func _save(name: String, prefix: String, frame: int, index: int) -> void:
	await RenderingServer.frame_post_draw
	var file := "%s-%d-%d.png" % [prefix, frame, index]
	if root.get_texture().get_image().save_png(file) == OK:
		print(SHOT_LINE % [name.replace(" ", "_"), frame, file])


# Each visible control's rectangle on the screen, the screen's own, and the controls that show words
# or take a press: past the screen's edge is any of them, on top of each other only those.
func _report_ui() -> void:
	var screen := root.get_visible_rect().grow(UI_SLACK)
	var shown: Array[Dictionary] = []
	var out := 0
	for node in _controls(root):
		var control := node as Control
		var xform := control.get_global_transform_with_canvas()
		var rect := Rect2(xform.origin, control.size * xform.get_scale()).abs()
		if rect.size.x < 1.0 or rect.size.y < 1.0:
			continue
		var where := _node_name(control)
		if not screen.encloses(rect) and out < MAX_UI_LINES:
			print(UI_OUT_LINE % [where, rect.position.x, rect.position.y, rect.size.x, rect.size.y])
			out += 1
		if _shows_words(control):
			shown.append({"name": where, "rect": rect.grow(-UI_SLACK), "control": control})
	_report_overlaps(shown)


func _report_overlaps(shown: Array[Dictionary]) -> void:
	var told := 0
	for a in shown.size():
		for b in range(a + 1, shown.size()):
			if told >= MAX_UI_LINES:
				return
			var first: Dictionary = shown[a]
			var second: Dictionary = shown[b]
			var nested: bool = first.control.is_ancestor_of(second.control) or second.control.is_ancestor_of(first.control)
			if not nested and first.rect.intersects(second.rect):
				print(UI_OVERLAP_LINE % [first.name, second.name])
				told += 1


func _controls(node: Node) -> Array[Node]:
	var found: Array[Node] = []
	for child in node.get_children():
		if child is CanvasItem and not child.is_visible_in_tree():
			continue
		if child is Control:
			found.append(child)
		found.append_array(_controls(child))
	return found


func _shows_words(control: Control) -> bool:
	return control is Label or control is BaseButton or control is LineEdit or control is RichTextLabel


func _node_name(node: Node) -> String:
	return String(current_scene.get_path_to(node) if current_scene and current_scene.is_ancestor_of(node) else node.name).replace(" ", "_")


# keys=<key>@<start frame>:<length in frames>;... as Genex sends them, already checked.
func _parse_keys(text: String, _offset: int) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	for part in text.split(";", false):
		var at := part.find("@")
		var colon := part.find(":")
		if at < 0 or colon < at:
			continue
		var name := part.substr(0, at)
		if _is_key(name):
			found.append({"key": _keycode(name), "start": int(part.substr(at + 1, colon - at - 1)), "length": maxi(1, int(part.substr(colon + 1)))})
	return found


# genex/shot_keys as a game writes it: "enter 0.2, wait 1, right 2", seconds.
func _parse_named_keys(text: String) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	var at := 0.0
	for part in text.split(",", false):
		var words := part.strip_edges().split(" ", false)
		if words.is_empty():
			continue
		var name := words[0].to_lower()
		var seconds := float(words[1]) if words.size() > 1 else 0.1
		if name != "wait" and _is_key(name):
			found.append({"key": _keycode(name), "start": int(at * FPS), "length": maxi(1, int(seconds * FPS))})
		at += seconds
	return found


static func _is_key(name: String) -> bool:
	return KEYS.has(name) or PAD_BUTTONS.has(name) or PAD_AXES.has(name) or name.length() == 1


## A keyboard key's code, or a gamepad input's name as it is (`_send_pad` presses it).
static func _keycode(name: String) -> Variant:
	if PAD_BUTTONS.has(name) or PAD_AXES.has(name):
		return name
	if KEYS.has(name):
		return KEYS[name]
	return OS.find_keycode_from_string(name.to_upper())


# watch=<node path>@<property>,<property>;... as Genex sends them, already checked.
func _parse_watches(text: String) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	for part in text.split(";", false):
		var at := part.find("@")
		if at <= 0:
			continue
		for property in part.substr(at + 1).split(",", false):
			found.append({"node": part.substr(0, at), "property": property})
	return found


## Each watched property's value now, one `GENEX_WATCH <frame> <node>@<property> <value>` line each.
func _report_watches(frame: int) -> void:
	for watch in watches:
		var node := current_scene.get_node_or_null(NodePath(watch.node)) if current_scene else null
		var said := "(no such node)"
		if node != null:
			said = var_to_str(node.get_indexed(NodePath(watch.property))).replace("\n", " ").left(WATCH_VALUE_CHARS)
		print(WATCH_LINE % [frame, watch.node, watch.property, said])


func _parse_shots(text: String) -> Array[Dictionary]:
	var found: Array[Dictionary] = []
	for part in text.split(";", false):
		var colon := part.find(":")
		if colon > 0:
			found.append({"frame": int(part.substr(0, colon)), "mode": part.substr(colon + 1)})
	return found
