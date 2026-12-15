/**
 * What is done to one model, start to end: looked at, or optimized and checked. It reads files of the
 * project and writes none; `worker.ts` runs it off the plugin's own thread.
 */
import type { Document } from "@gltf-transform/core";
import { compare, type Version } from "./check.ts";
import { checkExtensions, unreadByGodot, usedExtensions } from "./extensions.ts";
import { ModelRefused, Refusal } from "./gltf-file.ts";
import { isOwnFile, loadModel, type LoadedModel, readDocument, writeGlb } from "./gltf-io.ts";
import { costsOf } from "./costs.ts";
import { animationsOf, repeatedData, texturesOf } from "./measure.ts";
import { isGlbFile, readModelBytes } from "./model-files.ts";
import { Join } from "./profiles.ts";
import { localMatrix } from "./pose.ts";
import { optimize } from "./steps.ts";
import { shownValidity, validate } from "./validator.ts";
import type { Analysis, AnalyzeRequest, Measures, Optimized, OptimizeRequest } from "./work.ts";

/** A result this much smaller in bytes is worth keeping when nothing else got less. */
const WORTH_SHARE = 0.98;
/** How far a matrix may be from the place, turn and size it is taken apart into, as a share of its largest number. */
const SLANT_NOISE = 1e-4;

const MESSAGE = {
  Slanted: (node: string) =>
    `its node ${JSON.stringify(node)} is slanted by a matrix, which a rewrite here would straighten: apply the transforms in Blender and export again`,
} as const;

function measuresOf(loaded: LoadedModel, document: Document | null): Measures {
  const costs = { ...costsOf(loaded.json), bytes: loaded.totalBytes };
  if (!document) return { ...costs, animationKeys: null, largestTextureSide: null };
  const sides = texturesOf(document).flatMap(({ width, height }) => (width && height ? [Math.max(width, height)] : []));
  return {
    ...costs,
    animationKeys: animationsOf(document).reduce((sum, { keys }) => sum + keys, 0),
    largestTextureSide: sides.length ? Math.max(...sides) : null,
  };
}

/** Why a model's extensions keep it from being optimized, or null. */
function whyNot(loaded: LoadedModel): string | null {
  try {
    checkExtensions(loaded.json);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Look at one model. One whose data is compressed is measured by its JSON alone. */
export async function analyzeModel({ project, file }: AnalyzeRequest): Promise<Analysis> {
  const bytes = await readModelBytes(project, file);
  const validity = shownValidity(await validate(project, file, bytes));
  const loaded = await loadModel(project, file, bytes);
  const unread = unreadByGodot(loaded.json);
  const document = unread.length ? null : await readDocument(loaded);
  return {
    measures: measuresOf(loaded, document),
    validity,
    contents: document && {
      textures: texturesOf(document),
      animations: animationsOf(document),
      repeated: repeatedData(document),
    },
    extensions: usedExtensions(loaded.json),
    unreadByGodot: unread,
    notOptimizable: whyNot(loaded),
  };
}

/** How much of the triangles to keep: what the caller asked, or what the budget leaves. */
function keptShare({ ratio, steps, budget }: OptimizeRequest, triangles: number): number {
  if (ratio !== null) return ratio;
  const isOver = steps.simplify && budget.triangles !== null && triangles > budget.triangles;
  return isOver ? (budget.triangles ?? triangles) / triangles : 1;
}

/** Whether the result is less than its source in anything that costs. */
const isWorthIt = (before: Measures, after: Measures): boolean =>
  after.bytes < before.bytes * WORTH_SHARE || after.triangles < before.triangles || after.surfaces < before.surfaces;

/** A version of the model read from bytes, with the validator's word on it. */
async function versionOf(project: string, file: string, bytes: Uint8Array) {
  const validity = await validate(project, file, bytes);
  const loaded = await loadModel(project, file, bytes);
  const document = await readDocument(loaded);
  const version: Version = { document, json: loaded.json, validity };
  return { loaded, version, measures: measuresOf(loaded, document) };
}

/** A node's matrix may hold a slant, which the library's place, turn and size can't: such a model is left alone. */
function checkSlants({ json }: LoadedModel, document: Document): void {
  for (const [index, node] of document.getRoot().listNodes().entries()) {
    const matrix = json.nodes?.[index]?.matrix;
    if (!matrix) continue;
    const kept = localMatrix(node.getTranslation(), node.getRotation(), node.getScale());
    const size = Math.max(...matrix.map(Math.abs));
    const isKept = matrix.every((value, n) => Math.abs(value - (kept[n] ?? 0)) <= SLANT_NOISE * size);
    if (!isKept) throw new ModelRefused(Refusal.WouldLose, MESSAGE.Slanted(node.getName() || `node ${index}`));
  }
}

/** Optimize one model by its plan, then read the result back and check it against the source. */
export async function optimizeModel(request: OptimizeRequest): Promise<Optimized> {
  const { project, file, steps, limits } = request;
  const bytes = await readModelBytes(project, file);
  const loaded = await loadModel(project, file, bytes);
  checkExtensions(loaded.json);
  const source = await versionOf(project, file, bytes);
  checkSlants(loaded, source.version.document);
  const ratio = keptShare(request, source.measures.triangles);
  const document = await readDocument(loaded);
  const said = await optimize(document, { resample: steps.resample, join: steps.join, ratio, limits }, () =>
    readDocument(loaded),
  );
  const ownFiles = document
    .getRoot()
    .listTextures()
    .filter(isOwnFile)
    .map((texture) => texture.getURI());
  const glb = await writeGlb(document);
  // The result is read as if it lay beside its source, where it belongs: there its picture files are found.
  const result = await versionOf(project, isGlbFile(file) ? file : `${file}.glb`, glb);
  const done = {
    partsMoved: steps.join === Join.Still,
    isSimplified: result.measures.triangles < source.measures.triangles,
  };
  const check = await compare(source.version, result.version, limits, done);
  return {
    glb: isWorthIt(source.measures, result.measures) || !check.passed ? glb : null,
    before: source.measures,
    after: result.measures,
    check,
    validity: { before: shownValidity(source.version.validity), after: shownValidity(result.version.validity) },
    said,
    ownFiles,
  };
}
