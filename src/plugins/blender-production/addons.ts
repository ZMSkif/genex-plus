/**
 * The Blender add-ons a script may ask for: the catalogue made from the official extensions index
 * (`addons.json`), what is known of each one's use in a background job, and the copy of the named ones
 * a job gets, from Genex's own checked archives or from what the person has. The person's Blender user
 * folder is only read here.
 */
import { createWriteStream } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import catalogJson from "./addons.json" with { type: "json" };
import { quoted } from "./game-files.ts";

/** One add-on of the catalogue. */
export interface Addon {
  name: string;
  /** What it is for, as `scripts/blender-addons.ts` groups it. */
  group: string;
  /** Its publisher's own line. */
  line: string;
  /** The least Blender it needs. */
  blender: string;
  /** The size of its archive on the official site. */
  bytes: number;
  /** Whether it asks to use the network, which no job has. */
  network: boolean;
}

/** The catalogue by add-on id. */
export const ADDONS = catalogJson as Readonly<Record<string, Addon>>;

/** The group of Blender's asset libraries, which the site lists as another kind of extension. */
export const LIBRARY_GROUP = "libraries";
/** The group of add-ons the person found on the site, beyond the catalogue. */
export const OTHER_GROUP = "other";
/** An id on the official site: one plain folder name. */
export const ADDON_ID = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;

/** The add-ons beyond the catalogue that this plugin's storage knows (`other-addons.ts` reads them there). */
const others = new Map<string, Addon>();

/** Take these as the add-ons known beyond the catalogue. */
export function setOtherAddons(known: Readonly<Record<string, Addon>>): void {
  others.clear();
  for (const [id, addon] of Object.entries(known)) if (!Object.hasOwn(ADDONS, id)) others.set(id, addon);
}

/** One add-on of the catalogue or beyond it; undefined for an unknown id. */
export const addonOf = (id: string): Addon | undefined => (Object.hasOwn(ADDONS, id) ? ADDONS[id] : others.get(id));
/** Whether the id is a known add-on's. */
export const isKnownAddon = (id: unknown): id is string => typeof id === "string" && addonOf(id) !== undefined;
/** Every known add-on, the catalogue's first. */
export const knownAddons = (): Array<[string, Addon]> => [...Object.entries(ADDONS), ...others];

/** How an add-on does in a job, which has neither a window nor the game's project. */
export const AddonRuns = {
  Background: "background",
  WindowOnly: "window-only",
  NeedsProject: "needs-project",
  Unknown: "unknown",
} as const;
export type AddonRuns = (typeof AddonRuns)[keyof typeof AddonRuns];

/**
 * What is known beyond `unknown`, with the reason. `background` is written here only after
 * `blender-addons-live.test.ts` ran the add-on in a real job, or `blender-clean-install-live.test.ts` ran its
 * operators in a Blender without a window; the rest was read in its code.
 */
const KNOWN: Readonly<Record<string, readonly [AddonRuns, string?]>> = {
  zeeks_auto_uv_unwrap: [AddonRuns.Background],
  lod_gen: [AddonRuns.Background],
  omi_physics_body_gltf_extension: [AddonRuns.Background],
  sprite_sheet_maker: [AddonRuns.Background],
  cloudrig: [AddonRuns.Background],
  mixamo_rig: [AddonRuns.Background],
  thebetterbaker: [AddonRuns.WindowOnly, "its bake runs on a window's timer; use skills/bake_maps"],
  paws_bakery: [AddonRuns.WindowOnly, "its bake runs on a window's timer; use skills/bake_maps"],
  goblend: [
    AddonRuns.NeedsProject,
    "it starts Godot on the whole project while it exports; use skills/export_asset, or Goblend in the person's own Blender",
  ],
};

/** Groups no job has a use for, with the reason: what they add is only there in Blender's window. */
const WINDOW_GROUPS: Readonly<Record<string, string>> = {
  window: "it changes Blender's own window",
  [LIBRARY_GROUP]: "it is a library Blender downloads from while you work in its window",
};

/**
 * The set for making a game, which the page offers first and whole: an add-on or more for each step a
 * character or a prop goes through, from retopology to export. Rigify comes with Blender.
 */
export const RECOMMENDED: readonly string[] = [
  "PolyQuilt_Fork",
  "EdgeFlow",
  "bsurfaces_gpl_edition",
  "mio3_uv",
  "univ",
  "uvgami",
  "ucupaint",
  "material_utilities",
  "thebetterbaker",
  "sequenced_bake",
  "cloudrig",
  "mixamo_rig",
  "mesh_data_transfer",
  "bulletproof_retarget",
  "pose_shape_keys",
  "clothdrop_reborn",
  "lodify_optimizer",
  "sprite_sheet_maker",
  "goblend",
  "act_game_asset_creation_toolset",
  "easymesh_batch_exporter",
  "omi_physics_body_gltf_extension",
  "godot_path3d_export",
  "autopivotbaker",
  "looptools",
  "bool_tool",
  "extra_mesh_objects",
  "zeeks_auto_uv_unwrap",
  "texel_density_checker",
  "lod_gen",
  "easyweight",
  "import_mixamo_root_motion",
  "inplace_anim_tool",
  "antlandscape",
];

/**
 * The add-ons the page doesn't switch on by itself, with the keys they take over in the person's Blender,
 * from Blender or from the person's habits. Read in their code in December 2026; `univ` is not here, as it
 * brings its keys switched off.
 */
export const TAKES_KEYS: Readonly<Record<string, string>> = {
  viewport_pie_menus: "Ctrl+S, X, M, Ctrl+A, Ctrl+C",
  copy_attributes_menu: "Ctrl+C",
  Bagapie: "D, J, V, Ctrl+G",
  nd: "F, Shift+2, Alt+S, Alt+T",
  frame_by_plane: "F12, D, X, G, S",
  storytools: "1-7, F6",
};

/** The add-ons that come with Blender and a script may name, by their module. */
export const BUILT_IN_ADDONS: readonly string[] = [
  "rigify",
  "node_wrangler",
  "io_scene_gltf2",
  "io_scene_fbx",
  "io_anim_bvh",
  "io_curve_svg",
  "io_mesh_uv_layout",
];

/** Why add-ons can't be used, as the code the refusal carries. */
export const AddonRefusal = {
  Unknown: "addon-unknown",
  Missing: "addon-missing",
  WindowOnly: "addon-window-only",
  NeedsProject: "addon-needs-project",
  Unusable: "addon-unusable",
  TooMany: "addon-too-many",
} as const;
export type AddonRefusal = (typeof AddonRefusal)[keyof typeof AddonRefusal];

export const MIB = 1024 * 1024;
const MAX_ADDONS = 8;
/** The largest the named add-ons may be together, and how many files. */
const MAX_PACK_BYTES = 512 * MIB;
const MAX_PACK_FILES = 20_000;
const MANIFEST = "blender_manifest.toml";
const MAX_MANIFEST_BYTES = 64 * 1024;
/** What an add-on's folder holds beside the add-on: compiled Python and dotfiles. */
const LEFT_OUT = /^(__pycache__|\..*)$/;
const VERSION = /^(\d+\.\d+)\.\d+/;

const MESSAGE = {
  Unknown: (id: string) =>
    `There is no add-on ${quoted(id)} in the catalogue: status lists the ones there are, and these come with Blender: ${BUILT_IN_ADDONS.join(", ")}.`,
  Missing: (id: string, blender: string) =>
    `${id} is neither in Genex nor in Blender ${blender}. Ask the person to add it on this plugin's page (Settings, Plugins, Blender Production, Add-ons), or do this step without it.`,
  Runs: (id: string, why: string) => `${id} can't run in a job: ${why}.`,
  Unusable: (id: string, why: string) => `${id} can't be copied for the job: ${why}.`,
  Link: "its folder holds a link",
  Manifest: "its manifest does not name it",
  TooLarge: `the named add-ons are more than ${MAX_PACK_BYTES / MIB} MiB or ${MAX_PACK_FILES} files together`,
  TooMany: `Name at most ${MAX_ADDONS} add-ons.`,
} as const;

const refuse = (message: string, code: AddonRefusal) => Object.assign(new Error(message), { code });

/** How the add-on does in a job, and why when it can't run there. */
export function addonRuns(id: string): { runs: AddonRuns; why?: string } {
  const known = KNOWN[id];
  if (known) return { runs: known[0], ...(known[1] ? { why: known[1] } : {}) };
  const window = WINDOW_GROUPS[addonOf(id)?.group ?? ""];
  return window ? { runs: AddonRuns.WindowOnly, why: window } : { runs: AddonRuns.Unknown };
}

/** The user folder this Blender keeps its settings and add-ons in, for the person whose home folder this is. */
export function blenderUserFolder(blender: string, home: string, platform: NodeJS.Platform): string | null {
  const release = VERSION.exec(blender)?.[1];
  if (!release) return null;
  if (platform === "win32") return path.join(home, "AppData/Roaming/Blender Foundation/Blender", release);
  if (platform === "darwin") return path.join(home, "Library/Application Support/Blender", release);
  return path.join(home, ".config/blender", release);
}

/** Where add-ons from the official site are in a Blender user folder. */
export const officialAddons = (userFolder: string) => path.join(userFolder, "extensions", "blender_org");

/** A manifest's own top-level `id` or `version`. */
const field = (manifest: string, name: string) =>
  new RegExp(`^${name}\\s*=\\s*["']([^"'\\n]{1,80})["']`, "m").exec(manifest.split(/^\[/m)[0] ?? "")?.[1];

/** The installed version of one add-on, or null when the folder holds no such add-on. */
export async function installedVersion(folder: string, id: string): Promise<string | null> {
  const file = path.join(folder, id, MANIFEST);
  const found = await lstat(file).catch(() => null);
  if (!found?.isFile() || found.size > MAX_MANIFEST_BYTES) return null;
  const manifest = await readFile(file, "utf8");
  return field(manifest, "id") === id ? (field(manifest, "version") ?? null) : null;
}

/** Every known add-on the folder holds, with its version. */
export async function installedAddons(folder: string): Promise<Record<string, string>> {
  const found = await Promise.all(knownAddons().map(async ([id]) => [id, await installedVersion(folder, id)] as const));
  return Object.fromEntries(found.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}

/** The add-ons a call names, split by where they come from; refuses one a job can't use. */
export function chooseAddons(names: readonly string[], installed: Readonly<Record<string, string>>, blender: string) {
  const chosen = [...new Set(names)];
  if (chosen.length > MAX_ADDONS) throw refuse(MESSAGE.TooMany, AddonRefusal.TooMany);
  const builtIn = chosen.filter((id) => BUILT_IN_ADDONS.includes(id));
  const official = chosen.filter((id) => !BUILT_IN_ADDONS.includes(id));
  for (const id of official) {
    if (!isKnownAddon(id)) throw refuse(MESSAGE.Unknown(id), AddonRefusal.Unknown);
    const { runs, why = "" } = addonRuns(id);
    if (runs === AddonRuns.WindowOnly) throw refuse(MESSAGE.Runs(id, why), AddonRefusal.WindowOnly);
    if (runs === AddonRuns.NeedsProject) throw refuse(MESSAGE.Runs(id, why), AddonRefusal.NeedsProject);
    if (!Object.hasOwn(installed, id)) throw refuse(MESSAGE.Missing(id, blender), AddonRefusal.Missing);
  }
  return { builtIn, official };
}

/** Where a job's copy of one add-on comes from: the folder the person has it in, or Genex's checked archive. */
export type AddonSource = { folder: string } | { archive: string; version: string };

/** One file of a pack: where it goes, its size and where it is now. */
interface PackedFile {
  path: string;
  size: number;
  source: string;
}

/** Every file of one add-on, in name order; a link anywhere refuses it. */
async function addonFiles(folder: string, id: string): Promise<PackedFile[]> {
  const files: PackedFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    const at = path.join(folder, relative);
    if ((await lstat(at)).isSymbolicLink() || (await realpath(at)) !== path.join(await realpath(folder), relative))
      throw refuse(MESSAGE.Unusable(id, MESSAGE.Link), AddonRefusal.Unusable);
    for (const entry of (await readdir(at, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (LEFT_OUT.test(entry.name)) continue;
      const inside = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(inside);
      else if (entry.isFile()) {
        const source = path.join(folder, inside);
        files.push({ path: inside.split(path.sep).join("/"), size: (await lstat(source)).size, source });
      } else throw refuse(MESSAGE.Unusable(id, MESSAGE.Link), AddonRefusal.Unusable);
    }
  };
  await walk(id);
  return files;
}

/** The pack's bytes: one line of JSON with every path and size, then the files in that order (`tools/run_script.py` reads it). */
async function* packBytes(files: readonly PackedFile[]) {
  yield Buffer.from(`${JSON.stringify(files.map(({ path: name, size }) => ({ path: name, size })))}\n`);
  for (const { path: name, size, source } of files) {
    const bytes = await readFile(source);
    if (bytes.length !== size)
      throw refuse(
        MESSAGE.Unusable(name.split("/")[0] ?? name, "a file changed while it was copied"),
        AddonRefusal.Unusable,
      );
    yield bytes;
  }
}

/** The version and files of one named add-on; an archive goes in whole, and the job unpacks it. */
async function sourceFiles(id: string, source: AddonSource): Promise<{ version: string; files: PackedFile[] }> {
  if ("archive" in source) {
    const { size } = await lstat(source.archive);
    return { version: source.version, files: [{ path: `${id}.zip`, size, source: source.archive }] };
  }
  const version = await installedVersion(source.folder, id);
  if (!version) throw refuse(MESSAGE.Unusable(id, MESSAGE.Manifest), AddonRefusal.Unusable);
  return { version, files: await addonFiles(source.folder, id) };
}

/** Copy the named add-ons into one file for a job; answers each one's version. No source is changed. */
export async function packAddons(sources: ReadonlyMap<string, AddonSource>, target: string) {
  const versions: Record<string, string> = {};
  const files: PackedFile[] = [];
  for (const [id, source] of sources) {
    const found = await sourceFiles(id, source);
    versions[id] = found.version;
    files.push(...found.files);
  }
  const total = files.reduce((sum, { size }) => sum + size, 0);
  if (total > MAX_PACK_BYTES || files.length > MAX_PACK_FILES)
    throw refuse(MESSAGE.Unusable([...sources.keys()].join(", "), MESSAGE.TooLarge), AddonRefusal.Unusable);
  await mkdir(path.dirname(target), { recursive: true });
  await pipeline(Readable.from(packBytes(files)), createWriteStream(target, { flags: "wx" }));
  return versions;
}
