/**
 * A file as a protocol response, whole or the one part a `Range` header asks for: what a video
 * needs to be sought. Electron's own `file:` fetch answers a range with the right bytes but no
 * 206 and no `Content-Range`, which a player takes for a file it cannot seek.
 */
import { open, stat } from "node:fs/promises";

const OK = 200;
const PARTIAL = 206;
const UNSATISFIABLE = 416;
/** How much of the file is read at a time, as the player takes it. */
const CHUNK_BYTES = 256 * 1024;
const RANGE = /^bytes=(\d*)-(\d*)$/;

/** The bytes `range` asks of a file of `size`, both ends included; null for the whole file, "none" past its end. */
export function rangeOf(range: string | null, size: number): { start: number; end: number } | "none" | null {
  const [, first = "", last = ""] = RANGE.exec(range ?? "") ?? [];
  if (!first && !last) return null;
  // "-500" is the last 500 bytes.
  const start = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start > end ? "none" : { start, end };
}

/** The bytes of `file` from `start` to `end`, read as they are taken; a player that stops early closes the file. */
async function bytesOf(file: string, start: number, end: number): Promise<ReadableStream<Uint8Array>> {
  const handle = await open(file, "r");
  let at = start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = new Uint8Array(Math.min(CHUNK_BYTES, end - at + 1));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, at);
      at += bytesRead;
      if (bytesRead) controller.enqueue(chunk.subarray(0, bytesRead));
      if (bytesRead && at <= end) return;
      await handle.close();
      controller.close();
    },
    cancel: () => handle.close(),
  });
}

/** `file` as a response with `headers`; throws when it cannot be read. */
export async function fileResponse(
  file: string,
  range: string | null,
  headers: Record<string, string>,
): Promise<Response> {
  const { size } = await stat(file);
  const part = rangeOf(range, size);
  if (part === "none")
    return new Response(null, { status: UNSATISFIABLE, headers: { "Content-Range": `bytes */${size}` } });
  const { start, end } = part ?? { start: 0, end: size - 1 };
  return new Response(size ? await bytesOf(file, start, end) : null, {
    status: part ? PARTIAL : OK,
    headers: {
      ...headers,
      "Accept-Ranges": "bytes",
      "Content-Length": String(end - start + 1),
      ...(part ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
    },
  });
}
