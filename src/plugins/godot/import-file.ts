/**
 * Godot's `.import` files: what a source file was imported as, where to, and with which settings.
 * Read for `audit-assets`, and edited for `apply-import-settings`: only the lines of settings on
 * {@link IMPORT_SETTINGS} change, every other byte of the file stays. A setting's value is checked
 * against the range Godot's own importer gives it.
 */

/** Godot's importers the tools know, as `.import` files name them. */
export const Importer = { Texture: "texture", Scene: "scene", Obj: "wavefront_obj", Wav: "wav" } as const;
export type Importer = (typeof Importer)[keyof typeof Importer];

/** The compress modes of a texture, as its `compress/mode` numbers them. */
export const TextureMode = { Lossless: 0, Lossy: 1, Vram: 2, VramUncompressed: 3, Basis: 4 } as const;
/** The compress modes of a WAV sound. */
export const WavMode = { Pcm: 0, ImaAdpcm: 1, Qoa: 2 } as const;

/** The settings' names the tools read and change. */
export const ImportKey = {
  Mode: "compress/mode",
  HighQuality: "compress/high_quality",
  Mipmaps: "mipmaps/generate",
  SizeLimit: "process/size_limit",
  SceneLods: "meshes/generate_lods",
  ObjLods: "generate_lods",
  Mono: "force/mono",
} as const;

const ValueKind = { Flag: "flag", Whole: "whole", Fraction: "fraction" } as const;
type Setting =
  | { kind: typeof ValueKind.Flag }
  | { kind: typeof ValueKind.Whole | typeof ValueKind.Fraction; least: number; most: number };
/** A setting's value: what JSON and an `.import` file both hold. */
export type SettingValue = boolean | number;

const FLAG: Setting = { kind: ValueKind.Flag };
const whole = (least: number, most: number): Setting => ({ kind: ValueKind.Whole, least, most });

/** The settings the agent may change, by importer, with the values Godot takes. Nothing else is written. */
export const IMPORT_SETTINGS: Readonly<Record<string, Readonly<Record<string, Setting>>>> = {
  [Importer.Texture]: {
    [ImportKey.Mode]: whole(TextureMode.Lossless, TextureMode.Basis),
    [ImportKey.HighQuality]: FLAG,
    "compress/lossy_quality": { kind: ValueKind.Fraction, least: 0, most: 1 },
    "compress/normal_map": whole(0, 2),
    [ImportKey.Mipmaps]: FLAG,
    "mipmaps/limit": whole(-1, 256),
    [ImportKey.SizeLimit]: whole(0, 16_383),
    "detect_3d/compress_to": whole(0, 2),
  },
  [Importer.Scene]: {
    [ImportKey.SceneLods]: FLAG,
    "meshes/create_shadow_meshes": FLAG,
    "meshes/force_disable_compression": FLAG,
  },
  [Importer.Obj]: {
    [ImportKey.ObjLods]: FLAG,
    generate_shadow_mesh: FLAG,
    force_disable_mesh_compression: FLAG,
  },
  [Importer.Wav]: {
    [ImportKey.Mode]: whole(WavMode.Pcm, WavMode.Qoa),
    [ImportKey.Mono]: FLAG,
    "force/8_bit": FLAG,
    "force/max_rate": FLAG,
    "force/max_rate_hz": whole(11_025, 192_000),
    "edit/trim": FLAG,
    "edit/normalize": FLAG,
  },
};

/** An `.import` file, read. */
export type ImportFile = {
  importer: string;
  uid: string | null;
  /** Whether Godot's last import of it failed (`valid=false`). */
  failed: boolean;
  /** Whether Godot took this picture out of a model itself. */
  fromModel: boolean;
  /** Whether Godot's editor found it used in 3D and compressed it for that. */
  foundIn3d: boolean;
  /** The imported files by variant: "" for a single one, "s3tc", "bptc", "etc2" and "astc" for a texture's. */
  paths: Map<string, string>;
  /** The settings as the file writes them. */
  params: Map<string, string>;
};

type Line = { section: string; key: string; value: string; index: number };
const SECTION = /^\[(\w+)\]$/;
const ENTRY = /^([\w./-]+)=(.*)$/;
const PATH_KEY = /^path(?:\.(\w+))?$/;
const QUOTED = /^"([^"]*)"$/;

/** How many brackets a text leaves open, those inside strings not counted. */
function openBrackets(text: string): number {
  const bare = text.replace(/"(?:[^"\\]|\\.)*"/g, "");
  return (bare.match(/[[{(]/g)?.length ?? 0) - (bare.match(/[\]})]/g)?.length ?? 0);
}

/** The file's `key=value` lines; a value that goes on over more lines is one entry, its lines never read as settings. */
function entriesOf(lines: readonly string[]): Line[] {
  const found: Line[] = [];
  let section = "";
  let open = 0;
  for (const [index, line] of lines.entries()) {
    const last = found.at(-1);
    if (open > 0 && last) {
      last.value += `\n${line}`;
      open += openBrackets(line);
      continue;
    }
    section = SECTION.exec(line.trim())?.[1] ?? section;
    const entry = ENTRY.exec(line);
    if (!entry) continue;
    const [, key = "", value = ""] = entry;
    found.push({ section, key, value, index });
    open = openBrackets(value);
  }
  return found;
}

const splitLines = (text: string) => text.split(/\r?\n/);
const unquoted = (value: string | undefined): string | null => (value ? (QUOTED.exec(value)?.[1] ?? null) : null);

/** An `.import` file's text, read; null when it names no importer. */
export function readImport(text: string): ImportFile | null {
  const entries = entriesOf(splitLines(text));
  const remap = new Map(entries.filter((one) => one.section === "remap").map(({ key, value }) => [key, value]));
  const importer = unquoted(remap.get("importer"));
  if (!importer) return null;
  const paths = new Map<string, string>();
  for (const [key, value] of remap) {
    const variant = PATH_KEY.exec(key);
    const file = unquoted(value);
    if (variant && file) paths.set(variant[1] ?? "", file);
  }
  return {
    importer,
    uid: unquoted(remap.get("uid")),
    failed: remap.get("valid") === "false",
    fromModel: remap.has("generator_parameters"),
    foundIn3d: /"vram_texture": true/.test(remap.get("metadata") ?? ""),
    paths,
    params: new Map(entries.filter((one) => one.section === "params").map(({ key, value }) => [key, value])),
  };
}

/** The value a checked setting takes, or null when it isn't one it may hold. */
export function checkedValue(importer: string, key: string, value: unknown): SettingValue | null {
  const settings = Object.hasOwn(IMPORT_SETTINGS, importer) ? IMPORT_SETTINGS[importer] : undefined;
  const setting = settings && Object.hasOwn(settings, key) ? settings[key] : undefined;
  if (!setting) return null;
  if (setting.kind === ValueKind.Flag) return typeof value === "boolean" ? value : null;
  if (typeof value !== "number" || !(value >= setting.least && value <= setting.most)) return null;
  return setting.kind === ValueKind.Fraction || Number.isInteger(value) ? value : null;
}

/** What a setting may be, in words an error can use; null for one that may not be changed. */
export function allowedWords(importer: string, key: string): string | null {
  const settings = Object.hasOwn(IMPORT_SETTINGS, importer) ? IMPORT_SETTINGS[importer] : undefined;
  const setting = settings && Object.hasOwn(settings, key) ? settings[key] : undefined;
  if (!setting) return null;
  if (setting.kind === ValueKind.Flag) return "true or false";
  return `${setting.kind === ValueKind.Whole ? "a whole number" : "a number"} from ${setting.least} to ${setting.most}`;
}

/** A setting's value now, as JSON holds it; null when the file has no such simple setting. */
export function settingValue(file: ImportFile, key: string): SettingValue | null {
  const raw = file.params.get(key);
  if (raw === "true" || raw === "false") return raw === "true";
  return raw !== undefined && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : null;
}

/** A value as Godot writes it: a fraction keeps its decimal point. */
function written(importer: string, key: string, value: SettingValue): string {
  const fraction = IMPORT_SETTINGS[importer]?.[key]?.kind === ValueKind.Fraction;
  return fraction && Number.isInteger(value) ? `${value}.0` : String(value);
}

/** The file's text with these settings' lines changed and every other byte kept, line endings too. */
export function withSettings(text: string, importer: string, set: ReadonlyMap<string, SettingValue>): string {
  const lines = text.split("\n");
  const entries = entriesOf(lines.map((line) => line.replace(/\r$/, "")));
  for (const { section, key, index } of entries) {
    const value = section === "params" ? set.get(key) : undefined;
    if (value === undefined) continue;
    const ending = lines[index]?.endsWith("\r") ? "\r" : "";
    lines[index] = `${key}=${written(importer, key, value)}${ending}`;
  }
  return lines.join("\n");
}
