"""Make the walking pair the Blender Production live tests work on: two box people with arms and legs, both
in a T-pose and facing -Y. "Mocap" has the bone names of a motion library, is a tenth bigger and walks;
"Rig" has a game's bone names and stands. "Plain" is the same body with no skeleton. Nothing here comes from a game.

The test starts it as a sandboxed native job, with the path of walker.blend.
"""
import sys

import bpy

target = sys.argv[sys.argv.index("--") + 1]
# bone: (its parent, head, tail, half its thickness, its name in the motion library)
MIDDLE = {
    "hips": (None, (0, 0, 0.95), (0, 0, 1.06), 0.13, "mixamorig:Hips"),
    "spine": ("hips", (0, 0, 1.06), (0, 0, 1.22), 0.12, "mixamorig:Spine"),
    "chest": ("spine", (0, 0, 1.22), (0, 0, 1.42), 0.14, "mixamorig:Spine1"),
    "neck": ("chest", (0, 0, 1.42), (0, 0, 1.5), 0.05, "mixamorig:Neck"),
    "head": ("neck", (0, 0, 1.5), (0, 0, 1.72), 0.1, "mixamorig:Head"),
}
LEFT = {
    "upper_arm": ("chest", (0.18, 0, 1.38), (0.44, 0, 1.38), 0.05, "Arm"),
    "forearm": ("upper_arm", (0.44, 0, 1.38), (0.68, 0, 1.38), 0.04, "ForeArm"),
    "hand": ("forearm", (0.68, 0, 1.38), (0.8, 0, 1.38), 0.035, "Hand"),
    "thigh": ("hips", (0.1, 0, 0.95), (0.1, 0, 0.5), 0.075, "UpLeg"),
    "shin": ("thigh", (0.1, 0, 0.5), (0.1, 0, 0.08), 0.055, "Leg"),
    "foot": ("shin", (0.1, 0, 0.08), (0.1, -0.16, 0.04), 0.04, "Foot"),
}
RINGS = 5


def bones():
    """Every bone with its side spelled out, each after its parent."""
    out = dict(MIDDLE)
    for side, sign, word in ((".L", 1, "Left"), (".R", -1, "Right")):
        for name, (parent, head, tail, thick, library) in LEFT.items():
            own = parent + side if parent in LEFT else parent
            ends = [(point[0] * sign, point[1], point[2]) for point in (head, tail)]
            out[name + side] = (own, *ends, thick, f"mixamorig:{word}{library}")
    return out


BONES = bones()


def boxes(scale):
    """The corners and faces of one box of five rings along every bone, and the bone each corner belongs to."""
    verts, faces, owner = [], [], []
    for bone, (_, head, tail, thick, _) in BONES.items():
        along = [tail[i] - head[i] for i in range(3)]
        main = max(range(3), key=lambda i: abs(along[i]))
        sides = [i for i in range(3) if i != main]
        first = len(verts)
        for ring in range(RINGS):
            for a, b in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                point = [(head[i] + along[i] * ring / (RINGS - 1)) * scale for i in range(3)]
                point[sides[0]] += a * thick * scale
                point[sides[1]] += b * thick * scale
                verts.append(point)
                owner.append(bone)
        for ring in range(RINGS - 1):
            low, high = first + ring * 4, first + ring * 4 + 4
            faces += [(low + k, low + (k + 1) % 4, high + (k + 1) % 4, high + k) for k in range(4)]
        last = first + (RINGS - 1) * 4
        faces += [(first + 3, first + 2, first + 1, first), (last, last + 1, last + 2, last + 3)]
    return verts, faces, owner


def select_only(ob):
    for other in bpy.context.view_layer.objects:
        other.select_set(other == ob)
    bpy.context.view_layer.objects.active = ob


def body(name, scale, colour):
    verts, faces, owner = boxes(scale)
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts, [], faces)
    ob = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(ob)
    made = bpy.data.materials.new("M_" + name)
    made.use_nodes = True
    made.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (*colour, 1)
    mesh.materials.append(made)
    select_only(ob)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.uv.smart_project(island_margin=0.02)
    bpy.ops.object.mode_set(mode="OBJECT")
    return ob, owner


def skeleton(name, scale, named):
    """An armature of every bone, by the motion library's names when `named`."""
    select_only(None)
    bpy.ops.object.armature_add(enter_editmode=True)
    rig = bpy.context.object
    rig.name = rig.data.name = name
    edit = rig.data.edit_bones
    edit.remove(edit[0])
    for bone, (parent, head, tail, _, library) in BONES.items():
        made = edit.new(library if named else bone)
        made.head, made.tail = [v * scale for v in head], [v * scale for v in tail]
        if parent:
            made.parent = edit[BONES[parent][4] if named else parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    return rig


def skin(ob, owner, rig, named):
    for bone, (*_, library) in BONES.items():
        group = ob.vertex_groups.new(name=library if named else bone)
        group.add([i for i, own in enumerate(owner) if own == bone], 1, "REPLACE")
    ob.modifiers.new("Armature", "ARMATURE").object = rig
    ob.parent = rig


def key(rig, action, poses):
    """Turn bones about their own X at each frame: for a leg that hangs down, a step."""
    for frame, turns in poses.items():
        for bone, turn in turns.items():
            pose = rig.pose.bones[bone]
            pose.rotation_mode = "XYZ"
            pose.rotation_euler.x = turn
            pose.keyframe_insert("rotation_euler", frame=frame)
    rig.animation_data.action.name = action


bpy.ops.wm.read_factory_settings(use_empty=True)
mocap_body, mocap_owner = body("MocapBody", 1.1, (0.3, 0.5, 0.8))
mocap = skeleton("Mocap", 1.1, True)
skin(mocap_body, mocap_owner, mocap, True)
game_body, game_owner = body("Body", 1, (0.8, 0.6, 0.45))
game = skeleton("Rig", 1, False)
skin(game_body, game_owner, game, False)
plain, _ = body("Plain", 1, (0.6, 0.6, 0.6))
mocap.location.x, plain.location.x = 2, -2

left, right = "mixamorig:LeftUpLeg", "mixamorig:RightUpLeg"
bend, other = "mixamorig:LeftLeg", "mixamorig:RightLeg"
step = {left: 0.6, right: -0.6, bend: 0.1, other: 0.6}
back = {left: -0.6, right: 0.6, bend: 0.6, other: 0.1}
key(mocap, "walk", {1: step, 13: back, 25: step})
key(game, "drift", {1: {"head": 0}, 24: {"head": 0.5}})  # ends where it did not begin: no loop
scene = bpy.context.scene
scene.frame_start, scene.frame_end, scene.render.fps = 1, 25, 24
scene.frame_set(1)
bpy.ops.wm.save_as_mainfile(filepath=target)
