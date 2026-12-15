# Blender Production: start here

This plugin takes a game model from a first shape to a checked `.glb` for Godot 4, with the Blender on
this computer. Its tools measure, look and convert; you decide, and a person approves the look.

## Which Blender plugin

| You want to | Use |
|---|---|
| Model something new from your own `bpy` script, plain Blender only, and get a `.glb` with two renders at once | `blender__model` (Local Blender) |
| Change a `.glb` with a short script of your own, plain Blender only | `blender__model`, its `model` argument |
| Run your own script with Blender add-ons, or on a `.blend`, `.fbx` or `.obj` of the game, or keep the `.blend` | this plugin, `run-script` |
| Check, clean, unwrap, bake, rig, dress, animate, light, render or export a model that exists | this plugin |
| Work from a reference picture in gated steps | this plugin, skill `image-to-3d` |
| Take one asset through every stage with a log | this plugin, skill `character-production` |

Pick by that table and stay with it. A `.glb` that `blender__model` delivered is an ordinary input here.
Its scripts build with the front along +X, most other models face -Y: turn one to the direction the
project profile names before you put them together.

## How a tool is run

1. `blender-production__status` once: is Blender 5.2 or newer there? If not, its answer says what to tell the person.
2. `blender-production__list-tools {"tool": "skills/qa_check"}`: the arguments, before a tool's first run.
3. `blender-production__run-tool {"tool": "skills/qa_check", "file": "assets/src/chair.blend", "arguments": {"objects": ["Chair"], "profile": "game"}}`.

- `file` is the scene to open: `.blend`, `.glb`, `.gltf`, `.fbx` or `.obj` of this game. An imported file starts as an empty scene with that model in it.
- A `.blend` that links textures beside it needs them in `inputs` (comma-separated), or a check reports them missing. Pictures are packed into every `.blend` the plugin saves.
- Every tool works on a copy. Its results are new files, `<name>-v001`, `-v002` and so on, under `assets/blender-production/<job>/`, with a `-provenance.json` beside them. Pass the new `.blend` to the next tool, never the old one.
- The scene and every output path belong to the plugin: leave `--blend`, `--out` and `--save` out. `save: false` keeps an edit from being stored.
- A job may take 5 minutes and makes at most 31 files. Long clips go in parts (`frames`).
- Name the `objects`. Left out, a tool takes every visible object of its kind, colliders and detailed meshes too.
- `pass` is the tool's verdict. `notes` says when something was not covered: that is not a pass.
- `list-tools` gives each tool `proven`, the Blender and the day somebody checked its result inside Genex (`only …` names the part that was checked), or `untested`: check what an untested tool made with particular care, and say so in your report.

## Your own script, with add-ons

`blender-production__run-script {"script": "assets/src/unwrap.py", "file": "assets/crate.blend", "addons": "zeeks_auto_uv_unwrap"}`

Write the script into the game first. It gets the opened scene in `bpy`, the game's staged files in
`ASSET_INPUTS` and a folder in `OUTPUT`; what it leaves in `result` (numbers, text, lists, dicts) is answered back, or `answer_refused` says why not. Afterwards the plugin draws
the scene from four sides (`review: false` leaves that out) and keeps it as a new `.blend`
(`save: false`). `addons` takes ids from `list-tools {"pack": "addons"}`. Read `skills/references/add-ons.md` for
which one helps with what, what to call, and the way without it.

Only the person adds add-ons, on this plugin's page. You may propose a few, with the reason.

**Never start Blender from a shell**, and never ask the person to run a script for you. The skills below
were written for agents that do; in the person's own profile such a run can break their add-ons.

## Reading the other skills

They come unchanged from two open collections, so translate their commands:

| They write | Here |
|---|---|
| `python …/run_in_blender.py --blend a.blend --tool qa_check -- --objects A B --profile game` | `run-tool {"tool": "skills/qa_check", "file": "a.blend", "arguments": {"objects": ["A", "B"], "profile": "game"}}` |
| `blender --background --python scripts/validate.py -- --blend a.blend --budget-tris 9000` | `run-tool {"tool": "image-to-3d/validate", "file": "a.blend", "arguments": {"budget-tris": 9000}}` |
| `--require-pass` | read `pass` yourself |
| a switch such as `--fix` | `"fix": true` |
| `compose_review.py` | `genex/compare`: pictures side by side with the outlines' difference |
| a live session, MCP, the viewport, `track_camera` | not here |
| Roblox, Unity or Unreal steps | skip them: this plugin works for Godot |

`genex/assemble` puts several files into one scene with a collection each (`HIGH`, `LOW`), which baking,
clothing and retargeting need.

## Which skill for which work

| Work | Skill |
|---|---|
| A whole character, prop, weapon or environment piece, the project profile, the production log | `character-production` |
| From a picture to a model | `image-to-3d` |
| Shapes, sculpts, retopology, UVs, node trees, kits, terrain, scene order | `modeling` |
| Materials, wear, decals, baking, toon looks | `surfacing` |
| Skeletons, weights, clips, faces, clothing, hair, simulation | `rigging-and-animation` |
| Cameras, light, renders, time of day, weather | `look-and-render` |
| Checks, budgets, LODs, export and loading back | `checks-and-export` |
