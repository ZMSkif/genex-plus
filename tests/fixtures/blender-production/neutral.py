"""Make the neutral figure the Blender Production live test works on: a box person on a four-bone skeleton with a
looping nod, a smoother version of its body to bake from, a shirt and a collision box. Nothing here comes from a game.

The test starts it as a sandboxed native job, with the path of figure.blend; it leaves script.blend
beside it, the same figure with a script stored to run when the file is opened.
"""
import math
import os
import sys

import bpy

folder = os.path.dirname(sys.argv[sys.argv.index("--") + 1])
BONES = {"hips": (None, 0.0, 0.5), "spine": ("hips", 0.5, 1.0), "neck": ("spine", 1.0, 1.2), "head": ("neck", 1.2, 1.5)}
ON_OPEN = """import bpy
ran = bpy.data.objects.new("SCRIPT_RAN", None)
bpy.data.scenes[0].collection.objects.link(ran)
print("SCRIPT_RAN")
"""


def collection(name):
    made = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(made)
    return made


def move(ob, target):
    for other in list(ob.users_collection):
        other.objects.unlink(ob)
    target.objects.link(ob)


def box(name, size, z, target, cuts=3):
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, z))
    ob = bpy.context.object
    ob.name = ob.data.name = name
    ob.scale = size
    bpy.ops.object.transform_apply(location=True, scale=True)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.subdivide(number_cuts=cuts)
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(island_margin=0.02)
    bpy.ops.object.mode_set(mode="OBJECT")
    move(ob, target)
    return ob


def material(name, colour):
    made = bpy.data.materials.new(name)
    made.use_nodes = True
    made.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (*colour, 1)
    return made


bpy.ops.wm.read_factory_settings(use_empty=True)
low, high, rig, hidden = (collection(name) for name in ("LOW", "HIGH", "RIG_DEF", "COLLISION"))
body = box("SM_Body", (0.5, 0.3, 1.5), 0.75, low)
body.data.materials.append(material("M_Skin", (0.8, 0.6, 0.45)))
shirt = box("SM_Shirt", (0.56, 0.36, 0.55), 0.8, low)
shirt.data.materials.append(material("M_Cloth", (0.2, 0.35, 0.6)))
detail = box("SM_Body_high", (0.5, 0.3, 1.5), 0.75, high, cuts=12)
for vertex in detail.data.vertices:
    vertex.co += vertex.normal * 0.004 * math.sin(40 * vertex.co.z)
collider = box("COL_Body", (0.5, 0.3, 1.5), 0.75, hidden, cuts=0)

bpy.ops.object.armature_add(enter_editmode=True)
skeleton = bpy.context.object
skeleton.name = skeleton.data.name = "Rig"
bones = skeleton.data.edit_bones
bones.remove(bones[0])
for name, (parent, start, end) in BONES.items():
    bone = bones.new(name)
    bone.head, bone.tail = (0, 0, start), (0, 0, end)
    bone.parent = bones[parent] if parent else None
bpy.ops.object.mode_set(mode="OBJECT")
move(skeleton, rig)
for ob in (body, shirt):
    for name, (_, start, end) in BONES.items():
        group = ob.vertex_groups.new(name=name)
        inside = [v.index for v in ob.data.vertices if start <= v.co.z and (v.co.z < end or end == 1.5)]
        group.add(inside, 1, "REPLACE")
    ob.modifiers.new("Armature", "ARMATURE").object = skeleton
    ob.parent = skeleton
head = skeleton.pose.bones["head"]
head.rotation_mode = "XYZ"
for frame, turn in ((1, 0), (12, 0.3), (24, 0)):
    head.rotation_euler.x = turn
    head.keyframe_insert("rotation_euler", frame=frame)
skeleton.animation_data.action.name = "nod"
bpy.context.scene.frame_end = 24
bpy.context.scene.render.fps = 24

bpy.ops.wm.save_as_mainfile(filepath=os.path.join(folder, "figure.blend"))
stored = bpy.data.texts.new("on_open.py")
stored.write(ON_OPEN)
stored.use_module = True
bpy.ops.wm.save_as_mainfile(filepath=os.path.join(folder, "script.blend"))
