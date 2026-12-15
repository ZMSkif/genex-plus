/**
 * Genex's own copies of add-ons, for its agents' jobs: the official archives as they were downloaded,
 * checked against the site's SHA-256 when they came and again each time one is used. They live in the
 * plugin's storage; the person's Blender is not touched.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, readJsonIfExists } from "../../substrate/fsx.ts";
import { AddonProblem, problem } from "./addon-problem.ts";
import { downloadRelease, type Fetch, type Release } from "./addon-site.ts";
import { ADDONS } from "./addons.ts";

const FOLDER = "addons";
const RECORD = "copies.json";
const SHA256 = /^[0-9a-f]{64}$/;

/** One kept copy. */
export interface AddonCopy {
  version: string;
  sha256: string;
  bytes: number;
  at: string;
}

const folderIn = (storage: string) => path.join(storage, FOLDER);
const archiveOf = (storage: string, id: string) => path.join(folderIn(storage), `${id}.zip`);

const isCopy = (value: unknown): value is AddonCopy => {
  const { version, sha256, bytes } = (value ?? {}) as Partial<AddonCopy>;
  return typeof version === "string" && typeof bytes === "number" && typeof sha256 === "string" && SHA256.test(sha256);
};

/** Every copy that is recorded and still there, by add-on id. */
export async function readCopies(storage: string): Promise<Record<string, AddonCopy>> {
  const record = await readJsonIfExists<Record<string, unknown>>(path.join(folderIn(storage), RECORD)).catch(
    () => null,
  );
  const found: Record<string, AddonCopy> = {};
  for (const [id, copy] of Object.entries(record ?? {})) {
    if (!Object.hasOwn(ADDONS, id) || !isCopy(copy)) continue;
    const file = await lstat(archiveOf(storage, id)).catch(() => null);
    if (file?.isFile() && file.size === copy.bytes) found[id] = copy;
  }
  return found;
}

const writeCopies = (storage: string, copies: Readonly<Record<string, AddonCopy>>) =>
  atomicWriteJson(path.join(folderIn(storage), RECORD), copies);

/** Download the release and keep it in place of any older copy; nothing is kept when it fails its check. */
export async function keepCopy(storage: string, id: string, release: Release, fetch: Fetch, signal: AbortSignal) {
  await mkdir(folderIn(storage), { recursive: true });
  const partial = path.join(folderIn(storage), `${id}.${randomUUID()}.part`);
  try {
    await downloadRelease(fetch, release, partial, signal);
    await rename(partial, archiveOf(storage, id));
  } finally {
    await rm(partial, { force: true });
  }
  const { version, sha256, bytes } = release;
  await writeCopies(storage, {
    ...(await readCopies(storage)),
    [id]: { version, sha256, bytes, at: new Date().toISOString() },
  });
}

/** Delete Genex's copy of one add-on. */
export async function dropCopy(storage: string, id: string): Promise<void> {
  const { [id]: _dropped, ...left } = await readCopies(storage);
  await rm(archiveOf(storage, id), { force: true });
  await writeCopies(storage, left);
}

/** The copy's archive, its bytes checked again; one that changed since it came is refused. */
export async function checkedCopy(storage: string, id: string, copy: AddonCopy): Promise<string> {
  const archive = archiveOf(storage, id);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(archive)) hash.update(chunk as Buffer);
  if (hash.digest("hex") !== copy.sha256) throw problem(AddonProblem.CopyChanged, { id });
  return archive;
}
