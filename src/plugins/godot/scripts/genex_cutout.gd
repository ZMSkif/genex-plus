# Genex's background cut: makes a picture's flat background transparent, so a sprite an image
# model drew on white (or any one colour) sits on the game. Run headless as
# `godot --headless --path <project> -s genex_cutout.gd -- from=res://a.png to=res://a-cut.png
# tolerance=10 [trim=1] [everywhere=1]`.
# The background is the colour most of the picture's edge has. From the edge inward, every pixel
# close to it becomes clear (with `everywhere`, every such pixel, holes inside the subject too); the
# pixels at the subject's rim fade by how close they are and lose the background's tint. It writes
# only `to`, a PNG. The last line says what it did, or why it didn't.
extends SceneTree

const DONE := "GENEX_CUTOUT_DONE %d %d %d"
const FAILED := "GENEX_CUTOUT_FAILED %s"
## The farthest two RGB colours lie apart: a tolerance is a share of it.
const MAX_DISTANCE := 441.673
## How far past the tolerance a rim pixel still fades rather than staying whole.
const SOFT_SPAN := 2.5
## The least share of the edge the background colour must hold, else the picture has none flat.
const MIN_EDGE_SHARE := 0.3
## Edge pixels this clear already mean a picture that needs no cut.
const CLEAR_ALPHA := 16


func _initialize() -> void:
	var args := _arguments()
	var from := String(args.get("from", ""))
	var to := String(args.get("to", ""))
	var tolerance := clampf(float(args.get("tolerance", "10")), 1.0, 60.0)
	if not from.begins_with("res://") or not to.begins_with("res://") or not to.ends_with(".png"):
		_fail("arguments")
		return
	var image := Image.load_from_file(from)
	if image == null or image.is_empty():
		_fail("unreadable %s" % from)
		return
	image.convert(Image.FORMAT_RGBA8)
	var data := image.get_data()
	var w := image.get_width()
	var h := image.get_height()
	var background := _background(data, w, h)
	if background.is_empty():
		_fail("no flat background: the picture's edge has no one colour")
		return
	if background.get("clear", false):
		_fail("already transparent: the picture's edge is clear")
		return
	var hard := tolerance / 100.0 * MAX_DISTANCE
	var removed := _cut(data, w, h, background.color, hard, args.get("everywhere", "") == "1")
	image.set_data(w, h, false, Image.FORMAT_RGBA8, data)
	if args.get("trim", "") == "1":
		var used := image.get_used_rect()
		if used.size.x > 0 and used.size.y > 0:
			image = image.get_region(used)
	var error := image.save_png(to)
	if error != OK:
		_fail("not saved: %s" % error_string(error))
		return
	print(DONE % [image.get_width(), image.get_height(), removed])
	quit(0)


func _arguments() -> Dictionary:
	var args := {}
	for arg in OS.get_cmdline_user_args():
		var at := arg.find("=")
		if at > 0:
			args[arg.substr(0, at)] = arg.substr(at + 1)
	return args


func _fail(why: String) -> void:
	print(FAILED % why)
	quit(1)


## The background: the commonest colour of the edge (to a few levels), averaged over the edge pixels
## that have it; empty when no colour holds enough of the edge, `clear` when the edge is see-through.
func _background(data: PackedByteArray, w: int, h: int) -> Dictionary:
	var counts := {}
	var sums := {}
	var clear := 0
	var edge := _edge(w, h)
	for i in edge:
		var o := i * 4
		if data[o + 3] < CLEAR_ALPHA:
			clear += 1
			continue
		var key := (data[o] >> 3) << 10 | (data[o + 1] >> 3) << 5 | (data[o + 2] >> 3)
		counts[key] = counts.get(key, 0) + 1
		var sum: Vector3 = sums.get(key, Vector3.ZERO)
		sums[key] = sum + Vector3(data[o], data[o + 1], data[o + 2])
	if clear * 2 > edge.size():
		return {"clear": true}
	var best := -1
	for key in counts:
		if best == -1 or counts[key] > counts[best]:
			best = key
	if best == -1 or counts[best] < edge.size() * MIN_EDGE_SHARE:
		return {}
	return {"color": sums[best] / counts[best]}


## Every pixel index on the picture's border, each once.
func _edge(w: int, h: int) -> PackedInt32Array:
	var edge := PackedInt32Array()
	for x in w:
		edge.append(x)
		if h > 1:
			edge.append((h - 1) * w + x)
	for y in range(1, h - 1):
		edge.append(y * w)
		if w > 1:
			edge.append(y * w + w - 1)
	return edge


func _distance(data: PackedByteArray, o: int, color: Vector3) -> float:
	return Vector3(data[o], data[o + 1], data[o + 2]).distance_to(color)


## Clears the background (reached from the edge, or everywhere) and fades the rim; answers how many
## pixels went fully clear.
func _cut(data: PackedByteArray, w: int, h: int, color: Vector3, hard: float, everywhere: bool) -> int:
	var soft := hard * SOFT_SPAN
	var state := PackedByteArray()
	state.resize(w * h)  # 0 untouched, 1 cleared, 2 rim
	var stack := PackedInt32Array()
	if everywhere:
		for i in w * h:
			if _distance(data, i * 4, color) <= hard:
				state[i] = 1
	else:
		for i in _edge(w, h):
			if state[i] == 0 and _distance(data, i * 4, color) <= hard:
				state[i] = 1
				stack.append(i)
		while not stack.is_empty():
			var i := stack[stack.size() - 1]
			stack.remove_at(stack.size() - 1)
			for n in _neighbours(i, w, h):
				if state[n] == 0 and _distance(data, n * 4, color) <= hard:
					state[n] = 1
					stack.append(n)
	var removed := 0
	for i in w * h:
		if state[i] == 1:
			data[i * 4 + 3] = 0
			removed += 1
		elif _touches_cleared(state, i, w, h):
			_fade(data, i * 4, color, hard, soft)
	return removed


func _neighbours(i: int, w: int, h: int) -> PackedInt32Array:
	var x := i % w
	var y := i / w
	var found := PackedInt32Array()
	if x > 0:
		found.append(i - 1)
	if x < w - 1:
		found.append(i + 1)
	if y > 0:
		found.append(i - w)
	if y < h - 1:
		found.append(i + w)
	return found


func _touches_cleared(state: PackedByteArray, i: int, w: int, h: int) -> bool:
	for n in _neighbours(i, w, h):
		if state[n] == 1:
			return true
	return false


## A rim pixel: as clear as it is close to the background, its colour with the background's share
## taken out, so no pale fringe stays around the sprite.
func _fade(data: PackedByteArray, o: int, color: Vector3, hard: float, soft: float) -> void:
	var distance := _distance(data, o, color)
	if distance >= soft:
		return
	var alpha := clampf((distance - hard) / (soft - hard), 0.0, 1.0)
	if alpha <= 0.0:
		data[o + 3] = 0
		return
	for c in 3:
		var shown := float(data[o + c])
		var own := (shown - color[c] * (1.0 - alpha)) / alpha
		data[o + c] = int(clampf(round(own), 0.0, 255.0))
	data[o + 3] = int(round(data[o + 3] * alpha))
