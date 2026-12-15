/** A zip of plain stored files, for tests that need an add-on's archive. */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { crc32 } from "node:zlib";

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const VERSION = 20;
const UTF8 = 0x0800;
/** 1 January 1980, the least date a zip can hold. */
const DATE = 0x21;

/** The fields both headers share, from the version to the name's length. */
function shared(name: Buffer, bytes: Buffer): Buffer {
  const head = Buffer.alloc(24);
  head.writeUInt16LE(VERSION, 0);
  head.writeUInt16LE(UTF8, 2);
  head.writeUInt16LE(DATE, 8);
  head.writeUInt32LE(crc32(bytes), 10);
  head.writeUInt32LE(bytes.length, 14);
  head.writeUInt32LE(bytes.length, 18);
  head.writeUInt16LE(name.length, 22);
  return head;
}

/** The files, by their `/`-separated names, as one archive. */
export function storedZip(files: ReadonlyMap<string, Buffer>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const [file, bytes] of files) {
    const name = Buffer.from(file);
    const signature = Buffer.alloc(4);
    signature.writeUInt32LE(LOCAL);
    const local = Buffer.concat([signature, shared(name, bytes), Buffer.alloc(2), name, bytes]);
    const entry = Buffer.alloc(6);
    entry.writeUInt32LE(CENTRAL);
    entry.writeUInt16LE(VERSION, 4);
    const rest = Buffer.alloc(16);
    rest.writeUInt32LE(at, 12);
    central.push(entry, shared(name, bytes), rest, name);
    parts.push(local);
    at += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** Everything in a folder but compiled Python, as an archive with its files at the top. */
export async function zipFolder(folder: string): Promise<Buffer> {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(folder, file).split(path.sep).join("/");
    if (entry.isFile() && !name.includes("__pycache__")) files.set(name, await readFile(file));
  }
  return storedZip(files);
}
