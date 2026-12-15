"""Put the models of several files into one new .blend, each file in a collection you name.

Most of the other tools work on objects that share one scene: a detailed and a light mesh to bake
between, a body and its clothing, a mocap rig and the character's own.
"""
import os
import sys

import bpy

sys.path.insert(0, os.path.dirname(__file__))
import _bpyx as bx  # noqa: E402


def _append(path):
    """Every object of another .blend's scenes, copied into this file."""
    with bpy.data.libraries.load(path, link=False) as (source, target):
        target.objects = list(source.objects)
    return [ob for ob in target.objects if ob]


def _import(path):
    before = set(bpy.data.objects)
    bx.import_asset(path)
    return [ob for ob in bpy.data.objects if ob not in before]


def _file_into(objects, name):
    """Leave the objects in the named collection only."""
    collection = bpy.data.collections.get(name) or bpy.data.collections.new(name)
    if name not in bpy.context.scene.collection.children:
        bpy.context.scene.collection.children.link(collection)
    for ob in objects:
        for other in list(ob.users_collection):
            other.objects.unlink(ob)
        collection.objects.link(ob)


def run(models, collections):
    if len(models) != len(collections):
        raise ValueError(f"{len(models)} models need as many collections, not {len(collections)}")
    made = {}
    for path, name in zip(models, collections):
        objects = _append(path) if path.lower().endswith(".blend") else _import(path)
        if not objects:
            raise ValueError(f"no objects in {os.path.basename(path)}")
        _file_into(objects, name)
        bpy.context.view_layer.update()
        made.setdefault(name, []).extend(
            {"name": ob.name, "type": ob.type, "size_m": bx.r(ob.dimensions),
             **({"tris": bx.mesh_tris(ob)} if ob.type == "MESH" else {})}
            for ob in objects)
    return {"ok": True, "collections": made}


if __name__ == "__main__":
    p = bx.parser(__doc__)
    p.add_argument("--models", nargs="+", required=True, help="the files to bring in: .blend, .glb, .gltf, .fbx, .obj")
    p.add_argument("--collections", nargs="+", required=True,
                   help="a collection name for each model, in the same order, such as HIGH LOW; a name may repeat")
    p.add_argument("--save", default=None)
    bx.cli(run, p)
