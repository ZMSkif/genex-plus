# Lighter 3D models, checked

Asset Optimizer reads a game's `.glb` and `.gltf` files, makes lighter copies and compares each copy
with its source. It never writes a source. It saves triangles, surfaces and bytes; it does not make
textures smaller and does not say how fast the game runs.

## Which plugin for what

- The game is slow, heavy or too big, and you do not know why: `godot__audit-assets` for the whole
  project, `godot__measure-performance` for a scene's frame time. Optimize what they name, not
  everything.
- Textures too large or uncompressed: `godot__apply-import-settings` (`process/size_limit`,
  `compress/mode`). This plugin leaves pictures as they are.
- Godot's own LODs for a model: `meshes/generate_lods` through `godot__apply-import-settings`. Often
  enough for distance; this plugin is for the model up close, and for bytes.
- LOD files of your own, a clean new topology, fewer materials or bones, a repair: Blender Production
  (`make_lods`, `auto_retopo`, `check_export`, `roundtrip`).
- A model that is not there yet: Local Blender or a model generator.
- A ready `.glb` that is over its budget, holds repeated data or long baked animations, or that you
  want checked: this plugin.

## The order

1. Audit. `godot__audit-assets`, then `analyze-model` on the models it names, with the game's profile.
   `overBudget` says what is too much and `advice` who can help.
2. Optimize. `optimize-models` on those files. Start with the profile as it is. When one model needs
   another size, pass `ratio` or `triangles` for it.
3. Read `use`. `keep-source`: nothing to gain, stop here. `not-to-use`: a check failed, `problems` says
   which; do not use the file and do not argue with the check. `look-then-use`: go on.
4. Put it beside its source. Copy the result into the source's folder under a new name
   (`hero.glb` gets `hero-light.glb`). Beside it and not elsewhere: a model that names picture files
   finds them by their place. Copy what matters of the old `.import` file's `[params]` (loop settings,
   retargeting, saved materials, LODs) to the new one, because Godot gives a new file its usual
   settings. Then `godot__check`. Pictures inside a GLB are taken out beside it once more on import.
5. Look. Put both models in front of one camera and compare `godot__screenshot` pictures, or use
   `godot__compare-stills` with a picture taken before. Play every animation of a character. Look hard at
   faces, hands, fingers and the outline against the background: numbers do not see them.
6. Switch the scene to the new file. Check what names things inside it: material overrides by surface
   number after surfaces were joined, node paths, animation names, sockets.
7. Measure again with `godot__measure-performance`, and keep the change only when it helped. The source
   stays, so going back is switching the scene back.

Tell the person in the end which file the scene uses now, before and after in numbers, and what only
their eye can judge.

## What the check says, and what it doesn't

It compares the validator's errors on both files, the nodes with their names, extras and places, the
materials, the skeleton's bones, the shapes (morph targets), the animations with their names and
lengths, the model's size, and two measured distances: `shape.error`, how far the surface moved as a
share of the mesh's own size, and `motion.move`, how far any bone or node drifts at the moments of the
source's keys as a share of the model's size. Each has the limit of the profile.

It does not see: normals and shading, texture seams, how a simplified skin bends in a pose, or whether
a face still looks like the person. `notChecked` repeats that for every result.

Fewer animation keys make the file smaller, not the game faster: Godot samples every animation at the
import's frame rate (30 a second unless it is changed), whatever the file holds. When the memory
animations take matters, look at the import's animation settings.

## The game's own budgets

`asset-optimizer/profiles.json` is made at the first optimization or when the person picks a quality on
the plugin's page. It holds the nine profiles: `master`, `mobile-low`, `mobile-medium`, `mobile-high`,
`pc-low`, `pc-high`, `ultra`, `web` and `custom`. Its first lines say what every number means.

The numbers Genex writes there are starting points, each half or twice its neighbour. Nobody measured
them on a device, so do not tell the person that a phone "can take" them. Play the game on the slowest
device it is for, then change the numbers. One model may have a budget of its own under `models`:

```json
"models": { "res://art/boss.glb": { "triangles": 40000 }, "res://art/props": { "triangles": 1500 } }
```

`master` takes out only repeated and unused data. `pc-high`, `ultra` and `custom` also thin the
animation keys and join surfaces. The others make a model over its triangle budget simpler, as far as
the profile's `limits.shape` lets them: when a result still has too many triangles, the limit stopped
it, and the honest way on is retopology in Blender, not a higher limit.

## Good to know

- Results are in `asset-optimizer/results/`, each with a `.json` that holds its whole check. The folder
  has a `.gdignore`, so Godot neither imports nor exports it, and git leaves the results out. Old ones
  can be deleted.
- Draco, meshopt and quantized models are refused: Godot can't read them. Export the model again
  without compression. WebP and KTX2 textures are kept.
- `join: "still-neighbours"` also joins separate parts that nothing animates. Their nodes stay, empty.
  Do not use it on a model whose parts a script hides, moves or recolours.
- Open edges are kept as they are and no separate piece may disappear, so a plant of loose leaves or
  hair made of cards hardly gets lighter.
