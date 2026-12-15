# Shapes, meshes, UVs and scenes

Read `overview` first: it says how a tool is run. Open the reference for the work at hand, not all of them.

| Work | Reference | Tools |
|---|---|---|
| Furniture, vehicles, machines: bevels, booleans, shading | `vendor/blender-skills/skills/blender-hardsurface-modeling/SKILL.md` | `skills/apply_stack` |
| Creatures and organic forms | `vendor/blender-skills/skills/blender-sculpting/SKILL.md`, `vendor/blender-skills/skills/blender-sculpting/references/forms-and-bake-sources.md` | `skills/sculpt_ops` |
| A heavy mesh made light, UVs, texel density | `vendor/blender-skills/skills/blender-retopology-uv/SKILL.md` | `skills/auto_retopo`, `skills/uv_pack`, `skills/texel_density` |
| Node tools and procedural shapes | `vendor/blender-skills/skills/blender-geometry-nodes/SKILL.md`, `vendor/blender-skills/skills/blender-geometry-nodes/references/recipes.md` | `skills/gn_builder` |
| Terrain, scattered plants and rocks, kits that snap | `vendor/blender-skills/skills/blender-environment-kits/SKILL.md` | `skills/terrain`, `skills/scatter`, `skills/kit_check` |
| Units, names, origins, collections, missing files | `vendor/blender-skills/skills/blender-scene-setup/SKILL.md` | `skills/scene_audit`, `skills/env_report` |
| Gaussian splat scans | `vendor/blender-skills/skills/blender-gaussian-splats/SKILL.md` | `skills/splat` |

- Automatic retopology suits things that do not bend. A face, a hand or a shoulder needs loops placed on
  purpose: say so instead of delivering a decimated character.
- When `skills/auto_retopo` says QuadriFlow failed, the mesh may be sound. Keep the largest connected part, take the
  loose ones off as objects of their own, scale it up (100 times), remesh, and scale back: `run-script`. Seen to
  help on one model only, so compare the size and the outline afterwards.
- `skills/gn_builder` takes its node tree from a `.json` of the game. Nodes that run text or read files are refused.
- Finish the mesh before UVs, and UVs before baking: a later change to the mesh spoils both.
- After each step: `skills/qa_check`, then pictures with `skills/review_shots`.
