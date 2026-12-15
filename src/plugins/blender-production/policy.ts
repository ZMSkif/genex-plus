/**
 * What each shipped script may do inside Genex, beside the arguments its own parser declares
 * (`catalog.json`): the scene it starts from, which arguments name game files, where it writes, and
 * what it is refused. The plugin sets every output path itself, so an agent never names one. A tool
 * with no entry here does not run.
 */
import catalogJson from "./catalog.json" with { type: "json" };
import { checkNodeSpec } from "./node-spec.ts";

/** One argument as the script's parser declares it. */
export interface ToolOption {
  /** `switch` takes no value; `str`, `int` and `float` do. */
  type: string;
  /** How many values: a count, `+` (one or more) or `*` (any). */
  nargs?: number | string;
  default?: unknown;
  required?: boolean;
  choices?: ReadonlyArray<string | number>;
  help?: string;
}

export interface CatalogTool {
  script: string;
  purpose: string;
  options: Record<string, ToolOption>;
}

/** Every shipped tool by its id, `<pack>/<script>`. */
export const CATALOG = catalogJson as unknown as Readonly<Record<string, CatalogTool>>;

/** The collections of scripts, and the image-to-3d one whose tools read named collections. */
export const ToolPack = { Skills: "skills", ImageTo3d: "image-to-3d", Genex: "genex" } as const;

/** Whether a tool starts from the file the call names. */
export const SceneNeed = { Needed: "needed", Optional: "optional", None: "none" } as const;
export type SceneNeed = (typeof SceneNeed)[keyof typeof SceneNeed];

/** Files a tool may be handed, by extension. */
export const FileKind = {
  Model: [".blend", ".glb", ".gltf", ".fbx", ".obj"],
  Export: [".glb", ".gltf", ".fbx", ".obj", ".usdz", ".usd", ".usda", ".usdc"],
  Picture: [".png", ".jpg", ".jpeg", ".webp", ".tga", ".exr", ".hdr", ".tif", ".tiff"],
  Splat: [".ply", ".spz"],
  Json: [".json"],
} as const;

/** The scene files a call may start from. */
export const SCENE_EXTENSIONS: readonly string[] = FileKind.Model;

type Values = Readonly<Record<string, unknown>>;
/** A file or folder (ending in `/`) the tool writes, from the delivery's versioned name; null leaves the flag out. */
type OutputName = (stem: string, values: Values) => string | null;

export interface ToolPolicy {
  scene: SceneNeed;
  /** Tools that can keep the edited scene: whether they do when the call does not say. */
  saves?: boolean | ((values: Values) => boolean);
  /** Arguments that name game files, and the kinds each takes. */
  files?: Readonly<Record<string, readonly string[]>>;
  /** What a file argument's contents may hold, checked before the job. */
  contents?: Readonly<Record<string, (file: string) => Promise<void>>>;
  /** Arguments a call must name one of, and the words that say so. */
  oneOf?: readonly [readonly string[], string];
  /** Words a file argument takes in a path's place. */
  words?: Readonly<Record<string, readonly string[]>>;
  /** Arguments the plugin fills with a path of its own. */
  outputs?: Readonly<Record<string, OutputName>>;
  /** The values an argument takes here, when that is fewer than the script's own choices. */
  choices?: Readonly<Record<string, readonly string[]>>;
  /** What an argument does, where the script's own help does not say it. */
  explained?: Readonly<Record<string, string>>;
  /** Arguments an agent may not use, and what to do instead. */
  refused?: Readonly<Record<string, string>>;
  /** Text arguments held to a pattern, with the rule in words. */
  patterns?: Readonly<Record<string, readonly [RegExp, string]>>;
  /** The script's exit code says whether the check passed. */
  exitIsVerdict?: boolean;
}

const folder: OutputName = (stem) => `${stem}/`;
const picture: OutputName = (stem) => `${stem}.png`;
/** An output the call asks for with `true`. */
const asked =
  (flag: string, name: (stem: string) => string): OutputName =>
  (stem, values) =>
    values[flag] === true ? name(stem) : null;

/** Keeps the scene unless the call only asks for what is there (`flag`). */
const unlessAsking = (flag: string) => (values: Values) => !values[flag];

const exported: OutputName = (stem, values) => (values.batch === true ? `${stem}/` : `${stem}.glb`);

/** The presets of `export_asset` that write a .glb Godot reads, and its formats: other engines are not served here. */
const GLB_PRESETS = ["godot", "gltf"] as const;
const GODOT_FORMATS = ["GLB", "GLTF"] as const;

/** These become part of a file's name. */
const FILE_WORD = [/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, "letters, digits, dashes and underscores, at most 64"] as const;
const FRAMES = [/^\d[\d,:-]{0,119}$/, "frame numbers and ranges such as 1,12 or 1-48:4"] as const;
const SCULPT_STEP = [
  /^(apply|(remesh|inflate|smooth|detail|symmetrize)=[+XYZ\d.,-]{1,40}|multires=[1-6])$/,
  "steps such as remesh=0.02, symmetrize=+X, multires=3 (at most 6), inflate=0.01, detail=0.02,4, smooth=2 or apply",
] as const;
const RENDER_ENGINE = [
  /^(CYCLES|BLENDER_EEVEE|BLENDER_WORKBENCH)$/,
  "CYCLES, BLENDER_EEVEE or BLENDER_WORKBENCH",
] as const;

const EXPORTER_OVERRIDES =
  "it would set any property of the exporter, its other output paths included; use the presets and switches";

const edit: ToolPolicy = { scene: SceneNeed.Needed, saves: true };
const check: ToolPolicy = { scene: SceneNeed.Needed, saves: false };
const look: ToolPolicy = { scene: SceneNeed.Needed };

/** Every tool an agent may run. */
export const POLICY: Readonly<Record<string, ToolPolicy>> = {
  "genex/assemble": { scene: SceneNeed.None, saves: true, files: { models: FileKind.Model } },
  "genex/clip_check": look,
  "genex/compare": {
    scene: SceneNeed.None,
    files: { first: FileKind.Picture, second: FileKind.Picture },
    outputs: { out: picture },
  },
  "image-to-3d/bake_maps": { ...edit, outputs: { out: folder } },
  "image-to-3d/export_delivery": {
    ...look,
    outputs: { out: folder },
    patterns: { name: FILE_WORD },
    choices: { format: GODOT_FORMATS },
  },
  "image-to-3d/init_master": {
    scene: SceneNeed.None,
    files: Object.fromEntries(
      ["ref-front", "ref-back", "ref-left", "ref-right", "ref-top", "ref-extra"].map((f) => [f, FileKind.Picture]),
    ),
    outputs: { out: (stem) => `${stem}.blend` },
    patterns: { name: FILE_WORD },
  },
  "image-to-3d/review_render": { ...look, outputs: { out: folder } },
  "image-to-3d/roundtrip": {
    scene: SceneNeed.None,
    files: { file: [".glb", ".gltf", ".fbx"] },
    outputs: { out: folder },
    exitIsVerdict: true,
  },
  "image-to-3d/validate": { ...look, outputs: { out: (stem) => `${stem}-validate.json` }, exitIsVerdict: true },
  "image-to-3d/world_gate": {
    ...look,
    files: { matte: FileKind.Picture },
    outputs: { out: folder },
    patterns: { name: FILE_WORD },
  },
  "skills/apply_stack": edit,
  "skills/auto_retopo": edit,
  "skills/bake_action": { ...edit, saves: unlessAsking("list") },
  "skills/bake_maps": { ...edit, outputs: { out: folder }, patterns: { name: FILE_WORD } },
  "skills/bind_mesh": edit,
  "skills/build_pbr_material": { ...edit, files: { textures: FileKind.Picture } },
  "skills/camera_frame": { ...check, patterns: { frames: FRAMES } },
  "skills/check_export": {
    scene: SceneNeed.Optional,
    files: { file: FileKind.Export },
    patterns: { frames: FRAMES },
  },
  "skills/composite": { ...edit, files: { plate: FileKind.Picture } },
  "skills/decal": { ...edit, files: { image: FileKind.Picture } },
  "skills/env_report": { scene: SceneNeed.Optional },
  "skills/export_asset": {
    ...look,
    outputs: { out: exported },
    choices: { preset: GLB_PRESETS },
    explained: {
      batch:
        "one file per topmost object, named after it and moved to the origin: meshes on the same rig come out together in the rig's file",
    },
    refused: { set: EXPORTER_OVERRIDES, draco: "Godot does not read Draco-compressed meshes" },
  },
  "skills/garment": { ...edit, saves: unlessAsking("check"), patterns: { frames: FRAMES } },
  "skills/gn_builder": {
    scene: SceneNeed.Optional,
    saves: (values) => values.spec !== undefined,
    files: { spec: FileKind.Json },
    contents: { spec: checkNodeSpec },
  },
  "skills/groom": { ...edit, outputs: { out: (stem, values) => (values.cards === undefined ? null : `${stem}/`) } },
  "skills/kit_check": check,
  "skills/lightning": edit,
  "skills/loop_check": check,
  "skills/make_lods": edit,
  "skills/mesh_stats": look,
  "skills/precipitation": edit,
  "skills/qa_check": look,
  "skills/render_batch": {
    ...look,
    outputs: { out: (stem) => `${stem}/####` },
    patterns: { frames: FRAMES, engine: RENDER_ENGINE },
  },
  "skills/retarget": {
    ...edit,
    saves: unlessAsking("show-map"),
    files: { map: FileKind.Json },
    words: { map: ["auto"] },
  },
  "skills/review_shots": { ...look, outputs: { out: picture } },
  "skills/rig_check": check,
  "skills/rigify_build": { scene: SceneNeed.Optional, saves: true },
  "skills/scatter": {
    ...edit,
    outputs: { "export-points": asked("export-points", (stem) => `${stem}-points.json`) },
  },
  "skills/scene_audit": check,
  "skills/scene_mood": edit,
  "skills/sculpt_ops": { ...edit, patterns: { ops: SCULPT_STEP } },
  "skills/shapekeys": { ...edit, saves: unlessAsking("report") },
  "skills/sim_setup": edit,
  "skills/smart_material": { ...edit, files: { "curvature-map": FileKind.Picture, "ao-map": FileKind.Picture } },
  "skills/splat": {
    scene: SceneNeed.Optional,
    saves: false,
    files: { file: FileKind.Splat },
    oneOf: [
      ["file", "object"],
      "pass the scan in arguments as file (a .ply or .spz in this game, not the call's own file), or open a .blend with the call's file and name its point cloud in arguments as object",
    ],
  },
  "skills/stress_poses": edit,
  "skills/surface_weather": edit,
  "skills/terrain": {
    scene: SceneNeed.Optional,
    saves: true,
    files: { heightmap: FileKind.Picture },
    outputs: {
      "export-heightmap": asked("export-heightmap", (stem) => `${stem}-height.png`),
      "export-splat": asked("export-splat", (stem) => `${stem}-splat.png`),
    },
  },
  "skills/texel_density": check,
  "skills/toon_setup": edit,
  "skills/turntable": { ...edit, files: { hdri: FileKind.Picture } },
  "skills/uv_pack": edit,
};

/** The runs inside Genex whose results were looked at. */
const CHECKED = "Blender 5.3.0, 2026-12-15";

/** The tools of which only a part was looked at, with that part. */
const CHECKED_IN_PART: Readonly<Record<string, string>> = {
  "image-to-3d/bake_maps": "the normal map matched by name; an AO map comes out dark where a collider covers the model",
  "genex/clip_check":
    "defects of a known size on a made-up figure of boxes; nobody has tried it on a finished character, nor how long it takes there",
  "genex/compare": "two outlines of one model",
  "image-to-3d/review_render": "the clay and silhouette views",
  "image-to-3d/world_gate": "one view against an outline",
  "skills/bind_mesh":
    "the method auto on a fitted skeleton; on a Rigify one it fell back to proxy and left 60 of 340 corners without a bone, so run skills/rig_check after it",
  "skills/build_pbr_material": "a preset, not texture files",
  "skills/composite": "bloom",
  "skills/decal": "a plain colour, not a picture",
  "skills/garment":
    "making the garment with its bones and drawing it; its check did not pass, because the body poked through",
  "skills/loop_check": "that it fails a clip that ends where it did not begin",
  "skills/precipitation": "snow",
  "skills/rigify_build": "that the control rig and the game skeleton are made; nobody posed them",
  "skills/shapekeys": "making the set of ARKit keys, whose shapes are still to be made",
  "skills/splat": "a made-up scan of 600 points",
  "skills/surface_weather": "wetness, which darkens the surface; no snow cover was seen",
  "skills/toon_setup": "the colour bands; the outline was hard to see",
};

/**
 * The tools whose result someone looked at after a run in a real Blender through the app's own sandbox:
 * the pictures, or what the saved scene or model holds, against what the call asked. A run that only
 * finished is no proof. Every other tool is listed as untested.
 */
export const PROVEN: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    [
      "genex/assemble",
      "image-to-3d/export_delivery",
      "image-to-3d/init_master",
      "image-to-3d/roundtrip",
      "image-to-3d/validate",
      "skills/apply_stack",
      "skills/auto_retopo",
      "skills/bake_maps",
      "skills/camera_frame",
      "skills/check_export",
      "skills/env_report",
      "skills/export_asset",
      "skills/groom",
      "skills/kit_check",
      "skills/make_lods",
      "skills/mesh_stats",
      "skills/qa_check",
      "skills/render_batch",
      "skills/retarget",
      "skills/review_shots",
      "skills/rig_check",
      "skills/scatter",
      "skills/scene_audit",
      "skills/scene_mood",
      "skills/sculpt_ops",
      "skills/smart_material",
      "skills/stress_poses",
      "skills/terrain",
      "skills/texel_density",
      "skills/turntable",
      "skills/uv_pack",
    ].map((id) => [id, CHECKED]),
  ),
  ...Object.fromEntries(Object.entries(CHECKED_IN_PART).map(([id, part]) => [id, `${CHECKED}, only ${part}`])),
};

/** The argument that names the .blend for the scripts that open it themselves. */
export const SCENE_FLAG = "blend";
/** The argument that keeps the edited scene; the call's own `save` decides it. */
export const SAVE_FLAG = "save";

/** Where a number may lie, by argument name: past these a job runs out of memory or time. */
export const NUMBER_LIMITS: Readonly<Record<string, readonly [number, number]>> = {
  res: [16, 8192],
  "atlas-res": [16, 4096],
  px: [64, 2048],
  samples: [1, 4096],
  percent: [1, 100],
  octaves: [1, 12],
  erosion: [0, 500],
  turntable: [0, 24],
  subdiv: [0, 128],
  tris: [4, 5_000_000],
  "max-count": [1, 2_000_000],
  "gameplay-px": [0, 2048],
  tolerance: [0, 255],
  drape: [0, 250],
  children: [0, 1_000_000],
  seconds: [1, 240],
};
/** Every other number. */
export const ANY_NUMBER = [-1e9, 1e9] as const;

/** An argument the plugin decides itself: the scene, the save path and every output without a switch of its own. */
export function isPluginsOwn(id: string, flag: string): boolean {
  if (flag === SCENE_FLAG || flag === SAVE_FLAG) return true;
  const output = POLICY[id]?.outputs?.[flag];
  return output !== undefined && output("asked", { [flag]: true }) === output("asked", {});
}
