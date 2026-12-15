/**
 * What must still be there after a rewrite, compared by what it is and not by its place in the file:
 * every node with its name, its extras and its place, the look of each surface, the skins, the shapes
 * and the animations. Two documents are compared in the one form the library writes both in.
 */
import { createHash } from "node:crypto";
import type { Document } from "@gltf-transform/core";
import { isJsonObject } from "../../substrate/fsx.ts";
import type { GltfJson } from "./gltf-file.ts";
import { documentJson } from "./gltf-io.ts";
import { numbersOf } from "./pose.ts";

type Json = Record<string, unknown>;

/** The parts of a model that are compared, as an answer names them. */
export const Part = {
  Nodes: "nodes",
  Materials: "materials",
  Skins: "skins",
  Shapes: "shapes",
  Animations: "animations",
} as const;
export type Part = (typeof Part)[keyof typeof Part];

/** A model as lists of plain texts, one list for each part, in the scene's own order. */
export type Facts = Record<Part, string[]>;

const digest = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("base64");
const bytesOf = (numbers: Float64Array) => new Uint8Array(numbers.buffer, numbers.byteOffset, numbers.byteLength);

/** A JSON value in one spelling: its keys in order. */
function spelled(value: unknown): string {
  return JSON.stringify(value, (_, at) =>
    isJsonObject(at) ? Object.fromEntries(Object.entries(at).sort(([a], [b]) => (a < b ? -1 : 1))) : at,
  );
}

/** Each texture as what it shows: its picture's bytes and how it repeats, wherever it stands in the list. */
function textureLooks(document: Document, json: GltfJson): unknown[] {
  const pictures = document
    .getRoot()
    .listTextures()
    .map((texture) => digest(texture.getImage() ?? new Uint8Array()));
  const look = (value: unknown): unknown => {
    if (!isJsonObject(value)) return value;
    const { source, ...rest } = value;
    const named = Object.entries(rest).map(([key, at]) => [key, look(at)]);
    return { ...Object.fromEntries(named), ...(typeof source === "number" ? { picture: pictures[source] } : {}) };
  };
  return (json.textures ?? []).map(({ sampler, ...texture }) => [
    look(texture),
    sampler === undefined ? null : json.samplers?.[sampler],
  ]);
}

/** A material with each texture's number replaced by its look. */
function materialLooks(document: Document, json: GltfJson): string[] {
  const textures = textureLooks(document, json);
  const look = (key: string, value: unknown): unknown => {
    if (!isJsonObject(value)) return value;
    const isTexture = key.endsWith("Texture") && typeof value.index === "number";
    const { index, ...rest } = value;
    const parts = Object.entries(isTexture ? rest : value).map(([name, at]) => [name, look(name, at)]);
    return { ...Object.fromEntries(parts), ...(isTexture ? { shows: textures[index as number] } : {}) };
  };
  return (json.materials ?? []).map((material) => spelled(look("", material)));
}

/** A node's number in the file, and its parent's place in the scenes' order: -1 for the top. */
interface Place {
  node: number;
  parent: number;
}

/** The nodes below the scenes, in order. */
function placesOf(json: GltfJson): Place[] {
  const found: Place[] = [];
  const visit = (node: number, parent: number) => {
    const place = found.push({ node, parent }) - 1;
    for (const child of json.nodes?.[node]?.children ?? []) visit(child, place);
  };
  for (const scene of json.scenes ?? []) for (const node of scene.nodes ?? []) visit(node, -1);
  return found;
}

/** What a node says of itself. What it draws is the materials' and shapes' to compare. */
function nodeFact(json: GltfJson, at: Place): string {
  const {
    mesh: _mesh,
    skin,
    children: _children,
    camera,
    weights: _weights,
    ...own
  } = (json.nodes?.[at.node] ?? {}) as Json;
  const seen = camera === undefined ? null : json.cameras?.[camera as number];
  return spelled({ own, parent: at.parent, skinned: skin !== undefined, camera: seen });
}

/** A document with what its facts are read from. */
interface Source {
  document: Document;
  json: GltfJson;
  places: Place[];
  /** Each node's place in the scenes' order. */
  order: Map<number, number>;
}

const meshOf = ({ json }: Source, node: number) => json.meshes?.[json.nodes?.[node]?.mesh ?? -1];

/** Each node's surfaces as they look; the whole model's as one list when parts may move between nodes. */
function materialFacts(source: Source, partsMoved: boolean): string[] {
  const looks = materialLooks(source.document, source.json);
  const perNode = source.places.map(({ node }) => {
    const mesh = meshOf(source, node);
    const used = (mesh?.primitives ?? []).map(({ material }) => looks[material ?? -1] ?? "none");
    return { draws: mesh ? { name: mesh.name, extras: mesh.extras } : null, looks: [...new Set(used)].sort() };
  });
  if (partsMoved) return [...new Set(perNode.flatMap(({ looks: used }) => used))].sort();
  return perNode.map(spelled);
}

/** Each node's shapes: how many, how full they stand, on the node and on its mesh. */
const shapeFacts = (source: Source): string[] =>
  source.places.map(({ node }) => {
    const mesh = meshOf(source, node);
    const count = Math.max(0, ...(mesh?.primitives ?? []).map(({ targets }) => targets?.length ?? 0));
    return spelled(count ? { count, weights: mesh?.weights, own: source.json.nodes?.[node]?.weights } : null);
  });

/** Each node's skin, then every skin there is: a file of movements alone has one no node wears. */
function skinFacts({ document, json, places, order }: Source): string[] {
  const all = document
    .getRoot()
    .listSkins()
    .map((skin, index) => {
      const inverse = skin.getInverseBindMatrices();
      const joints = (json.skins?.[index]?.joints ?? []).map((joint) => order.get(joint) ?? null);
      return spelled({ name: skin.getName(), joints, bind: inverse ? digest(bytesOf(numbersOf(inverse))) : null });
    });
  const worn = places.map(({ node }) => all[json.nodes?.[node]?.skin ?? -1] ?? "");
  return [...worn, ...[...new Set(all)].sort()];
}

/** Each animation's name, length and what it moves. */
function animationFacts({ document, json, order }: Source): string[] {
  return document
    .getRoot()
    .listAnimations()
    .map((animation, index) => {
      const used = animation.listChannels().filter((channel) => channel.getTargetNode());
      const ends = used.map((channel) => channel.getSampler()?.getInput()?.getMax([])[0] ?? 0);
      const moves = (json.animations?.[index]?.channels ?? []).flatMap(({ target }) =>
        target.node === undefined ? [] : [`${order.get(target.node)} ${target.path}`],
      );
      const seconds = Math.max(0, ...ends);
      return spelled({ name: animation.getName(), seconds, extras: animation.getExtras(), moves: moves.sort() });
    });
}

/** Read a document's facts; `partsMoved` is for a model whose still parts were joined across nodes. */
export async function factsOf(document: Document, partsMoved: boolean): Promise<Facts> {
  const json = await documentJson(document);
  const places = placesOf(json);
  const source: Source = { document, json, places, order: new Map(places.map(({ node }, place) => [node, place])) };
  return {
    nodes: [...places.map((at) => nodeFact(json, at)), spelled({ lights: json.extensions, extras: json.extras })],
    materials: materialFacts(source, partsMoved),
    skins: skinFacts(source),
    shapes: shapeFacts(source),
    animations: animationFacts(source),
  };
}

/** The first place where two lists differ, or null when they are the same. */
export function firstDifference(before: readonly string[], after: readonly string[]): number | null {
  const longest = Math.max(before.length, after.length);
  for (let at = 0; at < longest; at++) if (before[at] !== after[at]) return at;
  return null;
}
