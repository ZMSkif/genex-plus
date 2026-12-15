/**
 * What a model holds, read from its bytes: animations with their keys, textures with their sizes, and
 * data stored more than once.
 */
import { createHash } from "node:crypto";
import { type Document, ImageUtils } from "@gltf-transform/core";
import { isOwnFile } from "./gltf-io.ts";

/** A texture: its name, its sides when its header tells them, its bytes, and the file it is when it is one. */
export interface TextureFact {
  name: string;
  width: number | null;
  height: number | null;
  bytes: number;
  kind: string;
  file?: string;
}

export function texturesOf(document: Document): TextureFact[] {
  return document
    .getRoot()
    .listTextures()
    .map((texture, index) => {
      const image = texture.getImage();
      const size = image && ImageUtils.getSize(image, texture.getMimeType());
      return {
        name: texture.getName() || texture.getURI() || `texture ${index}`,
        width: size?.[0] ?? null,
        height: size?.[1] ?? null,
        bytes: image?.byteLength ?? 0,
        kind: texture.getMimeType(),
        ...(isOwnFile(texture) ? { file: texture.getURI() } : {}),
      };
    });
}

/** An animation: its name, its length in seconds, the nodes and shapes it moves and the keys it stores. */
export interface AnimationFact {
  name: string;
  seconds: number;
  tracks: number;
  keys: number;
}

export function animationsOf(document: Document): AnimationFact[] {
  return document
    .getRoot()
    .listAnimations()
    .map((animation) => {
      const inputs = animation.listChannels().map((channel) => channel.getSampler()?.getInput());
      return {
        name: animation.getName(),
        seconds: inputs.reduce((most, input) => Math.max(most, input?.getMax([])[0] ?? 0), 0),
        tracks: inputs.length,
        keys: inputs.reduce((sum, input) => sum + (input?.getCount() ?? 0), 0),
      };
    });
}

/** Data stored more than once: how many copies too many, and their bytes. */
export interface Repeated {
  copies: number;
  bytes: number;
}

/** What a model holds more than once, its numbers and its pictures. */
export interface RepeatedData {
  data: Repeated;
  pictures: Repeated;
}

const digest = (bytes: Uint8Array) => createHash("sha1").update(bytes).digest("base64");

function repeatedIn(all: ReadonlyArray<{ kind: string; bytes: Uint8Array }>): Repeated {
  const seen = new Set<string>();
  const repeated = { copies: 0, bytes: 0 };
  for (const { kind, bytes } of all) {
    const key = `${kind} ${bytes.byteLength} ${digest(bytes)}`;
    if (seen.has(key)) {
      repeated.copies += 1;
      repeated.bytes += bytes.byteLength;
    }
    seen.add(key);
  }
  return repeated;
}

/** Geometry, animation data and pictures that are in the file more than once, byte for byte. */
export function repeatedData(document: Document): RepeatedData {
  const root = document.getRoot();
  const data = root.listAccessors().flatMap((accessor) => {
    const array = accessor.getArray();
    if (!array) return [];
    const kind = `${accessor.getType()} ${accessor.getComponentType()} ${accessor.getNormalized()}`;
    return [{ kind, bytes: new Uint8Array(array.buffer, array.byteOffset, array.byteLength) }];
  });
  const pictures = root.listTextures().flatMap((texture) => {
    const bytes = texture.getImage();
    return bytes ? [{ kind: texture.getMimeType(), bytes }] : [];
  });
  return { data: repeatedIn(data), pictures: repeatedIn(pictures) };
}
