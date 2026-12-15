# Props, weapons and environment pieces

The stages and the way to judge are those of `character-production`; skip what the asset does not have.

## Props

| Stage | Gate |
|---|---|
| Blockout | Size against the main character, pivot where the prop is placed or opens: `skills/env_report` |
| Mesh and UVs | `skills/qa_check` passes; hidden faces gone; triangles within budget: `skills/mesh_stats` |
| Materials | One material where possible; reads at the game's distance: `image-to-3d/review_render` with `gameplay-px` |
| Moving parts | Each part its own object with its pivot on the hinge; pictures closed, half open and open |
| Export | Collision named for Godot (`skills/references/godot-export.md`); loaded back and placed in the game |

## Weapons and things held in the hand

The prop's gates, and:

- The grip sits at the origin and the axis follows the profile's hand socket.
- **Which way the working edge faces is agreed before any clip.** An axis name settles nothing, and neither does
  your own eye: show the person the item in the hand from the side and from above, ask which way the blade, the
  muzzle or the striking face looks, and turn it until they say yes. Then call `genex/clip_check` with the edge but no direction
  (`sword:-X=hand.R`) and write the direction from `edge_in_hand` into the profile.
- With the edge in the profile, every clip that uses the item is checked with it, and every blow with its
  `strike` frames: an edge that trails the swing is a blow with the back of the blade.
- Pictures of it **in the hand**, at the first, middle and last frame of each clip that uses it. Bring the
  character and the weapon into one scene with `genex/assemble`.
- The far end does not cut through the body or the ground in the widest swing.
- A two-handed hold is checked at the second hand too.

## Environment pieces

| Stage | Gate |
|---|---|
| Grid | Pieces meet without a gap: `skills/kit_check` with the profile's grid, then two copies placed side by side and looked at from a low angle |
| Surfaces | Equal texel density across the kit: `skills/texel_density`; a tiling texture shows no seam or obvious repeat over ten copies |
| Reuse | Pieces share materials, so a room stays a few draw calls: `skills/mesh_stats` |
| Collision | Simple shapes, not the visible mesh, wherever the player can touch it |
| In the game | A small room built from the pieces, walked through with the game's own camera |
