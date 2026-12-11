# Genex's tile painter: reads a TileMapLayer's or GridMap's tiles in a scene and, when asked, paints
# or erases cells and saves the scene, so an agent never writes Godot's packed tile data by hand.
# Run headless as `godot --headless --path <project> -s genex_tiles.gd -- scene=res://level.tscn
# node=<path in the scene, or .> [kind=2d|3d] [ops=res://.godot/genex-tiles/ops.json]`.
# ops (as Genex writes it): {"clear": bool, "set": [{"cells": [[x, y], ...] | "rect": [x1, y1, x2, y2],
# "source": id, "atlas": [x, y], "alt": n}], "erase": [{"cells": ... | "rect": ...}]} for a
# TileMapLayer; for a GridMap the cells are [x, y, z], "box" [x1, y1, z1, x2, y2, z2] instead of
# rect, and "item"/"orientation" instead of source, atlas and alt. Every tile is checked against the
# tile set or mesh library before anything changes; one unknown tile changes nothing.
# It prints `GENEX_TILES <json>`: what the node holds (its tiles or items and its used cells) after
# the change, or `GENEX_TILES_FAILED <why>`.
extends SceneTree

const DONE := "GENEX_TILES %s"
const FAILED := "GENEX_TILES_FAILED %s"
const FLAT := "2d"
const GRID := "3d"
## The most tiles or items a description lists from one source.
const MAX_LISTED := 64


func _initialize() -> void:
	var args := _arguments()
	var scene_path := String(args.get("scene", ""))
	var packed: PackedScene = null
	if scene_path.begins_with("res://") and ResourceLoader.exists(scene_path):
		packed = load(scene_path) as PackedScene
	if packed == null:
		_fail("no scene %s" % scene_path)
		return
	var root := packed.instantiate(PackedScene.GEN_EDIT_STATE_MAIN)
	var wanted := String(args.get("node", "."))
	var node := root if wanted in ["", "."] else root.get_node_or_null(NodePath(wanted))
	var refused := _refused_node(node, wanted, scene_path, String(args.get("kind", "")))
	if refused != "":
		_fail(refused)
		root.free()
		return
	var ops: Variant = _read_ops(String(args.get("ops", "")))
	if ops == null:
		_fail("unreadable ops")
		root.free()
		return
	var why := _apply(node, ops) if not ops.is_empty() else ""
	if why != "":
		_fail(why)
		root.free()
		return
	if not ops.is_empty():
		var uid := _scene_uid(scene_path)
		var saving := PackedScene.new()
		var packed_error := saving.pack(root)
		var error := ResourceSaver.save(saving, scene_path) if packed_error == OK else packed_error
		if error == OK and uid != ResourceUID.INVALID_ID:
			# A new PackedScene has no uid of its own; the scene keeps the one other files name it by.
			error = ResourceSaver.set_uid(scene_path, uid)
		if error != OK:
			_fail("not saved: %s" % error_string(error))
			root.free()
			return
	print(DONE % JSON.stringify(_describe(node)))
	root.free()
	quit(0)


## Why `node` can't take the call's tiles ("" when it can).
func _refused_node(node: Node, wanted: String, scene_path: String, kind: String) -> String:
	if node is TileMap:
		return "%s is a TileMap, which Godot 4.3 replaced: select it in the editor and use Extract TileMap layers, then name a TileMapLayer" % wanted
	if node == null or not (node is TileMapLayer or node is GridMap):
		return "%s is not a TileMapLayer or GridMap in %s" % [wanted, scene_path]
	if node != node.owner and node.owner != _root_of(node) and node.get_parent() != null:
		return "%s belongs to the scene %s instanced in this one: paint it there" % [wanted, node.owner.scene_file_path]
	if kind == FLAT and node is GridMap:
		return "%s is a GridMap: its cells are [x, y, z] with item, not [x, y] with source and atlas" % wanted
	if kind == GRID and node is TileMapLayer:
		return "%s is a TileMapLayer: its cells are [x, y] with source and atlas, not [x, y, z] with item" % wanted
	return ""


## The uid in the scene file's header, as other scenes and scripts refer to it; INVALID_ID when it has none.
func _scene_uid(scene_path: String) -> int:
	var file := FileAccess.open(scene_path, FileAccess.READ)
	if file == null:
		return ResourceUID.INVALID_ID
	var header := file.get_line()
	var at := header.find('uid="')
	if at < 0:
		return ResourceUID.INVALID_ID
	var text := header.substr(at + 5, header.find('"', at + 5) - at - 5)
	return ResourceUID.text_to_id(text)


## The scene's root: the topmost node above `node`.
func _root_of(node: Node) -> Node:
	var top := node
	while top.get_parent() != null:
		top = top.get_parent()
	return top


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


func _read_ops(path: String) -> Variant:
	if path == "":
		return {}
	var text := FileAccess.get_file_as_string(path)
	var parsed = JSON.parse_string(text)
	return parsed if parsed is Dictionary else null


## Checks every op, then applies them; answers why not ("" when done).
func _apply(node: Node, ops: Dictionary) -> String:
	var sets: Array = ops.get("set", [])
	var erases: Array = ops.get("erase", [])
	for op in sets:
		var why := _known_tile(node, op)
		if why != "":
			return why
	if ops.get("clear", false):
		node.clear()
	for op in sets:
		for cell in _cells(node, op):
			_set_cell(node, cell, op)
	for op in erases:
		for cell in _cells(node, op):
			_erase_cell(node, cell)
	return ""


func _known_tile(node: Node, op: Dictionary) -> String:
	if node is TileMapLayer:
		var tiles: TileSet = node.tile_set
		var source_id := int(op.get("source", -1))
		if tiles == null or not tiles.has_source(source_id):
			return "the tile set has no source %d" % source_id
		var source := tiles.get_source(source_id)
		var atlas := _vector2i(op.get("atlas", [0, 0]))
		if source is TileSetAtlasSource and not source.has_tile(atlas):
			return "source %d has no tile at %s" % [source_id, atlas]
		return ""
	var library: MeshLibrary = node.mesh_library
	var item := int(op.get("item", -1))
	if library == null or not (item in library.get_item_list()):
		return "the mesh library has no item %d" % item
	return ""


func _cells(node: Node, op: Dictionary) -> Array:
	var cells := []
	for raw in op.get("cells", []):
		cells.append(_vector2i(raw) if node is TileMapLayer else _vector3i(raw))
	if op.has("rect"):
		var r := _ints(op.rect)
		for x in range(mini(r[0], r[2]), maxi(r[0], r[2]) + 1):
			for y in range(mini(r[1], r[3]), maxi(r[1], r[3]) + 1):
				cells.append(Vector2i(x, y))
	if op.has("box"):
		var b := _ints(op.box)
		for x in range(mini(b[0], b[3]), maxi(b[0], b[3]) + 1):
			for y in range(mini(b[1], b[4]), maxi(b[1], b[4]) + 1):
				for z in range(mini(b[2], b[5]), maxi(b[2], b[5]) + 1):
					cells.append(Vector3i(x, y, z))
	return cells


## JSON's numbers as whole numbers.
func _ints(raw: Array) -> PackedInt32Array:
	var out := PackedInt32Array()
	for n in raw:
		out.append(int(n))
	return out


func _set_cell(node: Node, cell: Variant, op: Dictionary) -> void:
	if node is TileMapLayer:
		node.set_cell(cell, int(op.get("source", 0)), _vector2i(op.get("atlas", [0, 0])), int(op.get("alt", 0)))
	else:
		node.set_cell_item(cell, int(op.get("item", 0)), int(op.get("orientation", 0)))


func _erase_cell(node: Node, cell: Variant) -> void:
	if node is TileMapLayer:
		node.erase_cell(cell)
	else:
		node.set_cell_item(cell, GridMap.INVALID_CELL_ITEM)


func _vector2i(raw: Variant) -> Vector2i:
	return Vector2i(int(raw[0]), int(raw[1])) if raw is Array and raw.size() >= 2 else Vector2i.ZERO


func _vector3i(raw: Variant) -> Vector3i:
	return Vector3i(int(raw[0]), int(raw[1]), int(raw[2])) if raw is Array and raw.size() >= 3 else Vector3i.ZERO


## What the node holds: its kind, its tiles or items, and its used cells' count and bounds.
func _describe(node: Node) -> Dictionary:
	if node is TileMapLayer:
		var used: Rect2i = node.get_used_rect()
		return {
			"kind": "TileMapLayer",
			"tileSize": _pair(node.tile_set.tile_size) if node.tile_set else null,
			"sources": _sources(node.tile_set),
			"used": node.get_used_cells().size(),
			"bounds": [used.position.x, used.position.y, used.end.x - 1, used.end.y - 1] if used.has_area() else [],
		}
	var cells: Array = node.get_used_cells()
	return {
		"kind": "GridMap",
		"cellSize": [node.cell_size.x, node.cell_size.y, node.cell_size.z],
		"items": _items(node.mesh_library),
		"used": cells.size(),
		"bounds": _box(cells),
	}


func _sources(tiles: TileSet) -> Array:
	var found := []
	if tiles == null:
		return found
	for i in tiles.get_source_count():
		var id := tiles.get_source_id(i)
		var source := tiles.get_source(id)
		var entry := {"source": id}
		if source is TileSetAtlasSource:
			entry["texture"] = source.texture.resource_path if source.texture else ""
			var listed := []
			for t in mini(source.get_tiles_count(), MAX_LISTED):
				listed.append(_pair(source.get_tile_id(t)))
			entry["tiles"] = listed
			entry["tileCount"] = source.get_tiles_count()
		else:
			entry["scenes"] = source.get_scene_tiles_count()
		found.append(entry)
	return found


func _items(library: MeshLibrary) -> Array:
	var found := []
	if library == null:
		return found
	for id in library.get_item_list().slice(0, MAX_LISTED):
		found.append({"item": id, "name": library.get_item_name(id)})
	return found


func _box(cells: Array) -> Array:
	if cells.is_empty():
		return []
	var low: Vector3i = cells[0]
	var high: Vector3i = cells[0]
	for cell in cells:
		low = low.min(cell)
		high = high.max(cell)
	return [low.x, low.y, low.z, high.x, high.y, high.z]


func _pair(v: Vector2i) -> Array:
	return [v.x, v.y]
