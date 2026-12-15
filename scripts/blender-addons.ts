/**
 * Write Blender Production's add-on catalogue (`addons.json`) from the official extensions index: for
 * each id in `GROUPS` its name, one line, least Blender version, size and declared network use.
 *
 *   node scripts/blender-addons.ts <index.json>
 *
 * `index.json` is the listing Blender keeps of extensions.blender.org. Nothing is downloaded, and no
 * add-on is in this repository: they are GPL programs the person gets from the official site.
 */
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const CATALOG = path.resolve("src/plugins/blender-production/addons.json");

/** The add-ons a game's 3D work has a use for, by what they are for. */
const GROUPS: Readonly<Record<string, string>> = {
  retopology: "PolyQuilt_Fork EdgeFlow bsurfaces_gpl_edition curiomesh looptools f2 grimtopo",
  modeling:
    "bool_tool hardflow nd modern_primitive Half_Knife extra_mesh_objects BAM_Decalit plume_alfatora simple_deform_helper modifier_tools set_smooth_group quick_groups cell_fracture tissue print3d_toolbox h_style_rbd_nodes",
  sculpting: "sculptools_layers vdm_brush_baker keymesh multires_morph_studio",
  uv: "mio3_uv univ uvgami zeeks_auto_uv_unwrap UV_Snapper ZenUVChecker texel_density_checker propgon_uv_trim trimmer",
  materials:
    "ucupaint material_utilities ambientcg_material_importer pbr_lookdev proceduraltiles parallax_node brushstroke_tools cycles_tooner BAM batch_texture_converter",
  baking:
    "thebetterbaker paws_bakery sequenced_bake bake_preflight auto_wrinkle_map nk_combine_bake bake_to_single_material",
  characters: "mpfb MustardUI smirk dynamic_head_property_manager arkit_blendshape_tools iocgpoly_lip_sync",
  rigging: "cloudrig mixamo_rig bone_widget root_maker",
  weights:
    "easyweight mio3_copy_weight mesh_data_transfer pose_shape_keys apply_modifiers_with_shape_keys import_export_skin_weights",
  animation:
    "bulletproof_retarget moveset democap_tools editable_motion_paths b_onion_skin wiggle_bones VAT import_mixamo_root_motion inplace_anim_tool",
  "clothing-and-hair":
    "clothdrop_reborn devil_designer unravel b_hair_shapekey hair_bone_generator zephyrhair_dynamics",
  lod: "lod_gen lodify_optimizer polygraph yl_vertexcolforge",
  environment:
    "antlandscape Bagapie scatter_objects PlaceHelper sapling_tree_gen modular_tree erosion_terrain_extension tree_wind_paint",
  export:
    "goblend omi_physics_body_gltf_extension godot_path3d_export act_game_asset_creation_toolset easymesh_batch_exporter SuperDuperBatchExporter gamiflow web3d_asset_compiler universal_multi_importer auto_reload nodot_names autopivotbaker",
  "2d": "sprite_sheet_maker spine_io isometric_scene_setup import_psd_as_mesh_planes frame_by_plane grease_pencil_tools gp_tween vecbake storytools btracer",
  light: "HDRIRotator Quick_Studio_Light dynamic_sky",
  nodes: "node_arrange NodePie t3d_gn_presets geonode_to_shapekey",
  window:
    "viewport_pie_menus copy_attributes_menu references_overlays icon_viewer font_selector TextHelper you_are_autosave",
  libraries: "poly_haven ambientCG charge bradley_nodes_presets cartesian_caramel_everyday_nodes",
};

/** An entry of the official index, as far as it is read here. */
interface Listed {
  id: string;
  name: string;
  tagline: string;
  blender_version_min: string;
  archive_size: number;
  permissions?: Record<string, string>;
}

const [index] = process.argv.slice(2);
if (!index) {
  console.error("Usage: node scripts/blender-addons.ts <index.json>");
  process.exit(2);
}
const { data } = JSON.parse(await readFile(index, "utf8")) as { data: Listed[] };
const listed = new Map(data.map((entry) => [entry.id, entry]));
const rows = Object.entries(GROUPS).flatMap(([group, ids]) =>
  ids.split(" ").map((id) => {
    const entry = listed.get(id);
    if (!entry) throw new Error(`the official index has no ${id}`);
    const { name, tagline: line, blender_version_min: blender, archive_size: bytes } = entry;
    return [id, { name, group, line, blender, bytes, network: Boolean(entry.permissions?.network) }] as const;
  }),
);
await writeFile(CATALOG, `${JSON.stringify(Object.fromEntries(rows), null, 2)}\n`);
console.log(`addons.json: ${rows.length} add-ons`);
