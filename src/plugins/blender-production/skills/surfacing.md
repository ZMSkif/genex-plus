# Materials, wear, baking and stylised looks

Read `overview` first: it says how a tool is run. Open the reference for the work at hand, not all of them.

| Work | Reference | Tools |
|---|---|---|
| A material from texture maps or a preset | `vendor/blender-skills/skills/blender-pbr-materials/SKILL.md`, values in `vendor/blender-skills/skills/blender-pbr-materials/references/pbr-values.md` | `skills/build_pbr_material` |
| Wear, dirt, rust, decals, trim sheets, tiling | `vendor/blender-skills/skills/blender-texturing/SKILL.md`, `vendor/blender-skills/skills/blender-texturing/references/trims-tiling-painting.md` | `skills/smart_material`, `skills/decal` |
| Detail from a heavy mesh into textures | `vendor/blender-skills/skills/blender-texture-baking/SKILL.md` | `skills/bake_maps`, `image-to-3d/bake_maps` |
| Toon, cel shading, outlines | `vendor/blender-skills/skills/blender-stylized-npr/SKILL.md` | `skills/toon_setup` |

- A `.glb` carries plain texture maps only. Node wear, toon bands and procedural colour must be **baked**
  before export, or Godot shows the material without them. A toon look in the game is a Godot shader.
- Bake small first (`res` 512, few `samples`, `device` CPU), look at the result, then bake at the final
  size. A job ends after 5 minutes: ask for one map at a time when it does not fit.
- Put the detailed and the light mesh into one scene with `genex/assemble` before baking.
- `skills/bake_maps` bakes one light mesh from the detailed ones you name and keeps other meshes out of the AO:
  prefer it. `image-to-3d/bake_maps` does a whole `LOW` collection: pass `match-by-name`, or every light mesh takes
  its detail from every heavy one, and no AO there while a collider covers the model: it comes out black.
- Look at every seam and at each place where two parts touch, up close, under a low light.
