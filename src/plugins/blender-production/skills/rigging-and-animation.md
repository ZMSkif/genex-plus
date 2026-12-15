# Skeletons, motion, faces, clothing and simulation

Read `overview` first: it says how a tool is run. Open the reference for the work at hand, not all of them.

| Work | Reference | Tools |
|---|---|---|
| Skeleton, weights, hard poses | `vendor/blender-skills/skills/blender-character-rigging/SKILL.md` | `skills/rig_check`, `skills/bind_mesh`, `skills/rigify_build`, `skills/stress_poses` |
| Clips, retargeting, loops | `vendor/blender-skills/skills/blender-animation/SKILL.md` | `skills/retarget`, `skills/bake_action`, `skills/loop_check` |
| Face shapes and lip sync | `vendor/blender-skills/skills/blender-facial-shapekeys/SKILL.md` | `skills/shapekeys` |
| Clothes over a body | `vendor/blender-skills/skills/blender-clothing/SKILL.md` | `skills/garment` |
| Hair, fur, hair cards | `vendor/blender-skills/skills/blender-hair-grooming/SKILL.md` | `skills/groom` |
| Cloth, rigid bodies, baking motion to keys | `vendor/blender-skills/skills/blender-simulation/SKILL.md` | `skills/sim_setup` |

- Fix the mesh first: a joint with too few loops cannot be weighted well.
- Keep the project profile's bone names and bone count. Every clip of a game must fit one skeleton.
- Retargeting works on two armatures in one scene: bring both in with `genex/assemble`. Read the bone
  map it proposes (`show-map`) before you use it.
- A `.glb` carries bones and shape keys, not simulations, hair strands or constraints: bake motion to
  keys and turn hair into cards.
- Judge motion in motion. Single frames hide sliding feet, pops and a shirt that flickers.
- A warning that a shirt is near the body is a place to look from several sides, not a face to delete.
