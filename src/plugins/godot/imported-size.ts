/**
 * What an imported texture costs in video memory, from the file Godot made of it (`.ctex`): its
 * header names the size, the pixel format and whether it has mipmaps, and a graphics card keeps
 * exactly that, so the number is counted, not guessed. A Basis Universal texture is turned into the
 * card's own format as it loads; its number is the usual one.
 */

/** How much of a `.ctex` is read: its header and the first picture's. */
export const TEXTURE_HEADER_BYTES = 52;
const MAGIC = "GST2";
const HAS_MIPMAPS = 1 << 23;
const BASIS = 3;
const BLOCK = 4;
const WIDE_BLOCK = 8;
const BLOCK_16 = 16;
const BLOCK_8 = 8;

/** Bytes a pixel, for Godot's `Image.Format` numbers that aren't compressed; a card keeps RGB as RGBA. */
const PIXEL_BYTES: Readonly<Record<number, number>> = {
  0: 1, // L8
  1: 2, // LA8
  2: 1, // R8
  3: 2, // RG8
  4: 4, // RGB8
  5: 4, // RGBA8
  6: 2, // RGBA4444
  7: 2, // RGB565
  8: 4, // RF
  9: 8, // RGF
  10: 16, // RGBF
  11: 16, // RGBAF
  12: 2, // RH
  13: 4, // RGH
  14: 8, // RGBH
  15: 8, // RGBAH
  16: 4, // RGBE9995
};
/** The compressed formats whose 4x4 block is 8 bytes: DXT1, RGTC R, ETC, EAC R11, ETC2 RGB and RGB with one bit of alpha. */
const SMALL_BLOCKS: ReadonlySet<number> = new Set([17, 20, 25, 26, 27, 30, 32]);
const ASTC_8X8: ReadonlySet<number> = new Set([37, 38]);
/** The last compressed format's number in Godot 4.7; the plain 16-bit ones follow. */
const LAST_COMPRESSED = 38;
const FIRST_COMPRESSED = 17;

/** An imported texture, as its header tells it. */
export type TextureHeader = {
  width: number;
  height: number;
  mipmaps: boolean;
  compressed: boolean;
  videoBytes: number;
};

/** One picture's bytes in a format, or null for a format this doesn't know. */
function pictureBytes(width: number, height: number, format: number): number | null {
  const blocks = (side: number) => Math.ceil(width / side) * Math.ceil(height / side);
  if (ASTC_8X8.has(format)) return blocks(WIDE_BLOCK) * BLOCK_16;
  if (format >= FIRST_COMPRESSED && format <= LAST_COMPRESSED)
    return blocks(BLOCK) * (SMALL_BLOCKS.has(format) ? BLOCK_8 : BLOCK_16);
  const pixel = PIXEL_BYTES[format];
  return pixel === undefined ? null : width * height * pixel;
}

/** A picture's video memory, its halves down to one pixel with it when it has mipmaps. */
function withMipmaps(width: number, height: number, format: number, mipmaps: boolean): number | null {
  const first = pictureBytes(width, height, format);
  if (first === null || !mipmaps) return first;
  let total = first;
  for (let [w, h] = [width, height]; w > 1 || h > 1; ) {
    [w, h] = [Math.max(1, w >> 1), Math.max(1, h >> 1)];
    total += pictureBytes(w, h, format) ?? 0;
  }
  return total;
}

/** A compressed texture's usual video memory at a size: 16 bytes a block, with mipmaps. */
export const compressedBytes = (width: number, height: number): number => withMipmaps(width, height, 19, true) ?? 0;

/** An imported texture's header, read; null when it isn't one this can count. */
export function readTextureHeader(bytes: Buffer): TextureHeader | null {
  if (bytes.length < TEXTURE_HEADER_BYTES || bytes.toString("latin1", 0, 4) !== MAGIC) return null;
  const mipmaps = (bytes.readUInt32LE(16) & HAS_MIPMAPS) !== 0;
  const basis = bytes.readUInt32LE(36) === BASIS;
  const width = bytes.readUInt16LE(40);
  const height = bytes.readUInt16LE(42);
  const said = bytes.readUInt32LE(48);
  const format = basis ? 22 : said;
  const videoBytes = width > 0 && height > 0 ? withMipmaps(width, height, format, mipmaps) : null;
  if (videoBytes === null) return null;
  return { width, height, mipmaps, compressed: format >= FIRST_COMPRESSED && format <= LAST_COMPRESSED, videoBytes };
}
