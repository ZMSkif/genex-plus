# Importing 3D into Godot

Godot imports glTF (`.glb`), FBX and `.blend` itself. Prefer GLB.

## Scale and orientation

- One unit is one meter. A character should stand about 1.7 m; check the imported mesh's AABB
  and fix scale in the import options (`nodes/root_scale`), never by scaling nodes in scenes.
- Godot is Y-up, -Z forward. A model facing the wrong way gets a rotation on its root in the
  import options, once.

## LOD and performance

- Godot makes LODs at import (`meshes/generate_lods`, on by default) and picks them by screen
  size: no hand-made LODs needed. Keep `meshes/create_shadow_meshes` on.
- A generated model is often 300k+ triangles. Ask the source for a low-poly version, or decimate in
  Blender, when a model is a prop the player sees many of. Check draw calls and objects with the
  Play Protocol state (`volatile.drawCalls`, `volatile.objects`) after placing many.

## Collision by name

Suffixes on node names in the source file make collision at import:

- `-col`: the mesh plus a trimesh (concave) static collider. `-convcol`: a convex collider.
- `-colonly`: only the collider, the mesh is dropped. `-convcolonly`: only a convex collider.
- `-rigid`: a RigidBody3D. `-navmesh`: a navigation mesh.

Without such names, add a simple CollisionShape3D (box, capsule) by hand: it is cheaper than a
trimesh for anything that moves.

## Humanoid animation retargeting

- Godot retargets humanoids with a `BoneMap` on the Skeleton3D import (`Import > Skeleton3D >
  Retarget > Bone Map`, profile `SkeletonProfileHumanoid`). Map the model's bones once; then any
  humanoid animation library (Quaternius Universal Animation Library, CC0) plays on it.
- Keep `Remove Tracks > Unmapped Bones` on and `Rest Fixer > Overwrite Axis` as the defaults
  unless the pose comes out bent.
- Save animations into an AnimationLibrary (`.res`) and share it between characters.

## After every import

Run `godot__check`, then `godot__screenshot` of a scene with the model, and log the file with
`godot-studio__log-asset`.
