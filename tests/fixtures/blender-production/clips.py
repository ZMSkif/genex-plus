"""The walking pair of walker.py with a sword in the right hand and one clip for each thing clip_check measures.

Every clip moves bones along or about their own length or sideways by a known amount, so each defect's size is known.
The sword has the hand bone's own axes: its blade runs along Y and its edge is +Z.
"""
import os
import sys

import bpy

sys.path.insert(0, os.path.dirname(__file__))
import walker  # noqa: E402  makes and saves the pair

rig = walker.game
SIZE = {0: 0.015, 2: 0.03}
verts = [(x * SIZE[0], y, z * SIZE[2]) for y in (0.04, 0.3, 0.7) for x, z in ((-1, -1), (1, -1), (1, 1), (-1, 1))]
faces = [(3, 2, 1, 0), (8, 9, 10, 11)] + [
    (ring + k, ring + (k + 1) % 4, ring + 4 + (k + 1) % 4, ring + 4 + k) for ring in (0, 4) for k in range(4)]
mesh = bpy.data.meshes.new("Sword")
mesh.from_pydata(verts, [], faces)
sword = bpy.data.objects.new("Sword", mesh)
bpy.context.scene.collection.objects.link(sword)
walker.select_only(sword)
bpy.ops.object.mode_set(mode="EDIT")
bpy.ops.mesh.select_all(action="SELECT")
bpy.ops.mesh.normals_make_consistent(inside=False)
bpy.ops.object.mode_set(mode="OBJECT")


def clip(name, channel, bone, axis, keys):
    """One channel of one bone, keyed straight from value to value."""
    rig.animation_data.action = bpy.data.actions.new(name)
    rig.animation_data.action.use_fake_user = True
    pose = rig.pose.bones[bone]
    pose.rotation_mode = "XYZ"
    for frame, value in keys.items():
        getattr(pose, channel)[axis] = value
        pose.keyframe_insert(channel, frame=frame)
    getattr(pose, channel)[axis] = 0


TURN, MOVE = "rotation_euler", "location"
clip("held", TURN, "head", 0, {1: 0})             # the pose the sword is fastened in
bpy.context.scene.frame_set(1)
bpy.context.view_layer.update()
sword.parent, sword.parent_type, sword.parent_bone = rig, "BONE", "hand.R"
bpy.context.view_layer.update()
sword.matrix_world = rig.matrix_world @ rig.pose.bones["hand.R"].matrix
clip("clean", TURN, "head", 1, {1: 0, 7: 0.1, 13: 0})
clip("hit", MOVE, "hand.R", 1, {1: 0, 7: -0.68, 13: 0})          # the hand goes back along the arm into the chest
clip("twisted", TURN, "forearm.R", 1, {1: 0, 13: 1.7453293})     # 100 degrees about its own length
clip("slide", MOVE, "hips", 0, {1: 0, 13: 0.12})                 # everything 12 cm sideways, feet down
clip("sink", MOVE, "hips", 1, {1: 0, 7: -0.05, 13: 0})           # 5 cm into the floor
clip("pop", TURN, "head", 1, {1: 0, 6: 0, 7: 0.7, 13: 0.7})      # 40 degrees in one frame
clip("swing", TURN, "upper_arm.R", 0, {1: 0, 13: 0.8})           # the hand goes to its own +Z
bpy.context.preferences.filepaths.save_version = 0   # walker saved here already: leave no backup beside it
bpy.ops.wm.save_as_mainfile(filepath=walker.target)
