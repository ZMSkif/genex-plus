/**
 * Pictures an engine's own image tool makes land in a folder of the CLI's own, which the session's
 * brief keeps it out of: Codex saves into `$CODEX_HOME/generated_images/<thread>/<call>.png`,
 * Antigravity into `<app data>/brain/<session>/<name>_<ms>.jpg`. The studio brings each finished
 * one into the folder the session works in, under `assets/<engine>/<uuid>/`, where the game and
 * the Assets tab find it, and shows it in the chat as a GenerateImage call.
 *
 * Only a regular file inside that folder, reached by real path, a whole picture by its own bytes
 * and within a size cap, is copied; anything else is left where it is.
 */
import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import type { EngineId } from "../../shared/providers.ts";
import { createFileInDir, ensureDirBelow } from "../fsx.ts";
import { isInside } from "../paths.ts";
import { type DelegateEvent, DelegateEventType } from "./types.ts";

/** The folder under the session's own where brought pictures land: `assets/<engine>/<uuid>/<name>`. */
const ASSETS = "assets";
/** The largest picture brought in. */
const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
/** A picture's file name as the CLIs save it: plain, with a picture's extension. */
const PICTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.(png|jpe?g|webp)$/i;
/** The tool name a brought picture shows under in the chat, the file it landed in as its input. */
const IMAGE_TOOL = "GenerateImage";

/** How far from its end a whole file's closing mark may sit (padding some writers add). */
const TAIL_BYTES = 32;

/**
 * Whether `bytes` are a whole PNG, JPEG or WebP: a picture's own opening, and its closing mark (a
 * PNG's IEND, a JPEG's end of image, a WebP's full RIFF length). A file still being written has
 * no closing yet, so it is left for a later look.
 */
function isWholePicture(bytes: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  const tail = bytes.subarray(Math.max(0, bytes.length - TAIL_BYTES));
  const png = bytes[0] === 0x89 && ascii(1, 4) === "PNG" && String.fromCharCode(...tail).includes("IEND");
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && endsJpeg(tail);
  const riffLength = bytes.length >= 12 ? new DataView(bytes.buffer, bytes.byteOffset).getUint32(4, true) : -1;
  const webp = ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP" && riffLength + 8 <= bytes.length;
  return png || jpeg || webp;
}

/** Whether a JPEG's end-of-image mark (FF D9) is in `tail`. */
function endsJpeg(tail: Uint8Array): boolean {
  for (let i = tail.length - 2; i >= 0; i--) if (tail[i] === 0xff && tail[i + 1] === 0xd9) return true;
  return false;
}

/**
 * Brings the picture at `file`, which must sit inside `from`, into `cwd` under
 * `assets/<engine>/<uuid>/`: where it landed, relative to `cwd` (posix), or null when it was not brought.
 */
export async function bringPicture(file: unknown, from: string, cwd: string, engine: EngineId): Promise<string | null> {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  const name = path.basename(file);
  if (!PICTURE_NAME.test(name)) return null;
  try {
    const root = await realpath(from);
    const real = await realpath(file);
    if (!isInside(root, real) || real === root) return null;
    const info = await lstat(real);
    if (!info.isFile() || info.size > IMAGE_MAX_BYTES) return null;
    const bytes = await readFile(real);
    if (!isWholePicture(bytes)) return null;
    const id = randomUUID();
    const folder = await ensureDirBelow(cwd, [ASSETS, engine, id]);
    await createFileInDir(folder, name, bytes);
    return [ASSETS, engine, id, name].join("/");
  } catch {
    return null;
  }
}

/** The pictures directly in `dir` changed at or after `since` (ms), as absolute paths; none when it cannot be read. */
export async function picturesSince(dir: string, since: number): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !PICTURE_NAME.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    const info = await lstat(file).catch(() => null);
    if (info && info.mtimeMs >= since) found.push(file);
  }
  return found.sort();
}

/** A brought picture as the chat shows it: a GenerateImage call naming where it landed, and its result. */
export function pictureEvents(landed: string): DelegateEvent[] {
  const id = `image-${landed}`;
  return [
    {
      type: DelegateEventType.Assistant,
      payload: { role: "assistant", parts: [{ type: "tool_use", name: IMAGE_TOOL, id, input: landed }] },
    },
    {
      type: DelegateEventType.User,
      payload: { role: "user", parts: [{ type: "tool_result", tool_use_id: id, is_error: false, content: landed }] },
    },
  ];
}
