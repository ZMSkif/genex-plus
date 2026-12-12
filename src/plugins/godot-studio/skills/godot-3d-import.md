# Importing 3D into Godot

Godot imports glTF (`.glb`, or `.gltf` with its `.bin` and textures kept together), FBX (built in
since 4.3) and `.blend` (only with Blender 3.0+ installed and found in Editor Settings). Prefer GLB.

## Scale and orientation

- One unit is one meter. A character should stand about 1.7 m; check the imported mesh's AABB
  and fix scale in the import options (`nodes/root_scale`, with `nodes/apply_root_scale` on, its
  default), never by scaling nodes in scenes.
- Godot is Y-up. Nodes and cameras look along -Z (`Vector3.FORWARD`), but an imported model's
  front faces +Z (`Vector3.MODEL_FRONT`). A model facing the wrong way gets a rotation on its root
  in the import options, once.

## LOD and performance

- Godot makes LODs at import (`meshes/generate_lods`, on by default) and picks them by screen
  size: no hand-made LODs needed. Keep `meshes/create_shadow_meshes` on.
- A generated model is often 300k+ triangles. Ask the source for a low-poly version, or decimate in
  Blender, when a model is a prop the player sees many of. Check draw calls and objects with the
  Play Protocol state (`volatile.drawCalls`, `volatile.objects`) after placing many.

## Collision by name

Suffixes on node names in the source file make collision at import:

- `-col`: the mesh plus a StaticBody3D with a trimesh (concave) shape. `-convcol`: the same with a
  convex shape.
- `-colonly`: only the StaticBody3D, the mesh is dropped. `-convcolonly`: only a convex one.
- `-rigid`: a RigidBody3D around the mesh, with convex shapes. `-navmesh`: a NavigationRegion3D
  (the mesh is dropped). `-noimp`: the node is not imported. `-occ`/`-occonly`: an occluder.
- An animation whose name starts or ends with `loop` or `cycle` imports as looping.
- Suffixes may start with `-`, `$` or `_` and ignore case.

Without such names, add a simple CollisionShape3D (box, capsule) by hand: it is cheaper than a
trimesh for anything that moves.

## Humanoid animation retargeting

- Godot retargets humanoids with a `BoneMap` on the Skeleton3D import (`Import > Skeleton3D >
  Retarget > Bone Map`, profile `SkeletonProfileHumanoid`). Map the model's bones once; then any
  humanoid animation library (Quaternius Universal Animation Library, CC0) plays on it.
- Set `Remove Tracks > Unmapped Bones` to Remove (its default is None) when the animations will
  be shared, so tracks of bones the profile lacks do not come along.
- Keep `Rest Fixer > Retarget Method` at its default, Overwrite Axis, unless the pose comes out
  bent.
- Import an animation-only file as an AnimationLibrary (Import dock, Import As: Animation
  Library), or save its animations to `.res` files, and share the library between characters.

## After every import

Run `godot__check`, then `godot__screenshot` of a scene with the model, and log the file with
`godot-studio__log-asset`.
