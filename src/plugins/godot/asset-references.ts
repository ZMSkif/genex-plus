/**
 * Where a project's files name each other: every `res://` and `uid://` in its scenes, resources,
 * scripts, shaders, data and settings, the binary ones too, and which textures a 3D material, a
 * spatial shader or a sprite in space uses. A name a script builds as it runs can't be read, so a
 * file is only ever "no reference found": one whose folder or name a script mentions is set apart.
 */
import path from "node:path";
import zlib from "node:zlib";
import { readImport } from "./import-file.ts";
import { bytesOf } from "./project-files.ts";

const RES = "res://";
/** Files read as text for what they name, and the binary resources searched for the same. */
const TEXT_FILES: ReadonlySet<string> = new Set(
  ".tscn .tres .gd .cs .gdshader .gdshaderinc .cfg .json .csv .txt .godot .gdextension .import .gltf .theme".split(" "),
);
const BINARY_FILES: ReadonlySet<string> = new Set([".scn", ".res"]);
/** Files whose words may be a part of a name a script builds. */
const WORD_FILES: ReadonlySet<string> = new Set([".gd", ".cs", ".json", ".csv", ".cfg", ".txt", ".tres", ".tscn"]);
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 64 * 1024 * 1024;
const ZSTD = 2;
const MENTION = /(?:res|uid):\/\/[^"'`\r\n\0]*/g;
/** Where a name a script fills in starts: `%s`, `{name}`. */
const FILLED_IN = /[%{]/;
/** GDScript's strings, the long ones first, and its comments. */
const STRING_OR_COMMENT = /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|#[^\n]*/g;
const WORD = /[\p{L}\p{N}_-]+/gu;
const RESOURCE_LINE = /^\[(ext_resource|sub_resource|resource|node)\b(.*)\]\s*$/;
const USES = /^([\w/]+) = (?:Ext|Sub)Resource\("([^"]+)"\)/;
const SHADER_CODE = /^code = "shader_type (\w+)/;
const SPATIAL = /^\s*shader_type\s+spatial\b/m;
/** Resource and node types that draw their textures in 3D. */
const TYPES_3D: ReadonlySet<string> = new Set(["StandardMaterial3D", "ORMMaterial3D", "Sprite3D", "Decal"]);
const SHADER_MATERIAL = "ShaderMaterial";
const SHADER_KEY = "shader";
/** The kind of a part that names another file. */
const EXTERNAL = "ext_resource";

/** What a script or data file says that a file's path could be built from, and where it says it. */
export type Mentioned = { start: string; in: string } | { word: string };

/** What the project's files name. */
export type References = {
  /** Files named by path or uid, relative to the project. */
  named: ReadonlySet<string>;
  /** Textures a 3D thing uses. */
  in3d: ReadonlySet<string>;
  /** Why a script may load a file by a name it builds: the start of its path, or its own name, is mentioned. */
  maybe: (file: string) => Mentioned | null;
  /** Files that could not be searched: too big, or a form Genex can't read. */
  unread: string[];
};

/** Collected while the files are read. */
type Found = {
  files: ReadonlySet<string>;
  byUid: ReadonlyMap<string, string>;
  named: Set<string>;
  /** The start of names a script fills in, and the first file that says it. */
  prefixes: Map<string, string>;
  words: Set<string>;
  in3d: Set<string>;
  spatial: Set<string>;
  shaded: Array<{ shader: string; textures: string[] }>;
};

/** A compressed binary resource's bytes unpacked (Godot's `RSCC`), or null when it can't be. */
function unpacked(bytes: Buffer): Buffer | null {
  if (bytes.length < 20 || bytes.readUInt32LE(4) !== ZSTD) return null;
  const block = bytes.readUInt32LE(8);
  const total = bytes.readUInt32LE(12);
  if (block === 0 || total > MAX_UNPACKED_BYTES || typeof zlib.zstdDecompressSync !== "function") return null;
  const blocks = Math.floor(total / block) + 1;
  const parts: Buffer[] = [];
  let at = 16 + blocks * 4;
  if (at > bytes.length) return null;
  try {
    for (let index = 0; index < blocks; index++) {
      const length = bytes.readUInt32LE(16 + index * 4);
      if (length > 0) parts.push(zlib.zstdDecompressSync(bytes.subarray(at, at + length), { maxOutputLength: block }));
      at += length;
    }
    return Buffer.concat(parts);
  } catch {
    return null;
  }
}

/** A script without its comments, which load nothing; a `#` inside a string stays. */
const withoutComments = (script: string) => script.replace(STRING_OR_COMMENT, (part) => (part[0] === "#" ? "" : part));

/** The text to search in a file, or null when it can't be read. */
function searchable(file: string, bytes: Buffer): string | null {
  const extension = path.posix.extname(file).toLowerCase();
  // An import file names its own source and result: only its settings name others.
  if (extension === ".import") return [...(readImport(bytes.toString("utf8"))?.params.values() ?? [])].join("\n");
  if (extension === ".gd") return withoutComments(bytes.toString("utf8"));
  if (!BINARY_FILES.has(extension)) return bytes.toString("utf8");
  const plain = bytes.toString("latin1", 0, 4) === "RSCC" ? unpacked(bytes) : bytes;
  return plain?.toString("utf8") ?? null;
}

/** The file a `res://` or `uid://` names, or null when the project has no such file. */
function fileNamed(found: Found, mention: string): string | null {
  const bare = mention.split("::")[0] ?? "";
  if (bare.startsWith("uid://")) return found.byUid.get(/^uid:\/\/\w+/.exec(bare)?.[0] ?? "") ?? null;
  const relative = bare.slice(RES.length);
  if (found.files.has(relative)) return relative;
  // Unquoted, as in a CSV: the name ends at the first mark that can't be in it.
  const short = relative.split(/[\s,;)\]}]/)[0] ?? "";
  return found.files.has(short) ? short : null;
}

/** Every mention in a text: a file by name, or the start of names a script fills in. */
function takeMentions(found: Found, from: string, text: string): void {
  for (const [mention] of text.matchAll(MENTION)) {
    const file = fileNamed(found, mention);
    if (file) found.named.add(file);
    const start = mention.startsWith(RES) ? (mention.slice(RES.length).split(FILLED_IN)[0] ?? "") : "";
    if (!file && start && !found.prefixes.has(start)) found.prefixes.set(start, from);
  }
}

const attribute = (line: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(line)?.[1] ?? null;

/** One `[…]` part of a text scene or resource: what it is, and the files and parts its properties use. */
type Part = {
  kind: string;
  type: string;
  id: string;
  head: string;
  uses: Array<[key: string, id: string]>;
  spatial: boolean;
};

/** A part from its heading; a `[resource]` is of the type its file's first line names. */
function newPart(kind: string, head: string, fileType: string): Part {
  const type = attribute(head, "type") ?? (kind === "resource" ? fileType : "");
  return { kind, type, id: attribute(head, "id") ?? "", head, uses: [], spatial: false };
}

/** A property's line: what it uses, or the shader code a shader part holds. */
function takeLine(part: Part | undefined, line: string): void {
  if (!part) return;
  const [, key, used] = USES.exec(line) ?? [];
  if (key && used) part.uses.push([key, used]);
  if (SHADER_CODE.exec(line)?.[1] === "spatial") part.spatial = true;
}

/** A text scene's or resource's parts, in order. */
function partsOf(text: string): Part[] {
  const parts: Part[] = [];
  const lines = text.split(/\r?\n/);
  const fileType = attribute(lines[0] ?? "", "type") ?? "";
  for (const line of lines) {
    const [, kind, head = ""] = RESOURCE_LINE.exec(line) ?? [];
    if (kind) parts.push(newPart(kind, head, fileType));
    else takeLine(parts.at(-1), line);
  }
  return parts;
}

/** The files a scene's parts name, by the id its other parts use. */
function externalFiles(found: Found, parts: readonly Part[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const { kind, head, id } of parts) {
    if (kind !== EXTERNAL) continue;
    const named = [attribute(head, "uid"), attribute(head, "path")].flatMap((name) => name ?? []);
    const file = named.map((name) => fileNamed(found, name)).find((one) => one !== null);
    if (file) files.set(id, file);
  }
  return files;
}

/** The textures a text scene's or resource's 3D materials and nodes use. */
function take3d(found: Found, text: string): void {
  const parts = partsOf(text);
  const files = externalFiles(found, parts);
  const spatial = new Set(parts.filter((part) => part.spatial).map((part) => part.id));
  for (const { type, uses } of parts) {
    const textures = uses.filter(([key]) => key !== SHADER_KEY).flatMap(([, id]) => files.get(id) ?? []);
    const shader = uses.find(([key]) => key === SHADER_KEY)?.[1] ?? "";
    const shaded = type === SHADER_MATERIAL;
    if (TYPES_3D.has(type) || (shaded && spatial.has(shader))) for (const texture of textures) found.in3d.add(texture);
    if (shaded) found.shaded.push({ shader: files.get(shader) ?? "", textures });
  }
}

/** One file's words, mentions and 3D uses. */
function takeFile(found: Found, file: string, text: string): void {
  const extension = path.posix.extname(file).toLowerCase();
  takeMentions(found, file, text);
  if (WORD_FILES.has(extension)) for (const [word] of text.matchAll(WORD)) found.words.add(word);
  if (extension === ".tscn" || extension === ".tres") take3d(found, text);
  if (extension === ".gdshader" && SPATIAL.test(text)) found.spatial.add(file);
}

/** Why a script may build this file's name: it starts as a mention does, or its name's words are all in the scripts. */
function maybeNamed(found: Found, file: string): Mentioned | null {
  for (const [start, from] of found.prefixes) if (file.startsWith(start)) return { start, in: from };
  const stem = path.posix.basename(file, path.posix.extname(file));
  const words = stem.match(WORD) ?? [];
  return words.length > 0 && words.every((word) => found.words.has(word)) ? { word: stem } : null;
}

/** Reads every file that can name others. `uids` is each imported file's uid. */
export async function references(
  project: string,
  files: readonly string[],
  uids: ReadonlyMap<string, string>,
): Promise<References> {
  const found: Found = {
    files: new Set(files),
    byUid: uids,
    named: new Set(),
    prefixes: new Map(),
    words: new Set(),
    in3d: new Set(),
    spatial: new Set(),
    shaded: [],
  };
  const unread: string[] = [];
  for (const file of files) {
    const extension = path.posix.extname(file).toLowerCase();
    if (!TEXT_FILES.has(extension) && !BINARY_FILES.has(extension)) continue;
    const bytes = await bytesOf(project, file, MAX_READ_BYTES);
    const text = bytes && searchable(file, bytes);
    if (text === null) unread.push(file);
    else takeFile(found, file, text);
  }
  for (const { shader, textures } of found.shaded)
    if (found.spatial.has(shader)) for (const texture of textures) found.in3d.add(texture);
  return { named: found.named, in3d: found.in3d, maybe: (file) => maybeNamed(found, file), unread };
}
