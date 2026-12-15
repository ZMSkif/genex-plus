/**
 * The agent's `audit-assets`: which of a project's imported files cost most, and which settings
 * would help. Textures are counted in video memory, models in points, triangles and surfaces, WAV
 * sounds in seconds; files nothing seems to use are listed as "no reference found". It reads the
 * project and runs nothing; `apply-import-settings` (`import-settings.ts`) changes what it suggests.
 */
import path from "node:path";
import {
  type Imported,
  importedBytes,
  isModel,
  type ModelCost,
  modelCost,
  readImported,
  type SoundCost,
  soundCost,
  type TextureCost,
  textureCost,
} from "./asset-measure.ts";
import { type References, references } from "./asset-references.ts";
import { relativeFile } from "./cutout.ts";
import { PROJECT_FILE } from "./game-project.ts";
import { Importer, ImportKey, type SettingValue, settingValue, TextureMode, WavMode } from "./import-file.ts";
import { compressedBytes, type TextureHeader } from "./imported-size.ts";
import { bytesOf, MAX_PROJECT_FILES, projectFiles } from "./project-files.ts";

const RES = "res://";
const IMPORT_SUFFIX = ".import";
const KILOBYTE = 1024;
const MEGABYTE = 1024 * KILOBYTE;
const MAX_PROJECT_FILE_BYTES = 4 * MEGABYTE;
/** How many entries a list holds: the least a call may ask, the usual, the most. */
const TOP = { least: 1, usual: 10, most: 50 } as const;
const MAX_FOLDERS = 12;
const MAX_UNREFERENCED = 40;
const MAX_MENTIONS = 5;
/** Folders are added up to this depth: `res://assets/heroes`. */
const FOLDER_DEPTH = 2;
/** A texture this wide or tall is large: four times the video memory of one half its size. */
const LARGE_SIDE = 2048;
const HALF_LARGE = LARGE_SIDE / 2;
/** Below this a texture's compression hardly matters. */
const SMALL_SIDE = 128;
const HEAVY_TRIANGLES = 50_000;
/** A model of fewer triangles gains nothing from simpler far versions. */
const LOD_TRIANGLES = 2000;
const MANY_SURFACES = 8;
const LONG_SECONDS = 10;
const ETC2_SETTING = "textures/vram_compression/import_etc2_astc";

/** What can be wrong with a file. Never rename a value: answers carry them. */
export const Finding = {
  Uncompressed3d: "uncompressed-3d-texture",
  NoMipmaps3d: "no-mipmaps-3d-texture",
  Large: "large-texture",
  HeavyModel: "heavy-model",
  NoLods: "no-lods",
  ManySurfaces: "many-surfaces",
  UnreadableGltf: "gltf-godot-cannot-read",
  LongWav: "long-wav",
  UncompressedWav: "uncompressed-wav",
  SameChannels: "stereo-same-channels",
  FailedImport: "failed-import",
} as const;
export type Finding = (typeof Finding)[keyof typeof Finding];

const MEANING: Readonly<Record<Finding, string>> = {
  [Finding.Uncompressed3d]:
    "used in 3D but kept lossless, lossy or uncompressed, which the graphics card holds as 4 bytes a pixel: VRAM Compressed (compress/mode 2) is a quarter of that or less (the file in the build can grow a little). Leave pixel art, and anything read pixel by pixel, as it is.",
  [Finding.NoMipmaps3d]:
    "used in 3D without mipmaps: it shimmers in the distance and costs the card more to read. Mipmaps add a third to its memory.",
  [Finding.Large]: `${LARGE_SIDE} pixels or more on a side: half the side is a quarter of the memory. Look at how big it is on screen first. process/size_limit shrinks what is imported, never the picture; don't use it on an atlas or a sprite sheet, whose regions are in pixels.`,
  [Finding.HeavyModel]: `${HEAVY_TRIANGLES} triangles or more: make a simpler model in the tool it came from.`,
  [Finding.NoLods]:
    "imported without simpler versions for the distance (meshes/generate_lods), so every copy draws all its triangles wherever it stands.",
  [Finding.ManySurfaces]: `${MANY_SURFACES} surfaces or more: each is a draw call for every copy on screen. Join its materials.`,
  [Finding.UnreadableGltf]:
    "needs a glTF extension Godot doesn't read (Draco, meshopt and quantized meshes are such): export it again without it.",
  [Finding.LongWav]: `a WAV of ${LONG_SECONDS} seconds or more is held in memory whole: save music and long ambience as Ogg Vorbis, which Godot streams.`,
  [Finding.UncompressedWav]: "imported as PCM: QOA (compress/mode 2) is about a fifth of the size.",
  [Finding.SameChannels]: "stereo, with the same sound in both channels: force/mono halves it and nobody hears it.",
  [Finding.FailedImport]: "Godot couldn't import it: godot__check says why.",
};

const MESSAGE = {
  BadPath: "path is a folder or a file in the Godot project, as res://art or res://art/hero.png.",
  NoPath: (where: string) => `This project has no path ${where}, or Godot ignores it (a hidden folder, a .gdignore).`,
  BadTop: `top is a whole number from ${TOP.least} to ${TOP.most}.`,
  NotImported: "unknown: it isn't imported yet. Call godot__check, which imports, then audit again",
  NoPhoneFormat: `unknown: no phone format is imported (${ETC2_SETTING} is off in project.godot)`,
  NotCounted: "unknown: Genex counts GLB, glTF and OBJ models only, and can't read this one as one",
  NotSound: "unknown: it isn't a WAV Genex can read",
  Desktop: "S3TC, and BPTC for a texture with compress/high_quality",
  Phone: "ETC2, and ASTC for a texture with compress/high_quality",
  NoPhone: `none: rendering/${ETC2_SETTING} is off in project.godot, so a build for a phone, or for a Mac, has no VRAM-compressed textures. Turn it on before such a build.`,
  Use3d: "3d",
  UseOther: "2d or not known",
  Reference:
    'These are "no reference found", not "unused": a script can build a path as it runs (load() of a name it joins), and Genex can\'t follow that. maybeByName counts files whose folder or name a script mentions, and because says where. Ask before anything is deleted, and play the game after.',
  OwnName: "the file's own name",
  SomeScript: "a script or data file",
  AllAtOnce:
    "Video memory is counted from the files Godot imported, as if every texture were loaded at once; a scene loads only its own. measure-performance tells what a scene really holds.",
  Meshes: "Models are counted as their files hold them, each mesh once: a level draws each copy again.",
  Unread: (count: number) => `${count} files were too big or in a form Genex can't search for references.`,
  TooMany: `The project has more than ${MAX_PROJECT_FILES} files: the rest was not looked at, so a reference may be missing.`,
  Summary: (textures: number, videoMb: number, models: number, sounds: number) =>
    `Textures: ${textures}, ${videoMb} MB of video memory if all were loaded. Models: ${models}. WAV sounds: ${sounds}.`,
} as const;

/** What the call asked for, checked: a folder or file of the project ("" for all of it), and its lists' length. */
export type AuditRequest = { where: string; top: number };

type Suggestion = { set: Record<string, SettingValue>; desktopMbAtMost?: number };
type Judged = { findings: Finding[]; suggest: Suggestion | null };
type Texture = Judged & { item: Imported; cost: TextureCost; in3d: boolean };
type Model = Judged & { item: Imported; cost: ModelCost | null };
type Sound = Judged & { item: Imported; cost: SoundCost | null; kept: number | null };

const megabytes = (bytes: number) => Math.round((bytes / MEGABYTE) * 100) / 100;
const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

/** The call's arguments, checked: throws the words that say what to fix. */
export function auditRequest(args: Record<string, unknown>): AuditRequest {
  const top = args.top === undefined || args.top === "" ? TOP.usual : Number(args.top);
  if (!Number.isInteger(top) || top < TOP.least || top > TOP.most) throw new Error(MESSAGE.BadTop);
  const asked = typeof args.path === "string" ? args.path.trim() : "";
  if (!asked || asked === RES) return { where: "", top };
  const where = relativeFile(asked);
  if (where === null) throw new Error(MESSAGE.BadPath);
  return { where, top };
}

const isIn = (where: string, file: string) => where === "" || file === where || file.startsWith(`${where}/`);

/** A texture's settings that help, and the video memory it would take with them. */
function textureSuggestion({ width, height }: TextureHeader, set: Suggestion["set"]): Suggestion | null {
  if (Object.keys(set).length === 0) return null;
  const scale = Math.min(1, HALF_LARGE / Math.max(width, height));
  const fit = ImportKey.SizeLimit in set ? scale : 1;
  return { set, desktopMbAtMost: megabytes(compressedBytes(Math.round(width * fit), Math.round(height * fit))) };
}

/** What is wrong with a texture, and the settings that help. */
function judgeTexture(item: Imported, cost: TextureCost, in3d: boolean): Judged {
  const failed = item.import.failed ? [Finding.FailedImport] : [];
  const header = cost.desktop ?? cost.phone;
  if (!header) return { findings: failed, suggest: null };
  const side = Math.max(header.width, header.height);
  const matters = in3d && side >= SMALL_SIDE;
  const loose = matters && !header.compressed;
  const flat = matters && !header.mipmaps;
  const large = side >= LARGE_SIDE;
  const findings = [
    ...failed,
    ...(loose ? [Finding.Uncompressed3d] : []),
    ...(flat ? [Finding.NoMipmaps3d] : []),
    ...(large ? [Finding.Large] : []),
  ];
  const suggest = textureSuggestion(header, {
    ...(loose ? { [ImportKey.Mode]: TextureMode.Vram } : {}),
    ...(flat ? { [ImportKey.Mipmaps]: true } : {}),
    ...(large && in3d ? { [ImportKey.SizeLimit]: HALF_LARGE } : {}),
  });
  return { findings, suggest };
}

/** What is wrong with a model, and the setting that helps. */
function judgeModel(item: Imported, cost: ModelCost | null): Judged {
  const key = item.import.importer === Importer.Obj ? ImportKey.ObjLods : ImportKey.SceneLods;
  const triangles = cost?.triangles ?? 0;
  const noLods = triangles >= LOD_TRIANGLES && settingValue(item.import, key) === false;
  const findings = [
    ...(item.import.failed ? [Finding.FailedImport] : []),
    ...(cost?.unread.length ? [Finding.UnreadableGltf] : []),
    ...(triangles >= HEAVY_TRIANGLES ? [Finding.HeavyModel] : []),
    ...(noLods ? [Finding.NoLods] : []),
    ...((cost?.surfaces ?? 0) >= MANY_SURFACES ? [Finding.ManySurfaces] : []),
  ];
  return { findings, suggest: noLods ? { set: { [key]: true } } : null };
}

/** What is wrong with a WAV, and the settings that help. */
function judgeSound(item: Imported, cost: SoundCost | null): Judged {
  const raw = settingValue(item.import, ImportKey.Mode) === WavMode.Pcm;
  const same = cost?.sameChannels === true && settingValue(item.import, ImportKey.Mono) !== true;
  const findings = [
    ...(item.import.failed ? [Finding.FailedImport] : []),
    ...((cost?.seconds ?? 0) >= LONG_SECONDS ? [Finding.LongWav] : []),
    ...(raw ? [Finding.UncompressedWav] : []),
    ...(same ? [Finding.SameChannels] : []),
  ];
  const set = { ...(raw ? { [ImportKey.Mode]: WavMode.Qoa } : {}), ...(same ? { [ImportKey.Mono]: true } : {}) };
  return { findings, suggest: Object.keys(set).length ? { set } : null };
}

/** Every file with an `.import`, read. */
async function importedFiles(project: string, files: readonly string[]): Promise<Imported[]> {
  const found: Imported[] = [];
  for (const file of files) {
    if (!file.endsWith(IMPORT_SUFFIX)) continue;
    const item = await readImported(project, file.slice(0, -IMPORT_SUFFIX.length));
    if (item) found.push(item);
  }
  return found;
}

/** Whether a texture is a 3D material's, a model's own picture, or one Godot's editor found in 3D. */
const usedIn3d = (item: Imported, found: References) =>
  found.in3d.has(item.file) || item.import.fromModel || item.import.foundIn3d;

/** A worst-first list cut to the call's length, as the answer shows it. */
function shown<T>(all: readonly T[], top: number, view: (one: T) => Record<string, unknown>) {
  return { worst: all.slice(0, top).map(view), more: Math.max(0, all.length - top) };
}

const videoOf = ({ cost }: Texture) => (cost.desktop ?? cost.phone)?.videoBytes ?? 0;

/** The video memory a texture's suggested settings would free, in bytes as imported now for a computer. */
const savingOf = (one: Texture) =>
  Math.max(0, videoOf(one) - (one.suggest?.desktopMbAtMost ?? Number.POSITIVE_INFINITY) * MEGABYTE);

/** What every entry says: what is wrong, what helps, and the stamp `apply-import-settings` asks for. */
const verdictOf = (one: Judged & { item: Imported }) => ({
  findings: one.findings,
  ...(one.suggest ? { suggest: one.suggest } : {}),
  stamp: one.item.stamp,
});

function textureEntry(one: Texture, phoneFormats: boolean) {
  const { desktop, phone } = one.cost;
  const header = desktop ?? phone;
  const noPhone = phoneFormats || !header ? MESSAGE.NotImported : MESSAGE.NoPhoneFormat;
  return {
    file: `${RES}${one.item.file}`,
    ...(header ? { size: `${header.width}x${header.height}`, mipmaps: header.mipmaps } : {}),
    use: one.in3d ? MESSAGE.Use3d : MESSAGE.UseOther,
    desktopMb: desktop ? megabytes(desktop.videoBytes) : MESSAGE.NotImported,
    mobileMb: phone ? megabytes(phone.videoBytes) : noPhone,
    ...verdictOf(one),
  };
}

/** A texture a setting would make smaller: what it takes now, what to set, and what it would take. */
const savingEntry = (one: Texture) => ({
  file: `${RES}${one.item.file}`,
  desktopMb: megabytes(videoOf(one)),
  suggest: one.suggest,
  stamp: one.item.stamp,
});

const modelEntry = (one: Model) => ({
  file: `${RES}${one.item.file}`,
  vertices: one.cost?.vertices ?? MESSAGE.NotCounted,
  triangles: one.cost?.triangles ?? MESSAGE.NotCounted,
  surfaces: one.cost?.surfaces ?? MESSAGE.NotCounted,
  ...(one.cost?.unread.length ? { needs: one.cost.unread } : {}),
  ...verdictOf(one),
});

const soundEntry = (one: Sound) => ({
  file: `${RES}${one.item.file}`,
  seconds: one.cost?.seconds ?? MESSAGE.NotSound,
  channels: one.cost?.channels ?? MESSAGE.NotSound,
  importedKb: one.kept === null ? MESSAGE.NotImported : Math.round(one.kept / KILOBYTE),
  ...verdictOf(one),
});

/** Textures' video memory and every file's imported size, added up by folder, the costliest first. */
function folderTotals(textures: readonly Texture[], kept: ReadonlyMap<string, number>) {
  const video = new Map(textures.map((one) => [one.item.file, one.cost.desktop?.videoBytes ?? 0]));
  const folders = new Map<string, { files: number; video: number; kept: number }>();
  for (const [file, bytes] of kept) {
    const folder = path.posix.dirname(file).split("/").slice(0, FOLDER_DEPTH).join("/");
    const before = folders.get(folder) ?? { files: 0, video: 0, kept: 0 };
    folders.set(folder, {
      files: before.files + 1,
      video: before.video + (video.get(file) ?? 0),
      kept: before.kept + bytes,
    });
  }
  return [...folders]
    .sort(([, a], [, b]) => b.video - a.video || b.kept - a.kept)
    .slice(0, MAX_FOLDERS)
    .map(([folder, one]) => ({
      folder: `${RES}${folder === "." ? "" : folder}`,
      files: one.files,
      videoMb: megabytes(one.video),
      importedMb: megabytes(one.kept),
    }));
}

/** The mentions that keep the most files from being told unused, and where each is said. */
function mentions(found: References, maybe: readonly Imported[]) {
  const reasons = new Map<string, { mentioned: string; in: string; files: number }>();
  for (const { file } of maybe) {
    const why = found.maybe(file);
    if (!why) continue;
    const said =
      "start" in why
        ? { mentioned: `${RES}${why.start}`, in: `${RES}${why.in}` }
        : { mentioned: MESSAGE.OwnName, in: MESSAGE.SomeScript };
    reasons.set(said.mentioned, { ...said, files: (reasons.get(said.mentioned)?.files ?? 0) + 1 });
  }
  return [...reasons.values()].sort((a, b) => b.files - a.files).slice(0, MAX_MENTIONS);
}

/** Imported files nothing names; a model's own pictures are the model's. */
function unreferenced(items: readonly Imported[], found: References) {
  const unnamed = items.filter((item) => !found.named.has(item.file) && !item.import.fromModel);
  const maybe = unnamed.filter((item) => found.maybe(item.file));
  const lost = unnamed.filter((item) => !found.maybe(item.file));
  return {
    files: lost.slice(0, MAX_UNREFERENCED).map((item) => `${RES}${item.file}`),
    count: lost.length,
    sourceMb: megabytes(total(lost.map((item) => item.sourceBytes))),
    maybeByName: maybe.length,
    ...(maybe.length ? { because: mentions(found, maybe) } : {}),
    note: MESSAGE.Reference,
  };
}

/** How many files have each finding, and what it means. */
function findingTotals(all: readonly Judged[]): Record<string, { count: number; meaning: string }> {
  const counts = new Map<Finding, number>();
  for (const { findings } of all) for (const one of findings) counts.set(one, (counts.get(one) ?? 0) + 1);
  return Object.fromEntries([...counts].map(([one, count]) => [one, { count, meaning: MEANING[one] }]));
}

/** Whether project.godot asks for the phone formats. */
async function hasPhoneFormats(project: string): Promise<boolean> {
  const text = (await bytesOf(project, PROJECT_FILE, MAX_PROJECT_FILE_BYTES))?.toString("utf8") ?? "";
  return text.split(/\r?\n/).some((line) => line.trim() === `${ETC2_SETTING}=true`);
}

/** The items of each kind, the costliest first, each with what is wrong with it. */
async function costs(project: string, items: readonly Imported[], found: References) {
  const textures: Texture[] = [];
  const models: Model[] = [];
  const sounds: Sound[] = [];
  const kept = new Map<string, number>();
  for (const item of items) {
    const { importer } = item.import;
    const bytes = await importedBytes(project, item.import);
    kept.set(item.file, bytes ?? 0);
    if (importer === Importer.Texture) {
      const cost = await textureCost(project, item.import);
      const in3d = usedIn3d(item, found);
      textures.push({ item, cost, in3d, ...judgeTexture(item, cost, in3d) });
    }
    if (isModel(importer)) {
      const cost = await modelCost(project, item.file);
      models.push({ item, cost, ...judgeModel(item, cost) });
    }
    if (importer === Importer.Wav) {
      const cost = await soundCost(project, item.file);
      sounds.push({ item, cost, kept: bytes, ...judgeSound(item, cost) });
    }
  }
  textures.sort((a, b) => videoOf(b) - videoOf(a));
  models.sort((a, b) => (b.cost?.triangles ?? 0) - (a.cost?.triangles ?? 0));
  sounds.sort((a, b) => (b.cost?.seconds ?? 0) - (a.cost?.seconds ?? 0));
  return { textures, models, sounds, kept };
}

type Costs = Awaited<ReturnType<typeof costs>>;

/** The audited files added up. */
function totalsOf({ textures, models, sounds, kept }: Costs) {
  return {
    textures: {
      count: textures.length,
      desktopMb: megabytes(total(textures.map((one) => one.cost.desktop?.videoBytes ?? 0))),
      mobileMb: megabytes(total(textures.map((one) => one.cost.phone?.videoBytes ?? 0))),
      in3d: textures.filter((one) => one.in3d).length,
      notImported: textures.filter((one) => !one.cost.desktop && !one.cost.phone).length,
    },
    models: {
      count: models.length,
      vertices: total(models.map((one) => one.cost?.vertices ?? 0)),
      triangles: total(models.map((one) => one.cost?.triangles ?? 0)),
      notCounted: models.filter((one) => !one.cost).length,
    },
    wavSounds: { count: sounds.length, importedMb: megabytes(total(sounds.map((one) => one.kept ?? 0))) },
    importedMb: megabytes(total([...kept.values()])),
  };
}

/** The audit: reads the project and answers what costs most. */
export async function auditAssets(project: string, request: AuditRequest) {
  const { files, more } = await projectFiles(project);
  if (!files.some((file) => isIn(request.where, file))) throw new Error(MESSAGE.NoPath(`${RES}${request.where}`));
  const all = await importedFiles(project, files);
  const uids = new Map(all.flatMap((item) => (item.import.uid ? [[item.import.uid, item.file] as const] : [])));
  const found = await references(project, files, uids);
  const items = all.filter((item) => isIn(request.where, item.file));
  const cost = await costs(project, items, found);
  const { textures, models, sounds } = cost;
  const phoneFormats = await hasPhoneFormats(project);
  const totals = totalsOf(cost);
  const saving = textures.filter((one) => savingOf(one) > 0).sort((a, b) => savingOf(b) - savingOf(a));
  return {
    where: `${RES}${request.where}`,
    textureFormats: { desktop: MESSAGE.Desktop, mobile: phoneFormats ? MESSAGE.Phone : MESSAGE.NoPhone },
    totals,
    findings: findingTotals([...textures, ...models, ...sounds]),
    textures: shown(textures, request.top, (one) => textureEntry(one, phoneFormats)),
    savings: {
      desktopMb: megabytes(total(saving.map(savingOf))),
      ...shown(saving, request.top, savingEntry),
    },
    models: shown(models, request.top, modelEntry),
    sounds: shown(sounds, request.top, soundEntry),
    folders: folderTotals(textures, cost.kept),
    noReference: unreferenced(items, found),
    notes: [
      MESSAGE.AllAtOnce,
      MESSAGE.Meshes,
      ...(found.unread.length ? [MESSAGE.Unread(found.unread.length)] : []),
      ...(more ? [MESSAGE.TooMany] : []),
    ],
    summary: MESSAGE.Summary(textures.length, totals.textures.desktopMb, models.length, sounds.length),
  };
}
