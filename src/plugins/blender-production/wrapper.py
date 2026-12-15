"""Runs one tool of the Blender Production toolbox inside a Genex job. Started by Blender, never by hand.

Arguments after "--": the toolbox (every shipped script, packed by the build), the result file, the
request in eight base64url chunks ("=" where there is none), then the staged input files in the
request's order. The backend checked the request against its catalogue; nothing here decides what
may run.

The request: `tool` and `script` (a path in the toolbox), `argv` (strings, `{"in": path}` for a game
file and `{"out": name}` for a file to write), `open` (the game file to start from), `sort` (put an
imported model into the collections the image-to-3d tools read), `inputs` (game paths, in order),
`collections` (names the tool was told to read) and `echo` (what the answer carries back).

Staged files get their game paths back under a scratch folder, so a .blend finds the textures beside
it. Everything the tool writes goes to one scratch folder and leaves through numbered slots beside
the result file, because a Genex job hands over only files its manifest names.
"""
import base64
import errno
import io
import json
import os
import re
import runpy
import secrets
import shutil
import sys
import tempfile
import time
import traceback

import bpy

MARK = "@@JSON@@"            # how the scripts mark their result line
CHUNKS = 8                   # base64url pieces of the request (plugin.json's values)
NO_CHUNK = "="
MAX_FILES = 31               # output slots the manifest declares beside the result
MAX_LOG_LINES = 25           # lines of a tool's own printing that the answer keeps
MAX_LINE_CHARS = 400
MAX_REPORT_BYTES = 64 * 1024  # a JSON file this small is also answered in the result
COLLECTION_OF = {"ARMATURE": "RIG_DEF", "EMPTY": "SOCKETS"}  # where `sort` puts what is no mesh
COLLIDER_PREFIXES = ("COL_", "UCX_", "UBX_", "USP_", "UCP_")
BONE_SHAPES = "glTF_not_exported"   # the collection Blender's glTF importer keeps its bone shape in
LOD = re.compile(r"_LOD[1-9]\d*$")
LOD_ZERO = re.compile(r"_LOD0$")
# A path into this job's own folders as a saved .blend spells it, from the .blend's folder.
RELATIVE = re.compile(r"//(?:\.\.[\\/])+(?:out|game)[\\/]")

started = time.time()
sys.dont_write_bytecode = True


def mkdtemp_inheriting(suffix=None, prefix=None, dir=None):
    """tempfile.mkdtemp with a folder that takes its parent's entries.

    On Windows Python makes that folder with entries for its owner alone, which the job's sandbox
    token may not do ("Access is denied"); the parent here is the job's own scratch.
    """
    as_bytes = any(isinstance(part, bytes) for part in (suffix, prefix, dir))
    parent = os.fsdecode(dir) if dir is not None else tempfile.gettempdir()
    start = os.fsdecode(prefix) if prefix is not None else tempfile.template
    end = os.fsdecode(suffix) if suffix is not None else ""
    for _ in range(tempfile.TMP_MAX):
        folder = os.path.join(parent, start + secrets.token_hex(4) + end)
        try:
            os.mkdir(folder)
        except FileExistsError:
            continue
        return os.fsencode(folder) if as_bytes else os.path.abspath(folder)
    raise FileExistsError(errno.EEXIST, "No usable temporary directory name found")


if sys.platform == "win32":
    tempfile.mkdtemp = mkdtemp_inheriting


class Printed(io.TextIOBase):
    """Keeps what a tool prints while it still reaches the job's log."""

    def __init__(self, through):
        self.through = through
        self.text = []

    def write(self, text):
        self.text.append(text)
        return self.through.write(text)

    def flush(self):
        self.through.flush()

    def lines(self):
        return "".join(self.text).splitlines()


def read_request(chunks):
    packed = "".join(chunk for chunk in chunks if chunk != NO_CHUNK)
    return json.loads(base64.urlsafe_b64decode(packed + "=" * (-len(packed) % 4)))


def unpack(toolbox, script, target):
    """The tool's script with the scripts beside it, and the helper they share; answers the script's path."""
    with open(toolbox, encoding="utf-8") as source:
        files = json.load(source)
    folder = script.rsplit("/", 1)[0]
    beside = {name: text for name, text in files.items() if name.rsplit("/", 1)[0] == folder}
    os.makedirs(target)
    for name, text in {**beside, "_bpyx.py": files["_bpyx.py"]}.items():
        with open(os.path.join(target, name.rsplit("/", 1)[-1]), "w", encoding="utf-8", newline="\n") as out:
            out.write(text)
    return os.path.join(target, script.rsplit("/", 1)[-1])


def lay_out(labels, staged, root):
    """Each staged input under its own path in the game."""
    for label, file in zip(labels, staged):
        target = os.path.join(root, *label.split("/"))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if not os.path.exists(target):
            shutil.copyfile(file, target)


def collection_for(ob):
    if ob.type == "MESH":
        return "COLLISION" if ob.name.upper().startswith(COLLIDER_PREFIXES) else "LOW"
    return COLLECTION_OF.get(ob.type)


def sort_into_collections():
    for ob in list(bpy.context.scene.objects):
        name = collection_for(ob)
        if name is None:
            continue
        collection = bpy.data.collections.get(name) or bpy.data.collections.new(name)
        if name not in bpy.context.scene.collection.children:
            bpy.context.scene.collection.children.link(collection)
        for other in list(ob.users_collection):
            other.objects.unlink(ob)
        collection.objects.link(ob)


def without_bone_shapes(import_asset):
    """The shared import, less the two-metre ball the glTF importer adds to draw bones as.

    It is a mesh like any other to a tool: it was measured, drawn in silhouettes and sorted into LOW.
    """
    def clean(path):
        before = set(bpy.data.objects)
        finished = import_asset(path)
        kept = bpy.data.collections.get(BONE_SHAPES)
        shapes = [ob for ob in kept.objects if ob not in before] if kept else []
        for rig in [ob for ob in bpy.data.objects if ob.type == "ARMATURE"]:
            for bone in rig.pose.bones:
                if bone.custom_shape and bone.custom_shape in shapes:
                    bone.custom_shape = None
        for shape in shapes:
            for holder in list(shape.users_collection):
                holder.objects.unlink(shape)
        bpy.context.view_layer.update()   # a shape removed while the view layer holds it stays listed there, as None
        for shape in shapes:
            bpy.data.objects.remove(shape)
        if kept and not kept.objects:
            bpy.data.collections.remove(kept)
        bpy.context.view_layer.update()
        return finished

    return clean


def select_nothing():
    """A tool given no objects takes the selected ones first: what was selected when the file was saved is no choice."""
    for ob in [ob for ob in bpy.context.view_layer.objects if ob]:
        ob.select_set(False)


def open_scene(file, sort, scratch):
    """Start from the file, or from nothing. Answers the .blend a tool that opens its own file should open."""
    if file and file.lower().endswith(".blend"):
        bpy.ops.wm.open_mainfile(filepath=file, load_ui=False, use_scripts=False)
        select_nothing()
        return file
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if not file:
        return None
    import _bpyx
    _bpyx.import_asset(file)
    select_nothing()
    if not sort:
        return file
    sort_into_collections()
    imported = os.path.join(scratch, "imported.blend")
    bpy.ops.wm.save_as_mainfile(filepath=imported)
    return imported


def forget_stored_scripts():
    """Rigify runs a text block the file itself names when it generates a rig: no file may bring one."""
    import addon_utils
    # Rigify reads its own preferences while it starts: without default_set there are none, and it stops half-way.
    if addon_utils.enable("rigify", default_set=True) is None:
        raise RuntimeError("Rigify, which comes with Blender, did not start")
    dropped = [a.name for a in bpy.data.armatures if getattr(a, "rigify_finalize_script", None)]
    for name in dropped:
        bpy.data.armatures[name].rigify_finalize_script = None
    return [f"{name}: the Rigify script stored in the file was left out" for name in dropped]


def rest_skins():
    """Switch every Armature modifier off; answers each mesh's, by the name its LODs start with.

    make_lods applies the source's modifiers to its copies and clears them: with the armature among
    them an LOD held the pose of the moment and no longer followed the rig.
    """
    skins = {}
    for ob in bpy.context.scene.objects:
        for modifier in ob.modifiers:
            if modifier.type == "ARMATURE" and modifier.object and modifier.show_viewport:
                modifier.show_viewport = False
                skins.setdefault(LOD_ZERO.sub("", ob.name), []).append((ob, modifier.name, modifier.object))
    return skins


def give_skins(skins):
    """Switch the Armature modifiers on again, and give each LOD its source's."""
    for found in skins.values():
        for ob, name, _ in found:
            ob.modifiers[name].show_viewport = True
    for lod in [ob for ob in bpy.context.scene.objects if ob.type == "MESH" and LOD.search(ob.name)]:
        if any(modifier.type == "ARMATURE" for modifier in lod.modifiers):
            continue
        for _, name, rig in skins.get(LOD.sub("", lod.name), []):
            lod.modifiers.new(name, "ARMATURE").object = rig


def colliders_in_ao():
    """This bake's AO counts every mesh that renders, a collider around the model included."""
    colliders = bpy.data.collections.get("COLLISION")
    shading = [ob.name for ob in colliders.all_objects if ob.type == "MESH" and not ob.hide_render] if colliders else []
    if not shading:
        return []
    return [f"{', '.join(shading)} renders, so an AO map made here is dark where it covers the model: bake AO with skills/bake_maps, which leaves other meshes out"]


def place(error):
    """Where an error arose, as " (file.py:12)"."""
    frames = traceback.extract_tb(error.__traceback__)
    return f" ({os.path.basename(frames[-1].filename)}:{frames[-1].lineno})" if frames else ""


def run_tool(script, argv):
    """Run the script as its own command line would; answers its exit code, its result line and its printing."""
    printed = Printed(sys.stdout)
    sys.argv = [script, "--", *argv]
    sys.stdout, code = printed, 0
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as stopped:
        code = stopped.code if isinstance(stopped.code, int) else int(stopped.code is not None)
        if isinstance(stopped.code, str):
            printed.write(f"\n{stopped.code}\n")
    except Exception as error:
        traceback.print_exc()
        printed.write(f"\n{MARK}{json.dumps({'ok': False, 'error': f'{type(error).__name__}: {error}{place(error)}'})}\n")
        code = 1
    finally:
        sys.stdout = printed.through
    marked = [line[len(MARK):] for line in printed.lines() if line.startswith(MARK)]
    said = [line[:MAX_LINE_CHARS] for line in printed.lines() if line.strip() and not line.startswith(MARK)]
    return code, (json.loads(marked[-1]) if marked else None), said[-MAX_LOG_LINES:]


def pack_pictures(folder):
    """Put every picture a saved .blend uses inside it: its scratch paths mean nothing in the game."""
    saved = bpy.data.filepath
    if not saved or os.path.commonpath([os.path.abspath(saved), folder]) != folder:
        return []
    missing = []
    for image in bpy.data.images:
        if image.source not in {"FILE", "TILED"} or image.library:
            continue
        if not image.packed_file:
            try:
                image.pack()
            except RuntimeError:
                pass
        if image.packed_file:
            image.filepath_raw = "//textures/" + os.path.basename(image.filepath_raw.replace("\\", "/"))
        else:
            missing.append(image.name)
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_mainfile(compress=True)
    return [f"{name}: its picture was not found, so the .blend has none; pass the file in inputs" for name in missing]


def without_folders(value, folders):
    """The same data with this job's own folders cut from every path."""
    if isinstance(value, dict):
        return {key: without_folders(item, folders) for key, item in value.items()}
    if isinstance(value, list):
        return [without_folders(item, folders) for item in value]
    if not isinstance(value, str):
        return value
    cut = RELATIVE.sub("", value)
    for folder in folders:
        for spelled in (folder, folder.replace("\\", "/")):
            cut = cut.replace(spelled + os.sep, "").replace(spelled + "/", "")
    return value if cut == value else cut.replace("\\", "/")


def written(folder):
    """Every file under the folder by its `/`-separated path, in name order."""
    found = []
    for root, _, names in os.walk(folder):
        found += [os.path.relpath(os.path.join(root, name), folder).replace(os.sep, "/") for name in names]
    return sorted(name for name in found if not name.endswith(".blend1"))


def hand_over(folder, slots, folders):
    """Move the tool's files into the job's numbered slots; answers their names and the small JSON reports."""
    names = written(folder)
    if len(names) > MAX_FILES:
        raise RuntimeError(f"the tool made {len(names)} files and one job hands over {MAX_FILES}: ask for fewer frames or views")
    files, reports = [], {}
    for index, name in enumerate(names):
        source = os.path.join(folder, *name.split("/"))
        slot = f"file-{index + 1:02d}"
        if name.endswith(".json"):
            with open(source, encoding="utf-8") as read:
                report = without_folders(json.load(read), folders)
            with open(source, "w", encoding="utf-8", newline="\n") as out:
                json.dump(report, out, indent=1, ensure_ascii=False)
            if os.path.getsize(source) <= MAX_REPORT_BYTES:
                reports[name] = report
        shutil.copyfile(source, os.path.join(slots, slot))
        files.append({"slot": slot, "name": name})
    return files, reports


def check_own_profile():
    """Blender's user folder must be this job's own.

    Resetting Blender, as several tools do, empties the packages of the add-ons in whatever user
    folder it runs with: in the person's own, their add-ons would break until the next normal start.
    """
    own = os.environ.get("BLENDER_USER_RESOURCES")
    if not own:
        raise RuntimeError("the job has no Blender user folder of its own")
    for kind in ("CONFIG", "EXTENSIONS"):
        folder = bpy.utils.user_resource(kind)
        if os.path.commonpath([os.path.abspath(folder), os.path.abspath(own)]) != os.path.abspath(own):
            raise RuntimeError(f"Blender's {kind} folder is not the job's own")


def review_pictures(look, toolbox, scratch, out):
    """Draw the scene the tool left, with another of the shipped scripts: what a script made is judged by eye."""
    path = unpack(toolbox, look["script"], os.path.join(scratch, "look"))
    target = os.path.join(out, *look["out"].split("/"))
    code, said, log = run_tool(path, [*look["argv"], f"--out={target}"])
    if code == 0:
        return []
    why = (said or {}).get("error") or (log[-1] if log else "no reason given")
    return [f"no review pictures: {why}"]


def work(request, toolbox, staged, slots):
    check_own_profile()
    pack = staged.pop() if request.get("pack") else None   # the plugin's own file, no game path
    scratch = tempfile.mkdtemp(prefix="production-")
    game, out = os.path.join(scratch, "game"), os.path.join(scratch, "out")
    os.makedirs(game)
    os.makedirs(out)
    lay_out(request["inputs"], staged, game)
    script = unpack(toolbox, request["script"], os.path.join(scratch, "tool"))
    sys.path.insert(0, os.path.dirname(script))
    import _bpyx
    _bpyx.import_asset = without_bone_shapes(_bpyx.import_asset)
    at = lambda file: os.path.join(game, *file.split("/"))  # noqa: E731
    scene = open_scene(at(request["open"]) if request["open"] else None, request["sort"], scratch)
    warnings = forget_stored_scripts() if request["tool"] == "skills/rigify_build" else []
    warnings += colliders_in_ao() if request["tool"] == "image-to-3d/bake_maps" else []
    skins = rest_skins() if request["tool"] == "skills/make_lods" else {}

    def argument(token):
        if isinstance(token, str):
            return token
        if "scene" in token:
            return token["scene"] + scene
        if "pack" in token:
            return token["pack"] + pack
        if "in" in token:
            return token.get("flag", "") + at(token["in"])
        target = os.path.join(out, *token["out"].split("/"))
        os.makedirs(target if token["out"].endswith("/") else os.path.dirname(target), exist_ok=True)
        return token.get("flag", "") + (target + ("" if not token["out"].endswith("/") or target.endswith(os.sep) else os.sep))

    code, said, log = run_tool(script, [argument(token) for token in request["argv"]])
    give_skins(skins)   # before the scene is saved again below
    # The image-to-3d tools pass over a collection that is not there in silence: the backend says so.
    missing = [name for name in request["collections"] if name not in bpy.data.collections]
    warnings += pack_pictures(out)
    if request.get("look") and code == 0:
        warnings += review_pictures(request["look"], toolbox, scratch, out)
    folders = (out, game, scratch)
    files, reports = hand_over(out, slots, folders)
    return {"exit": code, "result": without_folders(said, folders), "log": without_folders(log, folders),
            "reports": reports, "files": files, "warnings": warnings, "missing": missing}


def main():
    given = sys.argv[sys.argv.index("--") + 1:]
    toolbox, result, chunks, staged = given[0], given[1], given[2:2 + CHUNKS], given[2 + CHUNKS:]
    request = read_request(chunks)
    try:
        answer = work(request, toolbox, staged, os.path.dirname(result))
    except Exception as error:
        traceback.print_exc()
        answer = {"exit": 1, "result": {"ok": False, "error": f"{type(error).__name__}: {error}{place(error)}"},
                  "log": [], "reports": {}, "files": [], "warnings": [], "missing": []}
    answer.update(request=request["echo"], blender=bpy.app.version_string, seconds=round(time.time() - started, 1))
    with open(result, "w", encoding="utf-8", newline="\n") as out:
        json.dump(answer, out, ensure_ascii=False)


main()
