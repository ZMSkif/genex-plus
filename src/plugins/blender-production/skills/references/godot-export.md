# Export for Godot 4 and load it back

1. Apply scale and rotation, and make sure the newest version passed `skills/qa_check`.
2. `skills/export_asset` with `{"preset": "godot", "objects": ["SK_Hero", "Rig"]}`. Name the meshes **and** the
   armature: what is not named is not exported. `batch: true` makes one file per topmost object for a kit: meshes on one rig stay together in the rig's file.
3. `skills/check_export` on the same `file` with
   `{"file": "<the .glb>", "source-objects": ["SK_Hero"], "require": ["uv", "materials", "skin", "animation"], "frames": "1,12,24"}`:
   it compares sizes, materials and the moving vertices with the source.
4. `image-to-3d/roundtrip` with `{"file": "<the .glb>", "expect-height": 1.75}`: a second reader in an empty scene, with a picture.
5. In Godot: instance the `.glb` in a scene and look at it in the running game. Passing steps 3 and 4 says
   the file is whole; only this says it works in the game.

## What Godot does with the file

Seen in Godot 4.7.2 with files this plugin exported:

- The exporter turns Blender's +Z up into +Y up, and 1 unit stays 1 m. A model that faces -Y in Blender faces +Z in Godot.
- An armature becomes a `Skeleton3D` with the skinned meshes under it; clips go to an `AnimationPlayer`.
- The end of a name tells Godot what to make, and is cut off the name:

| Object name ends in | Godot makes |
|---|---|
| `-col` | the mesh, with an exact collision shape on a `StaticBody3D` |
| `-convcol` | the mesh, with a convex collision shape |
| `-colonly` | an exact collision shape only, no mesh |
| `-convcolonly` | a convex collision shape only |
| `-noimp` | nothing |

- A clip whose name ends in `-loop` repeats (`walk-loop` becomes `walk`); without it a clip plays once.
- Use convex shapes for what moves. Exact ones are for what stands still.
- Godot makes mesh LODs itself when it imports a `.glb`: make your own only when those break the outline.
