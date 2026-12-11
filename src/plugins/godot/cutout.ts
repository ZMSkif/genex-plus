/**
 * The agent's `cut-background`: a sprite an image model drew on a flat background (white, or any one
 * colour) made transparent, by Genex's cut script (`scripts/genex_cutout.gd`) in a headless Godot
 * in the sandbox. Godot reads PNG, JPEG and WebP and writes the cut as a PNG, so Genex needs no
 * picture library of its own. Both files are paths inside the game's Godot project.
 */
import { lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { MINUTE_MS } from "../../shared/duration.ts";
import { isInside } from "../../substrate/paths.ts";
import { type GodotCall, GodotJob } from "./godot-run.ts";

/** Genex's cut script, shipped beside the backend in `scripts/`. */
export const CUTOUT_SCRIPT = "genex_cutout.gd";
/** A big picture takes a few seconds; Godot's start and an import's first look more. */
const CUTOUT_TIMEOUT_MS = 2 * MINUTE_MS;
/** How near the background a pixel must be to go, in percent of the widest colour distance. */
const TOLERANCE = { least: 1, most: 60, usual: 10 } as const;
/** The pictures Godot's Image reads from a file. */
const READ_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".webp"]);
const RES = "res://";
const CUT_SUFFIX = "-cut.png";
const DONE = /GENEX_CUTOUT_DONE (\d+) (\d+) (\d+)/;
const FAILED = /GENEX_CUTOUT_FAILED (.+)/;

const MESSAGE = {
  NoImage: "Name the picture to cut as image, a path in the Godot project such as res://art/hero.png.",
  Outside: (name: string) => `${name} must be a path inside the Godot project, as res://art/hero.png or art/hero.png.`,
  Missing: (file: string) => `There is no picture ${file} in the project.`,
  NotPicture: (file: string) => `${file} is not a PNG, JPEG or WebP picture.`,
  NotPng: "out must name a .png file: the cut keeps its clear background only as a PNG.",
  NoFolder: (folder: string) => `There is no folder ${folder} in the project for the cut.`,
  SameFile: "out must differ from image: the cut never replaces the picture it came from.",
  Tolerance: `tolerance is a number from ${TOLERANCE.least} to ${TOLERANCE.most}.`,
  Failed: (why: string) => `Godot didn't cut the background: ${why}.`,
  TimedOut: "Godot didn't finish cutting the background in time.",
  NothingSaid: "Godot stopped before it said anything",
} as const;

/** What the agent asked for, checked: both files as `res://` paths, and how to cut. */
export type CutoutRequest = {
  from: string;
  to: string;
  tolerance: number;
  trim: boolean;
  everywhere: boolean;
};

/** A project-relative path from the call, or null when it could lead out of the project or into a dot folder. */
export function relativeFile(input: string): string | null {
  const bare = input.startsWith(RES) ? input.slice(RES.length) : input;
  const slashed = bare.replaceAll("\\", "/");
  const absolute = slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed) || path.isAbsolute(bare);
  const parts = slashed.split("/").filter((part) => part && part !== ".");
  const hidden = parts.some((part) => part.startsWith(".") || part.includes(":"));
  if (absolute || hidden || parts.length === 0 || parts.includes("..")) return null;
  return parts.join("/");
}

/** Whether `full`'s real path stays in the project's real folder. */
export async function realInside(project: string, full: string): Promise<boolean> {
  const [root, real] = await Promise.all([realpath(project), realpath(full)]);
  return isInside(root, real);
}

/** The picture to cut: a real PNG, JPEG or WebP file in the project, as `res://…`. */
async function readable(project: string, named: unknown): Promise<string> {
  if (typeof named !== "string" || !named.trim()) throw new Error(MESSAGE.NoImage);
  const relative = relativeFile(named.trim());
  if (relative === null) throw new Error(MESSAGE.Outside("image"));
  const full = path.join(project, relative);
  const found = await lstat(full).catch(() => null);
  if (!found?.isFile()) throw new Error(MESSAGE.Missing(`${RES}${relative}`));
  if (!(await realInside(project, full))) throw new Error(MESSAGE.Outside("image"));
  if (!READ_EXTENSIONS.has(path.extname(relative).toLowerCase()))
    throw new Error(MESSAGE.NotPicture(`${RES}${relative}`));
  return relative;
}

/** Where the cut goes: the call's `out`, else `<name>-cut.png` beside the picture; never a link or the picture itself. */
async function writable(project: string, from: string, named: unknown): Promise<string> {
  const given = typeof named === "string" && named.trim() ? named.trim() : null;
  const relative = given === null ? `${from.slice(0, -path.extname(from).length)}${CUT_SUFFIX}` : relativeFile(given);
  if (relative === null) throw new Error(MESSAGE.Outside("out"));
  if (path.extname(relative).toLowerCase() !== ".png") throw new Error(MESSAGE.NotPng);
  if (relative.toLowerCase() === from.toLowerCase()) throw new Error(MESSAGE.SameFile);
  const folder = path.join(project, path.dirname(relative));
  if (!(await stat(folder).catch(() => null))?.isDirectory())
    throw new Error(MESSAGE.NoFolder(`${RES}${path.dirname(relative)}`));
  if (!(await realInside(project, folder))) throw new Error(MESSAGE.Outside("out"));
  const there = await lstat(path.join(project, relative)).catch(() => null);
  if (there && !there.isFile()) throw new Error(MESSAGE.Outside("out"));
  return relative;
}

/** The tolerance the call names, else the usual one. */
function toleranceOf(value: unknown): number {
  if (value === undefined) return TOLERANCE.usual;
  const fits = typeof value === "number" && Number.isFinite(value) && value >= TOLERANCE.least;
  if (!fits || value > TOLERANCE.most) throw new Error(MESSAGE.Tolerance);
  return value;
}

/** The call's arguments checked against the project: throws the words that say what to fix. */
export async function cutoutRequest(project: string, args: Record<string, unknown>): Promise<CutoutRequest> {
  const from = await readable(project, args.image);
  const to = await writable(project, from, args.out);
  return {
    from: `${RES}${from}`,
    to: `${RES}${to}`,
    tolerance: toleranceOf(args.tolerance),
    trim: args.trim === true,
    everywhere: args.everywhere === true,
  };
}

/** The cut, headless in the project: it reads and writes only there. */
export function cutoutCall(project: string, scripts: string, request: CutoutRequest): GodotCall {
  const script = path.join(scripts, CUTOUT_SCRIPT);
  return {
    job: GodotJob.Cutout,
    args: [
      "--headless",
      "--path",
      project,
      "-s",
      script,
      "--",
      `from=${request.from}`,
      `to=${request.to}`,
      `tolerance=${request.tolerance}`,
      ...(request.trim ? ["trim=1"] : []),
      ...(request.everywhere ? ["everywhere=1"] : []),
    ],
    cwd: project,
    reads: [scripts],
    writes: [project],
    stagedInputs: [script],
    timeoutMs: CUTOUT_TIMEOUT_MS,
    gpu: false,
  };
}

/** What the cut script said: the cut's size and how many pixels went clear; throws why it didn't cut. */
export function cutoutAnswer(output: string, timedOut: boolean): { width: number; height: number; cleared: number } {
  const done = DONE.exec(output);
  if (done) return { width: Number(done[1]), height: Number(done[2]), cleared: Number(done[3]) };
  if (timedOut) throw new Error(MESSAGE.TimedOut);
  throw new Error(MESSAGE.Failed(FAILED.exec(output)?.[1]?.trim() || MESSAGE.NothingSaid));
}
