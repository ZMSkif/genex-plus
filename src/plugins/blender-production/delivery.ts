/**
 * Bringing a job's files into the game: under the results' own name and the next free number, with a
 * record of how they were made, through the host's delivery, which never replaces a file.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PluginContext, PluginNativeResult } from "../../plugin-sdk/index.d.ts";
import { HostService } from "./host-service.ts";
import type { WrapperRequest } from "./request.ts";
import type { JobResult } from "./result.ts";

const PLUGIN_ID = "blender-production";
const MAX_NAME_CHARS = 40;
const RESULT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const VERSION_DIGITS = 3;
/** A delivered name's number: `door-v012.blend`, `door-v012/`. */
const VERSIONED = /^(.+)-v(\d{3,})(?=[./-]|$)/;
/** Where the host delivers this plugin's files, from the folders a game may keep its assets in. */
const DELIVERY_FOLDERS = ["assets", "public/assets", "godot/assets"].map((root) => `${root}/${PLUGIN_ID}`);
/** The pictures an answer carries: how many, and how large one may be. */
const MAX_IMAGES = 4;
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const IMAGE_TYPES: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg" };

const MESSAGE = {
  BadName: `name takes letters, digits, dashes and underscores, at most ${MAX_NAME_CHARS}, starting with a letter or digit.`,
} as const;

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** What the results are called before their number: the name given, else the model's, else the tool's. */
export function fileStem(name: string, file: string | null, tool: string): string {
  if (name) {
    if (!RESULT_NAME.test(name)) throw new Error(MESSAGE.BadName);
    return name;
  }
  const source = file ? path.posix.basename(file, path.posix.extname(file)) : path.posix.basename(tool);
  const plain = (VERSIONED.exec(source)?.[1] ?? source)
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, MAX_NAME_CHARS)
    .replace(/[-_]+$/, "");
  return plain || path.posix.basename(tool);
}

const entries = (folder: string) => readdir(folder).catch((): string[] => []);

/** The highest number a delivered file or folder of this name has in the game. */
async function deliveredVersion(directory: string, base: string): Promise<number> {
  const names: string[] = [];
  for (const folder of DELIVERY_FOLDERS) {
    const root = path.join(directory, folder);
    for (const job of await entries(root)) names.push(...(await entries(path.join(root, job))));
  }
  const numbers = names
    .map((name) => VERSIONED.exec(name))
    .filter((found) => found?.[1] === base)
    .map((found) => Number(found?.[2]));
  return Math.max(0, ...numbers);
}

/**
 * Take the next number for this name in this game: after every one taken before, failed runs
 * included, and every delivered file. Calls take turns (`backend.ts`), so no two take the same one.
 */
export async function reserveVersion(
  ctx: PluginContext,
  directory: string,
  project: string,
  base: string,
): Promise<string> {
  const id = `versions-${sha256(Buffer.from(project)).slice(0, 32)}`;
  const kept = (await ctx.host(HostService.JobsRead, { id })) as Record<string, number> | null;
  const taken = new Map(Object.entries(kept ?? {}));
  const version = Math.max(Number(taken.get(base)) || 0, await deliveredVersion(directory, base)) + 1;
  taken.set(base, version);
  await ctx.host(HostService.JobsWrite, { id, value: Object.fromEntries(taken) });
  return `${base}-v${String(version).padStart(VERSION_DIGITS, "0")}`;
}

/** A delivered file's path in the game with its sha256. */
export interface DeliveredFile {
  file: string;
  sha256?: string;
}

/** A picture as a tool's answer carries it. */
interface AnswerImage {
  label: string;
  mimeType: string;
  data: string;
}

/** How the files were made, for whoever opens them later. */
function provenance(job: PluginNativeResult, request: WrapperRequest, result: JobResult, pass: boolean | null) {
  return {
    plugin: PLUGIN_ID,
    jobId: job.id,
    ...request.echo,
    blender: result.blender,
    inputs: request.inputs.map((file, index) => ({ file, sha256: job.inputs?.[`input${index + 1}`]?.sha256 })),
    ...(pass === null ? {} : { pass }),
    result: result.said,
    missingCollections: result.missing,
    at: job.finishedAt ?? job.createdAt,
  };
}

/** Put the job's files under their own names; answers each one's sha256 and the first pictures. */
async function stage(job: PluginNativeResult, result: JobResult, staging: string) {
  const hashes = new Map<string, string>();
  const images: AnswerImage[] = [];
  for (const { slot, name } of result.files) {
    const target = path.join(staging, ...name.split("/"));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(path.join(job.output, slot), target);
    const bytes = await readFile(target);
    hashes.set(name, sha256(bytes));
    const mimeType = IMAGE_TYPES[path.extname(name).toLowerCase()];
    const isShown = mimeType && images.length < MAX_IMAGES && bytes.length <= MAX_IMAGE_BYTES;
    if (isShown) images.push({ label: name, mimeType, data: bytes.toString("base64") });
  }
  return { hashes, images };
}

/** Bring the job's files into the game; answers their paths there with the pictures to look at. */
export async function deliver(
  ctx: PluginContext,
  job: PluginNativeResult,
  request: WrapperRequest,
  result: JobResult,
  pass: boolean | null,
): Promise<{ files: DeliveredFile[]; images: AnswerImage[] }> {
  if (!result.files.length) return { files: [], images: [] };
  const staging = path.join(await ctx.host(HostService.StorageRoot), "staging", job.id);
  try {
    const { hashes, images } = await stage(job, result, staging);
    const made = { ...provenance(job, request, result, pass), files: Object.fromEntries(hashes) };
    const record = path.join(staging, `${request.echo.stem}-provenance.json`);
    await writeFile(record, `${JSON.stringify(made, null, 2)}\n`);
    const paths = await ctx.host(HostService.AssetsDeliver, { output: staging, jobId: job.id });
    const files = paths.map((file) => ({ file, sha256: hashes.get(file.split(`/${job.id}/`)[1] ?? "") }));
    return { files, images };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
