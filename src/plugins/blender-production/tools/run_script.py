"""Run a bpy script of the game on the opened scene, with the add-ons it names switched on.

The add-ons come in one pack made from Genex's checked copies and from what the person has installed,
and are unpacked into this job's own Blender user folder: the person's is never read or written here. They are switched on
after the scene is opened, because opening an imported model resets Blender's settings.

The script finds the game's files by their game paths in ASSET_INPUTS and writes everything it wants
to keep to OUTPUT, a folder.
"""
import importlib
import json
import os
import shutil
import sys
import traceback
import zipfile

import bpy

sys.path.insert(0, os.path.dirname(__file__))
import _bpyx as bx  # noqa: E402

REPOSITORY = "blender_org"   # the official repository's module, present in factory settings
MANIFEST = "blender_manifest.toml"
MAX_TRACE_CHARS = 1500
MAX_ANSWER_CHARS = 100_000


class GameFiles(dict):
    """The staged files by their paths in the game."""

    def __missing__(self, name):
        raise KeyError(f"{name} is not staged: name it in inputs")


def game_files(root):
    found = GameFiles()
    for folder, _, names in os.walk(root):
        for name in names:
            path = os.path.join(folder, name)
            found[os.path.relpath(path, root).replace(os.sep, "/")] = path
    return found


def open_archive(archive, folder):
    """Unpack an add-on's own archive: its files are at the top, or all in one folder, as Blender reads it."""
    with zipfile.ZipFile(archive) as source:
        names = source.namelist()
        manifests = [name for name in names if name == MANIFEST or name.endswith("/" + MANIFEST) and name.count("/") == 1]
        roots = {name[:-len(MANIFEST)] for name in manifests if not name.startswith(".")}
        root = "" if "" in roots else roots.pop() if len(roots) == 1 else None
        if root is None:
            raise ValueError(f"{os.path.basename(archive)} is no add-on archive")
        for name in names:
            if not name.startswith(root) or name.endswith("/"):
                continue
            path = os.path.abspath(os.path.join(folder, *name[len(root):].split("/")))
            if os.path.commonpath([path, folder]) != folder:
                raise ValueError(f"{os.path.basename(archive)} names a file outside its folder")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with source.open(name) as packed, open(path, "wb") as out:
                shutil.copyfileobj(packed, out)
    os.remove(archive)


def unpack(pack, target):
    """Write the pack's files: one line of JSON listing each file's path and size, then their bytes in that order."""
    target = os.path.abspath(target)
    with open(pack, "rb") as source:
        for entry in json.loads(source.readline()):
            path = os.path.abspath(os.path.join(target, *entry["path"].split("/")))
            if os.path.commonpath([path, target]) != target:
                raise ValueError("the add-on pack names a file outside its folder")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as out:
                left = entry["size"]
                while left:
                    block = source.read(min(left, 1 << 20))
                    if not block:
                        raise ValueError("the add-on pack ends early")
                    left -= len(block)
                    out.write(block)
            if os.path.dirname(path) == target and path.endswith(".zip"):
                open_archive(path, path[:-len(".zip")])


def switch_on(module):
    """Enable one add-on, in the settings too: the glTF exporter asks those which add-ons extend it."""
    import addon_utils
    if addon_utils.check(module)[1]:
        return   # some come on already, and enabling those again would first take them down
    reasons = []
    made = addon_utils.enable(module, default_set=True, handle_error=lambda error: reasons.append(error))
    if made is None or not addon_utils.check(module)[1]:
        why = "; ".join(f"{type(error).__name__}: {error}" for error in reasons) or "Blender gave no reason"
        raise RuntimeError(f"the add-on {module.rsplit('.', 1)[-1]} did not start in the background: {why}")


def plain(value):
    """Blender's vectors, sets and numpy's values as JSON has them; anything else is refused by its type."""
    if isinstance(value, (set, frozenset)):
        return sorted(value)
    if hasattr(value, "__len__") and hasattr(value, "__getitem__"):
        return list(value)
    if hasattr(value, "item"):
        return value.item()
    raise TypeError(f"a {type(value).__name__} is in it")


def answer_of(space):
    """The script's `result` for the answer, or why it can't be in one. Never dropped without a word."""
    if "result" not in space:
        return {}
    try:
        text = json.dumps(space["result"], allow_nan=False, default=plain)
    except (TypeError, ValueError, RecursionError) as error:
        return {"answer_refused": f"the script ran, but its result can't be answered: {error}. "
                                  "Make it of dicts with text keys, lists, text, finite numbers, true, false and None"}
    if len(text) > MAX_ANSWER_CHARS:
        return {"answer_refused": f"the script ran, but its result is too long to answer ({len(text)} characters, at most "
                                  f"{MAX_ANSWER_CHARS}): write it to a .json in OUTPUT"}
    return {"answer": json.loads(text)}


def run(script, label, out, pack=None, addons=None, builtins=None):
    extensions = bpy.utils.user_resource("EXTENSIONS")
    if pack:
        unpack(pack, os.path.join(extensions, REPOSITORY))
        importlib.invalidate_caches()   # the folder was not there when Blender started
    for module in [f"bl_ext.{REPOSITORY}.{name}" for name in addons or []] + list(builtins or []):
        switch_on(module)
    root = os.path.abspath(script)[:-len(label)]
    sys.path.insert(0, os.path.dirname(script))
    space = {"__name__": "__main__", "__file__": script, "bpy": bpy, "ASSET_INPUTS": game_files(root), "OUTPUT": out}
    with open(script, encoding="utf-8") as source:
        code = compile(source.read(), label, "exec")
    try:
        exec(code, space)
    except Exception:
        return {"ok": False, "error": traceback.format_exc()[-MAX_TRACE_CHARS:]}
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    meshes = [ob for ob in bpy.context.scene.objects if ob.type == "MESH"]
    return {"ok": True, "addons": addons or [], "builtins": builtins or [],
            "meshes": [{"name": ob.name, "tris": bx.mesh_tris(ob), "size_m": bx.r(ob.dimensions)} for ob in meshes],
            **answer_of(space)}


if __name__ == "__main__":
    p = bx.parser(__doc__)
    p.add_argument("--script", required=True, help="the bpy script in this game")
    p.add_argument("--label", required=True, help="the script's path in the game")
    p.add_argument("--out", required=True, help="the folder the script writes to")
    p.add_argument("--pack", default=None, help="the named add-ons' files")
    p.add_argument("--addons", nargs="+", default=None, help="catalogue ids")
    p.add_argument("--builtins", nargs="+", default=None, help="add-ons that come with Blender")
    p.add_argument("--save", default=None)
    bx.cli(run, p)
