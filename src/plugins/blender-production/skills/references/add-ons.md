# Blender add-ons in a script

`run-script` runs your `bpy` script with the add-ons you name in `addons`. They are copies made for the
job: the person's own Blender is never changed, and nothing here can install, update or switch on an
add-on there. `blender-production__list-tools {"pack": "addons"}` lists them all, by task, with `ready`
and a version for the ones on this computer.

## First ask whether one is needed

`run-tool` and plain `bpy` come first: they are checked, and a script with an add-on depends on somebody
else's program. Take an add-on when it does a step in one call that would cost you a page of code.

| Task | Add-on, and what to call | Without it |
|---|---|---|
| Unwrap a hard mesh quickly | `zeeks_auto_uv_unwrap`: `bpy.ops.uv_fixer.auto_seams_unwrap()` on the active, selected mesh | `bpy.ops.uv.smart_project()`, or seams by hand and `skills/uv_pack` |
| Same texel density everywhere | `texel_density_checker`: `object.texel_density_check()`, `object.texel_density_set()` | `skills/texel_density` |
| Lighter copies | `lod_gen`: `lodgen.add_selected()`, `scene.lodgen_props.iterations`, `lodgen.generate_lods()` | `skills/make_lods`, which also keeps the rig |
| Even out loops, round an opening | `looptools`: `mesh.looptools_relax()`, `_circle()`, `_flatten()`, `_space()` in Edit Mode | vertex maths in `bmesh` |
| Retopology flow | `EdgeFlow`: `mesh.set_edge_flow()` in Edit Mode | `skills/auto_retopo` |
| Cut and join shapes | `bool_tool`: `object.boolean_auto_difference()`, `_union()`, `_intersect()`, `_slice()` | a Boolean modifier |
| Gears, pipe joints, rocks, gems | `extra_mesh_objects`: `mesh.primitive_gear()`, `mesh.add_mesh_rock()`, `mesh.primitive_round_cube_add()` | build them in `bmesh` |
| Break a thing to pieces | `cell_fracture`: `object.add_fracture_cell_objects()` | cut with planes in `bmesh` |
| Terrain | `antlandscape`: `mesh.landscape_add()`, `mesh.eroder()` | `skills/terrain` |
| Trees | `sapling_tree_gen`: `curve.tree_add()` | instances with `skills/scatter` |
| Tidy weights | `easyweight`: `object.delete_empty_deform_vgroups()`, `object.symmetrize_vertex_weights()` | `skills/bind_mesh`, then `skills/rig_check` |
| Weights, UVs or shape keys from one mesh to another | `mesh_data_transfer`: on the mesh that receives, set `object.mesh_data_transfer_object.mesh_source` and `.attributes_to_transfer = "VERTEX_GROUPS"`, then `object.transfer_mesh_data()` | a Data Transfer modifier, or `skills/garment` for clothes |
| A rig with many controls | `cloudrig`: `object.cloudrig_metarig_add(metarig_name="META-Cloud_Human")`, move its bones onto the joints, then with it active `pose.cloudrig_generate()` | `skills/rigify_build` |
| Controls over a Mixamo skeleton | `mixamo_rig`, with the armature active: `mr.make_rig(bake_anim=True, ik_arms=True, ik_legs=True)`, and `mr.bake_anim()` to put the motion back on its bones | `skills/rigify_build` with `skills/retarget` |
| Move clips between skeletons | `bulletproof_retarget`: in `scene.bp_retarget` set `source`, `target` and `root_motion` (`FULL`, `IN_PLACE`, `NONE`), then `bpr.auto_map()` and `bpr.retarget()`; `use_batch = True` takes every clip. `bpr.create_mixamo()` makes a skeleton with Mixamo's names in the source's proportions | `skills/retarget`, one clip at a time |
| Keep shape keys through modifiers | `apply_modifiers_with_shape_keys`: `object.apply_modifiers_with_shape_keys()` | `skills/apply_stack` on a mesh without keys |
| Collision shapes inside the `.glb` for Godot | `omi_physics_body_gltf_extension`: set `object.omi_physics_props.is_collision = True`, then export glTF as usual | Godot's own `-col`, `-convcol` name endings |
| A curve as a Godot `Path3D` | `godot_path3d_export`: it adds to the glTF export, there is nothing to call | sample the curve and write its points to `.json` |

The names were read in the add-ons' code, in the versions of December 2026. Whether each one works without
a window is another matter: an answer's `notes` name every add-on nobody has tried in a job.

## Writing the script

```python
import os
body = bpy.data.objects["Body"]
bpy.ops.object.select_all(action="DESELECT")
body.select_set(True)
bpy.context.view_layer.objects.active = body
done = bpy.ops.uv_fixer.auto_seams_unwrap()
result = {"done": sorted(done), "layers": len(body.data.uv_layers)}
```

- Set the active object, the selection and the mode yourself: an add-on's operator reads them, as a click would.
- There is no window, so `bpy.context.area`, `space_data` and `region` are empty. An operator that needs them, runs on a timer (`modal`) or opens a dialog fails or does nothing.
- An operator that answers `{"CANCELLED"}` has done nothing: put its answer in `result`, and measure what changed.
- Give files that should stay `os.path.join(OUTPUT, "name.glb")`. Read the game's files with `ASSET_INPUTS["assets/src/wood.png"]`.
- No network: an add-on that downloads (asset libraries, models) can't be used here.

## When one is missing

The refusal says so. Either take the way without it, or tell the person in one sentence what it would
save and ask them to add it in **Settings, Plugins, Blender Production, Add-ons**. There "for agents" puts
a checked copy in Genex, which is all a script needs; "in my Blender" is for the person's own work and
changes nothing for you. Propose a short list for the work at hand, never the whole catalogue.

An add-on marked `window-only` or `needs-project` can't run in a job. Goblend is one: it starts Godot on
the whole project while it exports. The person can use it in their own Blender.
