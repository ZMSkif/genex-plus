/**
 * Pictures of a game compared with the ones it kept: `playtests/visual.json` names views (a scene,
 * a `genex_shot` camera, a moment, keys, a window's size), `playtests/visual/<name>.png` holds each
 * one's baseline, and a comparison counts the pixels that changed outside the masks. A play for a
 * picture starts with no saves and the same random numbers each time, so the same game gives the
 * same picture. A baseline is written only when the call asks for it; pictures of another size are
 * a difference, never resized.
 */
import { lstat } from "node:fs/promises";
import path from "node:path";
import { errorMessage } from "../../shared/errors.ts";
import { HOOK_IMAGE_MAX_BYTES } from "../../shared/plugin-hooks.ts";
import { readFileInDir, writeFileInDir } from "../../substrate/fsx.ts";
import { decodePng, encodePng, type RgbImage } from "../../substrate/png.ts";
import type { GodotInstall } from "./find-godot.ts";
import { projectScene } from "./game-project.ts";
import { isError, problemLines, readProblems, uiIssues } from "./godot-output.ts";
import type { GodotJobScope } from "./godot-run.ts";
import { frameAt, type KeyPress, MAX_PLAY_SECONDS, readKeys } from "./play-input.ts";
import {
  fieldsOf,
  isPlaytestName,
  listOf,
  ownPlaytests,
  PLAYTESTS_FOLDER,
  playtestsFolder,
  readPlaytestJson,
  ScenarioError,
  secondsOf,
  sizeOf,
  textOf,
  USUAL_SIZE,
  VISUAL_FILE,
} from "./scenario-file.ts";
import { playSaves } from "./scenario-run.ts";
import { MAX_STILLS, type Still, type StillsDeps, takeStills } from "./stills.ts";

/** Where the baselines are, in the playtests folder. */
const BASELINES = "visual";
const MAX_VIEWS = 24;
const MAX_MASKS = 16;
/** A pixel changed when one of its colours moved by more than this (of 255): less is the renderer's own noise. */
const PIXEL_STEP = 24;
/** The share of pixels, in percent, a view may change by when it names none. */
const USUAL_TOLERANCE = 0.5;
const PERCENT = 100;
/** How a difference picture is drawn: what stayed is dimmed grey, what changed is red, a mask is blue. */
const CHANGED = [255, 40, 40] as const;
const MASKED = [40, 80, 160] as const;
const DIMMED = 0.35;

const MESSAGE = {
  NoViews: `This game names no pictures to compare: write ${PLAYTESTS_FOLDER}/${VISUAL_FILE} (godot__skill godot-testing says how).`,
  BadName: (where: string) => `${where}.name must be small letters, digits, - and _, at most 48`,
  Twice: (name: string) => `two views are called ${name}`,
  Tolerance: (where: string) => `${where}.tolerance must be a percentage of the picture from 0 to 50`,
  Mask: (where: string) =>
    `${where} must be [left, top, width, height] as shares of the picture, each 0 to 1 and inside it`,
  Camera: (where: string) => `${where}.camera must be the name of a camera in the genex_shot group`,
  NoView: (name: string, names: readonly string[]) =>
    `There is no view ${name}. The game's views: ${names.join(", ") || "none"}.`,
  NoPicture: (lines: readonly string[]) =>
    `no picture was taken${lines.length ? `: ${lines.join(" | ")}` : ": check that the scene loads and has a camera"}`,
  NoCamera: (camera: string, cameras: readonly string[]) =>
    `no genex_shot camera is called ${camera}; the first ${MAX_STILLS} are ${cameras.join(", ")}`,
  NoBaseline: "no baseline yet: look at this picture, then keep it with keep",
  BadBaseline: (why: string) => `its baseline can't be read (${why}): keep a new one`,
  Size: (was: string, now: string) => `the baseline is ${was} and the picture ${now}`,
  Kept: "kept as the baseline",
  Same: "the same",
  Within: (share: string, tolerance: number) => `${share}% of it changed, within its ${tolerance}%`,
  Changed: (share: string, tolerance: number) => `${share}% of it changed, more than its ${tolerance}%`,
} as const;

/** A part of the picture left out of the comparison, in shares of it. */
type Mask = [left: number, top: number, width: number, height: number];
/** A picture to compare. */
export type View = {
  name: string;
  about: string;
  scene: string;
  camera: string;
  seconds: number;
  keys: KeyPress[];
  size: string;
  tolerance: number;
  masks: Mask[];
};

/** How a view came out. Never rename a value: answers carry them. */
export const ViewEnd = {
  Same: "same",
  Changed: "changed",
  Kept: "kept",
  NoBaseline: "no baseline",
  NotTaken: "not taken",
} as const;
export type ViewEnd = (typeof ViewEnd)[keyof typeof ViewEnd];

/** A view as it came out: the share of it that changed, and pictures worth looking at. */
export type Compared = {
  view: View;
  end: ViewEnd;
  words: string;
  changedPercent?: number;
  pictures: Still[];
  ui: { offscreen: string[]; overlapping: string[] };
};

const fail = (why: string): never => {
  throw new ScenarioError(why);
};

function maskOf(value: unknown, where: string): Mask {
  const parts = Array.isArray(value) && value.length === 4 ? value : fail(MESSAGE.Mask(where));
  const [left, top, width, height] = parts.map((n) => (typeof n === "number" ? n : Number.NaN));
  const inside = left >= 0 && top >= 0 && width > 0 && height > 0 && left + width <= 1.0001 && top + height <= 1.0001;
  return inside ? [left, top, width, height] : fail(MESSAGE.Mask(where));
}

const VIEW_FIELDS = ["name", "about", "scene", "camera", "seconds", "keys", "size", "tolerance", "masks"] as const;

async function viewOf(project: string, value: unknown, where: string): Promise<View> {
  const asked = fieldsOf(value, where, VIEW_FIELDS);
  const { name, tolerance = USUAL_TOLERANCE } = asked;
  if (typeof name !== "string" || !isPlaytestName(name)) return fail(MESSAGE.BadName(where));
  const fits = typeof tolerance === "number" && tolerance >= 0 && tolerance <= 50;
  return {
    name,
    about: textOf(asked.about, `${where}.about`),
    scene: await projectScene(project, textOf(asked.scene, `${where}.scene`)),
    camera: textOf(asked.camera, `${where}.camera`),
    seconds: secondsOf(asked.seconds, `${where}.seconds`, 1, MAX_PLAY_SECONDS),
    keys: readKeys(textOf(asked.keys, `${where}.keys`)),
    size: asked.size === undefined ? USUAL_SIZE : sizeOf(asked.size, `${where}.size`),
    tolerance: fits ? tolerance : fail(MESSAGE.Tolerance(where)),
    masks: listOf(asked.masks, `${where}.masks`, MAX_MASKS).map((mask, n) => maskOf(mask, `${where}.masks[${n}]`)),
  };
}

/** The views `playtests/visual.json` names, checked; none when the game has no such file. */
export async function readViews(project: string): Promise<View[]> {
  const folder = await playtestsFolder(project);
  const there = folder && (await lstat(path.join(folder, VISUAL_FILE)).catch(() => null));
  if (!folder || !there) return [];
  const asked = fieldsOf(await readPlaytestJson(folder, VISUAL_FILE), VISUAL_FILE, ["views"]);
  const views: View[] = [];
  for (const [index, value] of listOf(asked.views, "views", MAX_VIEWS).entries()) {
    const view = await viewOf(project, value, `views[${index}]`);
    if (views.some((other) => other.name === view.name)) fail(MESSAGE.Twice(view.name));
    views.push(view);
  }
  return views;
}

/** The views a call names, all of them when it names none. */
export function chosenViews(views: readonly View[], name: string): View[] {
  if (views.length === 0) return fail(MESSAGE.NoViews);
  if (!name) return [...views];
  const found = views.filter((view) => view.name === name);
  return found.length
    ? found
    : fail(
        MESSAGE.NoView(
          name,
          views.map((view) => view.name),
        ),
      );
}

/** A picture's pixels that the masks leave out, one byte each. */
function maskedPixels(view: View, { width, height }: RgbImage): Uint8Array {
  const masked = new Uint8Array(width * height);
  for (const [left, top, across, down] of view.masks) {
    const [x1, x2] = [Math.floor(left * width), Math.min(width, Math.ceil((left + across) * width))];
    const [y1, y2] = [Math.floor(top * height), Math.min(height, Math.ceil((top + down) * height))];
    for (let y = y1; y < y2; y++) masked.fill(1, y * width + x1, y * width + x2);
  }
  return masked;
}

/** Two pictures of one size: the share of unmasked pixels that changed, in percent, and the difference drawn. */
export function comparePictures(before: RgbImage, now: RgbImage, view: View): { percent: number; picture: RgbImage } {
  const masked = maskedPixels(view, now);
  const picture = { width: now.width, height: now.height, rgb: new Uint8Array(now.rgb.length) };
  let changed = 0;
  let looked = 0;
  for (let pixel = 0; pixel < masked.length; pixel++) {
    const at = pixel * 3;
    let step = 0;
    let grey = 0;
    for (let colour = 0; colour < 3; colour++) {
      const value = now.rgb[at + colour] ?? 0;
      step = Math.max(step, Math.abs(value - (before.rgb[at + colour] ?? 0)));
      grey += value / 3;
    }
    const left = masked[pixel] === 1;
    const moved = !left && step > PIXEL_STEP;
    if (!left) looked += 1;
    if (moved) changed += 1;
    const dim = grey * DIMMED;
    picture.rgb.set(colourOf(left, moved, dim), at);
  }
  return { percent: looked === 0 ? 0 : (changed / looked) * PERCENT, picture };
}

function colourOf(masked: boolean, moved: boolean, dim: number): readonly number[] {
  if (masked) return MASKED.map((value) => value * DIMMED + dim);
  return moved ? CHANGED : [dim, dim, dim];
}

/** A view's baseline, or null when it has none. */
async function readBaseline(project: string, view: View): Promise<Buffer | null> {
  const file = path.join(project, PLAYTESTS_FOLDER, BASELINES, `${view.name}.png`);
  if (!(await lstat(file).catch(() => null))) return null;
  return readFileInDir(path.dirname(file), path.basename(file), HOOK_IMAGE_MAX_BYTES);
}

const sizeWords = (image: RgbImage) => `${image.width}x${image.height}`;
/** A share small but there says so: never 0 for a picture that changed. */
const shareWords = (percent: number) => (percent > 0 && percent < 0.01 ? "under 0.01" : percent.toFixed(2));

/** A picture taken against its baseline: the same, changed (with the difference drawn), or with none to compare. */
async function against(project: string, view: View, still: Still): Promise<Omit<Compared, "ui">> {
  const now = { name: `${view.name} now`, data: still.data };
  let baseline: RgbImage | null = null;
  try {
    const kept = await readBaseline(project, view);
    baseline = kept && decodePng(kept);
  } catch (error) {
    return { view, end: ViewEnd.NoBaseline, words: MESSAGE.BadBaseline(errorMessage(error)), pictures: [now] };
  }
  if (!baseline) return { view, end: ViewEnd.NoBaseline, words: MESSAGE.NoBaseline, pictures: [now] };
  const taken = decodePng(Buffer.from(still.data, "base64"));
  if (sizeWords(baseline) !== sizeWords(taken)) {
    const words = MESSAGE.Size(sizeWords(baseline), sizeWords(taken));
    return { view, end: ViewEnd.Changed, words, changedPercent: PERCENT, pictures: [now] };
  }
  const { percent, picture } = comparePictures(baseline, taken, view);
  const changedPercent = Number(percent.toFixed(4));
  if (percent <= view.tolerance) {
    const words = percent === 0 ? MESSAGE.Same : MESSAGE.Within(shareWords(percent), view.tolerance);
    return { view, end: ViewEnd.Same, words, changedPercent, pictures: [] };
  }
  const difference = { name: `${view.name} difference`, data: encodePng(picture).toString("base64") };
  const words = MESSAGE.Changed(shareWords(percent), view.tolerance);
  return { view, end: ViewEnd.Changed, words, changedPercent, pictures: [difference, now] };
}

/** One view taken: its camera's still and the interface problems at that moment, or why there is none. */
async function takeView(
  deps: StillsDeps,
  install: GodotInstall,
  project: string,
  view: View,
  job: GodotJobScope,
): Promise<{ still: Still | null; why: string; ui: Compared["ui"] }> {
  const request = {
    scene: view.scene,
    at: frameAt(view.seconds),
    recording: [],
    keys: view.keys,
    most: view.camera ? MAX_STILLS : 1,
    hero: false,
    size: view.size,
    ui: true,
    saves: playSaves(),
  };
  const taken = await takeStills(deps, install, project, request, job);
  const still = view.camera ? taken.stills.find((one) => one.name === view.camera) : taken.stills[0];
  const ui = uiIssues(taken.output);
  if (still) return { still, why: "", ui };
  const cameras = taken.stills.map((one) => one.name);
  const errors = problemLines(readProblems(taken.output).filter(isError).slice(0, 3));
  return { still: null, why: cameras.length ? MESSAGE.NoCamera(view.camera, cameras) : MESSAGE.NoPicture(errors), ui };
}

/** One view compared with its baseline, or kept as it when `keep` asks. */
export async function compareView(
  deps: StillsDeps,
  install: GodotInstall,
  project: string,
  asked: { view: View; keep: boolean },
  job: GodotJobScope,
): Promise<Compared> {
  const { view, keep } = asked;
  const { still, why, ui } = await takeView(deps, install, project, view, job);
  if (!still) return { view, end: ViewEnd.NotTaken, words: why, pictures: [], ui };
  if (!keep) return { ...(await against(project, view, still)), ui };
  const folder = await ownPlaytests(project, BASELINES);
  await writeFileInDir(folder, `${view.name}.png`, Buffer.from(still.data, "base64"));
  return { view, end: ViewEnd.Kept, words: MESSAGE.Kept, pictures: [still], ui };
}
