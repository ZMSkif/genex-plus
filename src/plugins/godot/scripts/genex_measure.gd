# Genex's meter for a Godot scene: how long real frames take and what they cost, measured while
# genex_play.gd plays the scene in real time (it loads this script when its `measure=` names it).
#   godot --position <off screen> --resolution <size> --disable-vsync --path <project>
#     -s genex_play.gd -- scene=... keys=... measure=<this file> warmup=<s> seconds=<s> windows=<n>
# The warm-up is played and thrown away; the seconds after it are split into windows, so a spread
# between them can be told. Vsync, a frame cap and low-processor mode would hide what a frame
# costs: they are off while it measures, and it says which of them the game had turned on.
# It prints `GENEX_PERF_INFO <json>` (before the windows, for a game that ends itself, and again
# after them: the last one counts), one `GENEX_PERF_WINDOW <json>` line per window, and
# `GENEX_PERF_DONE <windows>`. A list of values is told as pairs of value and count, so a fast
# scene's thousands of frames stay a short line; times are in microseconds. What Godot can't say
# is null, never 0.
extends RefCounted

const INFO_LINE := "GENEX_PERF_INFO %s"
const WINDOW_LINE := "GENEX_PERF_WINDOW %s"
const DONE_LINE := "GENEX_PERF_DONE %d"
const FAILED_LINE := "GENEX_PERF_FAILED %s"
const USEC := 1000000.0
## Times are told to 10 microseconds, so equal frames count together.
const TIME_STEP := 10
## Counts of drawn things keep their first three digits.
const COUNT_DIGITS := 3

var tree: SceneTree
var off_screen := Vector2i.ZERO
var window_size := Vector2i.ZERO
var viewports: Array[RID] = []
## What the game had turned on that hides what a frame costs, by name.
var undone := {}
var measuring := false
var frame_began := 0
var physics_began := 0
var physics_steps := 0
var draw_began := 0
var tallies := {}


func run(play_tree: SceneTree, args: Dictionary, started: Dictionary, press: Callable) -> void:
	tree = play_tree
	if DisplayServer.get_name() == "headless":
		print(FAILED_LINE % "Godot has no window to draw in here")
		return
	# Before the scene's nodes are ready: a game may move, resize or unfreeze its window as it starts.
	off_screen = DisplayServer.window_get_position()
	window_size = DisplayServer.window_get_size()
	DisplayServer.window_set_flag(DisplayServer.WINDOW_FLAG_NO_FOCUS, true)
	await tree.process_frame
	_keep_free()
	RenderingServer.frame_post_draw.connect(_after_draw)
	await RenderingServer.frame_post_draw
	started["firstFrameMs"] = Time.get_ticks_msec()
	var began := Time.get_ticks_usec()
	var warm := float(args.get("warmup", "0")) * USEC
	var count := maxi(1, int(args.get("windows", "1")))
	var length := float(args.get("seconds", "5")) * USEC / count
	await _play_until(began, began + int(warm), press)
	_watch_viewports()
	tree.physics_frame.connect(_on_physics)
	tree.process_frame.connect(_on_frame)
	RenderingServer.frame_pre_draw.connect(_before_draw)
	print(INFO_LINE % JSON.stringify(_info(started)))
	for index in count:
		tallies = {}
		measuring = true
		await _play_until(began, began + int(warm + length * (index + 1)), press)
		measuring = false
		print(WINDOW_LINE % JSON.stringify(_window()))
	print(INFO_LINE % JSON.stringify(_info(started)))
	print(DONE_LINE % count)


## Plays real frames until `until`, the keys' timeline following the clock.
func _play_until(began: int, until: int, press: Callable) -> void:
	while Time.get_ticks_usec() < until:
		press.call((Time.get_ticks_usec() - began) / USEC)
		await tree.process_frame


## The game's viewports, each timed by Godot itself: its own window and every SubViewport there is now.
func _watch_viewports() -> void:
	viewports = [tree.root.get_viewport_rid()]
	for node in tree.root.find_children("*", "Viewport", true, false):
		viewports.append((node as Viewport).get_viewport_rid())
	for viewport in viewports:
		RenderingServer.viewport_set_measure_render_time(viewport, true)


func _on_physics() -> void:
	if physics_steps == 0:
		physics_began = Time.get_ticks_usec()
	physics_steps += 1


## A frame begins: the one before it is over, and the physics steps since are this one's.
func _on_frame() -> void:
	var now := Time.get_ticks_usec()
	if measuring and frame_began > 0:
		_tally("frame", _time(now - frame_began))
		if physics_steps > 0:
			_tally("physics", _time(int(float(now - physics_began) / physics_steps)))
	physics_steps = 0
	frame_began = now


func _before_draw() -> void:
	draw_began = Time.get_ticks_usec()
	if measuring and frame_began > 0:
		_tally("process", _time(draw_began - frame_began))


func _after_draw() -> void:
	_keep_free()
	if not measuring or draw_began == 0:
		return
	_tally("draw", _time(Time.get_ticks_usec() - draw_began))
	_tally("gpu", _time(int(_gpu_ms() * 1000.0)))
	_tally("drawCalls", _rounded(_drawn(RenderingServer.RENDERING_INFO_TOTAL_DRAW_CALLS_IN_FRAME)))
	_tally("primitives", _rounded(_drawn(RenderingServer.RENDERING_INFO_TOTAL_PRIMITIVES_IN_FRAME)))
	_tally("objects", _rounded(_drawn(RenderingServer.RENDERING_INFO_TOTAL_OBJECTS_IN_FRAME)))


func _drawn(what: RenderingServer.RenderingInfo) -> int:
	return RenderingServer.get_rendering_info(what)


func _gpu_ms() -> float:
	var total := 0.0
	for viewport in viewports:
		total += RenderingServer.viewport_get_measured_render_time_gpu(viewport)
	return total


## Takes off what paces a frame, and keeps the window off the screen and the mouse the person's, whatever the game sets.
func _keep_free() -> void:
	if DisplayServer.mouse_get_mode() != DisplayServer.MOUSE_MODE_VISIBLE:
		DisplayServer.mouse_set_mode(DisplayServer.MOUSE_MODE_VISIBLE)
	if DisplayServer.window_get_mode() != DisplayServer.WINDOW_MODE_WINDOWED:
		undone["windowMode"] = true
		DisplayServer.window_set_mode(DisplayServer.WINDOW_MODE_WINDOWED)
	if DisplayServer.window_get_position() != off_screen:
		DisplayServer.window_set_position(off_screen)
	if DisplayServer.window_get_size() != window_size:
		undone["windowSize"] = true
		DisplayServer.window_set_size(window_size)
	if Engine.max_fps != 0:
		undone["fpsCap"] = true
		Engine.max_fps = 0
	if OS.low_processor_usage_mode:
		undone["lowProcessorMode"] = true
		OS.low_processor_usage_mode = false
	if DisplayServer.window_get_vsync_mode() != DisplayServer.VSYNC_DISABLED:
		undone["vsync"] = true
		DisplayServer.window_set_vsync_mode(DisplayServer.VSYNC_DISABLED)


func _time(usec: int) -> int:
	return int(roundf(float(usec) / TIME_STEP)) * TIME_STEP


func _rounded(count: int) -> int:
	var digits := str(absi(count)).length()
	if digits <= COUNT_DIGITS:
		return count
	var step := int(pow(10, digits - COUNT_DIGITS))
	return int(roundf(float(count) / step)) * step


func _tally(name: String, value: int) -> void:
	var counts: Dictionary = tallies.get_or_add(name, {})
	counts[value] = int(counts.get(value, 0)) + 1


func _window() -> Dictionary:
	var said := {}
	for name in tallies:
		var counts: Dictionary = tallies[name]
		said[name] = counts.keys().map(func(value): return [value, counts[value]])
	said["videoMemory"] = _known(Performance.RENDER_VIDEO_MEM_USED)
	said["textureMemory"] = _known(Performance.RENDER_TEXTURE_MEM_USED)
	said["staticMemory"] = _known(Performance.MEMORY_STATIC)
	said["nodes"] = int(Performance.get_monitor(Performance.OBJECT_NODE_COUNT))
	said["orphans"] = int(Performance.get_monitor(Performance.OBJECT_ORPHAN_NODE_COUNT)) if OS.is_debug_build() else null
	return said


## A monitor that is never 0 in a game that runs: 0 is Godot not counting it here.
func _known(monitor: Performance.Monitor) -> Variant:
	var value := int(Performance.get_monitor(monitor))
	return value if value > 0 else null


func _info(started: Dictionary) -> Dictionary:
	return {
		"godot": Engine.get_version_info().string,
		"debugBuild": OS.is_debug_build(),
		"gpu": RenderingServer.get_video_adapter_name(),
		"renderer": RenderingServer.get_current_rendering_method(),
		"driver": RenderingServer.get_current_rendering_driver_name(),
		"cpu": OS.get_processor_name(),
		"width": window_size.x,
		"height": window_size.y,
		"refreshRate": DisplayServer.screen_get_refresh_rate(DisplayServer.SCREEN_PRIMARY),
		"physicsRate": Engine.physics_ticks_per_second,
		"viewports": viewports.size(),
		"undone": undone.keys(),
		"started": started,
	}
