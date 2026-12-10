/**
 * Pictures Codex makes with its own image tool land in its sign-in home
 * (`$CODEX_HOME/generated_images/<thread>/<call>.png`), a folder the session's brief keeps it out
 * of. The studio brings each finished one into the folder the session works in, under
 * `assets/codex/<uuid>/`, where the game and the Assets tab find it.
 *
 * Only a regular file inside that home's `generated_images`, reached by real path, with a picture's
 * own bytes and within a size cap, is copied; anything else is left where it is.
 */
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createFileInDir, ensureDirBelow } from "../fsx.ts";
import { EngineId } from "../../shared/providers.ts";
import { isInside } from "../paths.ts";

/** The folder under a Codex home its image tool saves into. */
const GENERATED = "generated_images";
/** Where a picture lands in the session's folder: `assets/codex/<uuid>/<name>`. */
const LANDING = ["assets", EngineId.Codex] as const;
/** The largest picture brought in. */
const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
/** A picture's file name as Codex saves it: plain, with a picture's extension. */
const PICTURE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,120}\.(png|jpe?g|webp)$/i;

/** Whether `bytes` begin as a PNG, a JPEG or a WebP does. */
function isPicture(bytes: Uint8Array): boolean {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  const png = bytes[0] === 0x89 && ascii(1, 4) === "PNG";
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const webp = ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  return png || jpeg || webp;
}

/** Where a brought-in picture is, relative to the session's folder (posix), or null when it was not brought. */
export async function bringCodexImage(savedPath: unknown, home: string, cwd: string): Promise<string | null> {
  if (typeof savedPath !== "string" || !path.isAbsolute(savedPath)) return null;
  const name = path.basename(savedPath);
  if (!PICTURE_NAME.test(name)) return null;
  try {
    const generated = await realpath(path.join(home, GENERATED));
    const real = await realpath(savedPath);
    if (!isInside(generated, real) || real === generated) return null;
    const info = await lstat(real);
    if (!info.isFile() || info.size > IMAGE_MAX_BYTES) return null;
    const bytes = await readFile(real);
    if (!isPicture(bytes)) return null;
    const id = randomUUID();
    const folder = await ensureDirBelow(cwd, [...LANDING, id]);
    await createFileInDir(folder, name, bytes);
    return [...LANDING, id, name].join("/");
  } catch {
    return null;
  }
}
