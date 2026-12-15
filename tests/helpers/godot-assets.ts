/**
 * Godot's imported files in small, for tests without a Godot: an `.import` file's text, the header
 * of an imported texture (`.ctex`), a glTF binary model with nothing but counts, and a WAV sound.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** Godot's `Image.Format` numbers the fixtures use. */
export const ImageFormat = { Rgb8: 4, Rgba8: 5, Dxt5: 19, Etc2Rgba8: 31 } as const;
const HAS_MIPMAPS = 1 << 23;
const CTEX_HEADER_BYTES = 52;

/** An imported texture's header, as Godot 4 writes it. */
export function ctex(width: number, height: number, format: number, mipmaps = false): Buffer {
  const bytes = Buffer.alloc(CTEX_HEADER_BYTES);
  bytes.write("GST2", 0, "latin1");
  bytes.writeUInt32LE(1, 4);
  bytes.writeUInt32LE(width, 8);
  bytes.writeUInt32LE(height, 12);
  bytes.writeUInt32LE(mipmaps ? HAS_MIPMAPS : 0, 16);
  bytes.writeUInt16LE(width, 40);
  bytes.writeUInt16LE(height, 42);
  bytes.writeUInt32LE(mipmaps ? 10 : 0, 44);
  bytes.writeUInt32LE(format, 48);
  return bytes;
}

/** An `.import` file's text: what it imports, where to, and its settings in the order given. */
export function importText(asked: {
  importer: string;
  source: string;
  uid?: string;
  paths?: Record<string, string>;
  remap?: string[];
  params: string[];
}): string {
  const paths = Object.entries(asked.paths ?? {}).map(([variant, file]) => `path${variant}="${file}"`);
  return [
    "[remap]",
    "",
    `importer="${asked.importer}"`,
    `uid="${asked.uid ?? "uid://none"}"`,
    ...paths,
    ...(asked.remap ?? []),
    "",
    "[deps]",
    "",
    `source_file="${asked.source}"`,
    "",
    "[params]",
    "",
    ...asked.params,
    "",
  ].join("\n");
}

/** A texture's settings as Godot writes them, the ones named here changed. */
export const textureParams = (changed: Record<string, string> = {}): string[] =>
  Object.entries({
    "compress/mode": "0",
    "compress/high_quality": "false",
    "compress/lossy_quality": "0.7",
    "compress/normal_map": "0",
    "mipmaps/generate": "false",
    "mipmaps/limit": "-1",
    "roughness/src_normal": '""',
    "process/size_limit": "0",
    "detect_3d/compress_to": "1",
    ...changed,
  }).map(([key, value]) => `${key}=${value}`);

/** A glTF binary whose one mesh has `surfaces` parts of `vertices` points and `triangles` each. */
export function glb(asked: { vertices: number; triangles: number; surfaces?: number; required?: string[] }): Buffer {
  const primitive = { attributes: { POSITION: 0 }, indices: 1 };
  const json = JSON.stringify({
    asset: { version: "2.0" },
    ...(asked.required ? { extensionsRequired: asked.required } : {}),
    accessors: [{ count: asked.vertices }, { count: asked.triangles * 3 }],
    meshes: [{ primitives: Array.from({ length: asked.surfaces ?? 1 }, () => primitive) }],
  });
  const body = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4, " "));
  const head = Buffer.alloc(20);
  for (const [index, value] of [0x46546c67, 2, body.length + 20, body.length, 0x4e4f534a].entries())
    head.writeUInt32LE(value, index * 4);
  return Buffer.concat([head, body]);
}

/** A 16-bit WAV of `seconds`: each channel its own tone, or the same one in both. */
export function wav(seconds: number, channels: 1 | 2, same = false, rate = 8000): Buffer {
  const frames = Math.round(seconds * rate);
  const data = Buffer.alloc(frames * channels * 2);
  for (let frame = 0; frame < frames; frame++)
    for (let channel = 0; channel < channels; channel++)
      data.writeInt16LE((frame % 100) * (same ? 1 : channel + 1), (frame * channels + channel) * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * channels * 2, 28);
  head.writeUInt16LE(channels * 2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** Writes files into a project, their folders made. */
export async function put(project: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [file, data] of Object.entries(files)) {
    const full = path.join(project, ...file.split("/"));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, data);
  }
}

/** A texture in a project: its picture (any bytes: nothing reads them), its `.import` and its imported file. */
export async function putTexture(
  project: string,
  file: string,
  asked: {
    width: number;
    height?: number;
    format?: number;
    mipmaps?: boolean;
    params?: Record<string, string>;
    remap?: string[];
    uid?: string;
  },
): Promise<void> {
  const imported = `.godot/imported/${path.basename(file)}-0123456789abcdef0123456789abcdef.ctex`;
  await put(project, {
    [file]: `picture ${file}`,
    [`${file}.import`]: importText({
      importer: "texture",
      source: `res://${file}`,
      ...(asked.uid ? { uid: asked.uid } : {}),
      paths: { "": `res://${imported}` },
      remap: asked.remap,
      params: textureParams(asked.params),
    }),
    [imported]: ctex(asked.width, asked.height ?? asked.width, asked.format ?? ImageFormat.Rgba8, asked.mipmaps),
  });
}
