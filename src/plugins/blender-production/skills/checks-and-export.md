# Checks, budgets and the file for Godot

Read `overview` first: it says how a tool is run.

| Work | Reference | Tools |
|---|---|---|
| Find broken geometry, UVs, weights, textures | `vendor/blender-skills/skills/blender-asset-qa/SKILL.md` | `skills/qa_check`, `skills/review_shots`, `image-to-3d/validate` |
| Triangles, draw calls, texture memory, LODs, collision | `vendor/blender-skills/skills/blender-game-optimization/SKILL.md` | `skills/mesh_stats`, `skills/make_lods` |
| Export for Godot, step by step | `skills/references/godot-export.md` | `skills/export_asset` with `preset` godot |
| Exporter details | `vendor/blender-skills/skills/blender-export-pipelines/SKILL.md`, `vendor/blender-skills/skills/blender-export-pipelines/references/godot-web.md` | `image-to-3d/export_delivery` |
| Load the delivered file back and compare | `vendor/blender-skills/skills/blender-interchange-qa/SKILL.md` | `skills/check_export`, `image-to-3d/roundtrip` |

- Name the objects to check. Read in the answer which ones it covered.
- The `profile` argument of `skills/qa_check` and the `budget` of `skills/mesh_stats` are general; the game's own
  numbers are in `docs/art/blender-profile.md` and win.
- Check, export and load back **the same version**: compare the sha256.
- An export without an error is not a checked export. Nothing is done until it was seen in the running game.
