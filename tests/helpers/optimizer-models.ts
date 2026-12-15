/**
 * Made-up models for the Asset Optimizer's tests, built in memory: a bending arm with three bones
 * and baked animations, a ball with two face shapes, two crates that are the same data twice, and an
 * empty node a script would look for. Nothing here is anybody's work.
 */
import { deflateSync } from "node:zlib";
import { type Accessor, Document, type Mesh, type Node, type Primitive, WebIO } from "@gltf-transform/core";

const KEYS_PER_SECOND = 30;
const FLOATS = { f32: (values: number[]) => new Float32Array(values) } as const;

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc = (bytes: Uint8Array) => {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
function pngChunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc(body), body.length + 4);
  return out;
}

/** A whole PNG of one colour with a darker square in it, `side` pixels on a side. */
export function solidPng(side: number, [r, g, b]: readonly [number, number, number]): Buffer {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(side, 0);
  head.writeUInt32BE(side, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((side * 3 + 1) * side);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const shade = x < side / 2 && y < side / 2 ? 0.5 : 1;
      rows.set([r * shade, g * shade, b * shade], y * (side * 3 + 1) + 1 + x * 3);
    }
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", head),
    pngChunk("IDAT", deflateSync(rows)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** What to build. */
export interface ModelOptions {
  /** Points around the arm and the ball; the triangles grow with its square. */
  around?: number;
  /** A second clip and its keys. */
  seconds?: number;
  /** The picture as a file of its own instead of inside the model. */
  pictureFile?: string;
}

/** Builds accessors, each in data of its own unless one is handed on. */
function accessors(document: Document) {
  const buffer = document.createBuffer();
  return (
    type: "SCALAR" | "VEC2" | "VEC3" | "VEC4" | "MAT4",
    array: Float32Array | Uint16Array | Uint32Array,
  ): Accessor =>
    document
      .createAccessor()
      .setType(type)
      .setArray(array as Float32Array<ArrayBuffer>)
      .setBuffer(buffer);
}
type Make = ReturnType<typeof accessors>;

/** A grid of points wrapped by `place`, as positions, normals, coordinates and triangles with no shared corners. */
function wrapped(around: number, along: number, place: (u: number, v: number) => { at: number[]; out: number[] }) {
  const [positions, normals, coordinates]: [number[], number[], number[]] = [[], [], []];
  for (let y = 0; y < along; y++)
    for (let x = 0; x < around; x++)
      for (const [dx, dy] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
        [1, 1],
        [0, 1],
      ] as const) {
        const [u, v] = [(x + dx) / around, (y + dy) / along];
        const { at, out } = place(u, v);
        positions.push(...at);
        normals.push(...out);
        coordinates.push(u, v);
      }
  return { positions, normals, coordinates };
}

const turn = (angle: number, axis: 0 | 1 | 2): number[] => {
  const half = [0, 0, 0, Math.cos(angle / 2)];
  half[axis] = Math.sin(angle / 2);
  return half;
};

/** The arm: a tube of height 3 whose points follow three bones, in two surfaces of one material. */
function arm(document: Document, make: Make, around: number) {
  const tube = wrapped(around, around * 2, (u, v) => {
    const out = [Math.cos(u * 2 * Math.PI), 0, Math.sin(u * 2 * Math.PI)];
    return { at: [(out[0] ?? 0) * 0.3, v * 3, (out[2] ?? 0) * 0.3], out };
  });
  const bones = ["Upper", "Lower", "Hand"].map((name, n) =>
    document.createNode(name).setTranslation([0, n ? 1 : 0, 0]),
  );
  for (const [n, bone] of bones.entries()) bones[n + 1] && bone.addChild(bones[n + 1] as Node);
  const points = tube.positions.length / 3;
  const joints = new Uint16Array(points * 4);
  const weights = new Float32Array(points * 4);
  for (let n = 0; n < points; n++) {
    const height = Math.min(2.999, tube.positions[n * 3 + 1] ?? 0);
    const bone = Math.floor(height);
    const share = bone < 2 ? height - bone : 0;
    joints.set([bone, Math.min(2, bone + 1)], n * 4);
    weights.set([1 - share, share], n * 4);
  }
  const inverse = [0, 1, 2].flatMap((n) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -n, 0, 1]);
  const skin = document.createSkin("ArmSkin").setInverseBindMatrices(make("MAT4", FLOATS.f32(inverse)));
  for (const bone of bones) skin.addJoint(bone);
  const attributes = {
    POSITION: make("VEC3", FLOATS.f32(tube.positions)),
    NORMAL: make("VEC3", FLOATS.f32(tube.normals)),
    TEXCOORD_0: make("VEC2", FLOATS.f32(tube.coordinates)),
    JOINTS_0: make("VEC4", joints),
    WEIGHTS_0: make("VEC4", weights),
  };
  const mesh = document.createMesh("ArmMesh");
  const primitive = document.createPrimitive();
  for (const [name, accessor] of Object.entries(attributes)) primitive.setAttribute(name, accessor);
  mesh.addPrimitive(primitive);
  return { mesh, bones, skin, primitive };
}

/** The ball, with two shapes: a wide one and a tall one. */
function ball(document: Document, make: Make, around: number) {
  const globe = wrapped(around, around, (u, v) => {
    const [a, b] = [u * 2 * Math.PI, v * Math.PI];
    const out = [Math.cos(a) * Math.sin(b), Math.cos(b), Math.sin(a) * Math.sin(b)];
    return { at: out.map((value) => value * 0.5), out };
  });
  const stretched = (by: readonly number[]) =>
    make("VEC3", FLOATS.f32(globe.positions.map((value, n) => value * (by[n % 3] ?? 0))));
  const primitive = document
    .createPrimitive()
    .setAttribute("POSITION", make("VEC3", FLOATS.f32(globe.positions)))
    .setAttribute("NORMAL", make("VEC3", FLOATS.f32(globe.normals)))
    .setAttribute("TEXCOORD_0", make("VEC2", FLOATS.f32(globe.coordinates)));
  for (const by of [
    [0.4, 0, 0],
    [0, 0.6, 0],
  ])
    primitive.addTarget(
      document.createPrimitiveTarget(by[0] ? "wide" : "tall").setAttribute("POSITION", stretched(by)),
    );
  return document
    .createMesh("BallMesh")
    .addPrimitive(primitive)
    .setWeights([0, 0])
    .setExtras({ targetNames: ["wide", "tall"] });
}

/** A crate of two surfaces with one material. */
function crate(document: Document, make: Make, name: string): Mesh {
  const mesh = document.createMesh(name);
  for (const side of [-0.5, 0.5]) {
    const corners = [-0.5, -0.5, side, 0.5, -0.5, side, 0.5, 0.5, side, -0.5, 0.5, side];
    const primitive = document
      .createPrimitive()
      .setAttribute("POSITION", make("VEC3", FLOATS.f32(corners)))
      .setAttribute("NORMAL", make("VEC3", FLOATS.f32([0, 1, 2, 3].flatMap(() => [0, 0, Math.sign(side)]))))
      .setIndices(make("SCALAR", new Uint16Array(side > 0 ? [0, 1, 2, 0, 2, 3] : [2, 1, 0, 3, 2, 0])));
    mesh.addPrimitive(primitive);
  }
  return mesh;
}

/** A baked clip: a key for every frame, of which a straight move needs two. */
function clip(
  document: Document,
  make: Make,
  name: string,
  seconds: number,
  moves: Array<[Node, "rotation" | "weights", (t: number) => number[]]>,
) {
  const times = Array.from({ length: Math.round(seconds * KEYS_PER_SECOND) + 1 }, (_, n) => n / KEYS_PER_SECOND);
  const animation = document.createAnimation(name);
  for (const [node, path, value] of moves) {
    const values = FLOATS.f32(times.flatMap((time) => value(time / seconds)));
    const sampler = document
      .createAnimationSampler()
      .setInput(make("SCALAR", FLOATS.f32(times)))
      .setOutput(make(path === "rotation" ? "VEC4" : "SCALAR", values));
    const channel = document.createAnimationChannel().setTargetNode(node).setTargetPath(path).setSampler(sampler);
    animation.addSampler(sampler).addChannel(channel);
  }
}

/** The whole test model as a document. */
export function testModel({ around = 24, seconds = 2, pictureFile }: ModelOptions = {}): Document {
  const document = new Document();
  const make = accessors(document);
  const picture = (name: string) =>
    document
      .createTexture(name)
      .setMimeType("image/png")
      .setImage(new Uint8Array(solidPng(64, [200, 120, 40])));
  const skinLook = document.createMaterial("Skin").setBaseColorTexture(picture("skin")).setRoughnessFactor(0.7);
  const ballLook = document.createMaterial("Ball").setBaseColorTexture(picture("ball")).setMetallicFactor(0.25);
  const wood = document.createMaterial("Wood").setBaseColorFactor([0.5, 0.3, 0.1, 1]);
  if (pictureFile) for (const texture of document.getRoot().listTextures()) texture.setURI(pictureFile);

  const { mesh, bones, skin, primitive } = arm(document, make, around);
  primitive.setMaterial(skinLook);
  const armNode = document.createNode("Arm").setMesh(mesh).setSkin(skin);
  const ballMesh = ball(document, make, around);
  for (const one of ballMesh.listPrimitives()) one.setMaterial(ballLook);
  const face = document.createNode("Face").setMesh(ballMesh).setTranslation([2, 0, 0]);
  const crates = ["CrateA", "CrateB"].map((name, n) => {
    const box = crate(document, make, "Crate");
    for (const one of box.listPrimitives()) one.setMaterial(wood);
    return document
      .createNode(name)
      .setMesh(box)
      .setTranslation([4 + n * 2, 0, 0]);
  });
  const muzzle = document.createNode("Muzzle").setTranslation([0, 3, 0]).setExtras({ socket: "weapon" });
  const rig = document.createNode("Rig");
  for (const node of [...bones.slice(0, 1), armNode]) rig.addChild(node);
  const scene = document.createScene("Scene");
  for (const node of [rig, face, ...crates, muzzle]) scene.addChild(node);
  document.getRoot().setDefaultScene(scene);

  const [, lower, hand] = bones as [Node, Node, Node];
  clip(document, make, "bend", seconds, [
    [lower, "rotation", (t) => turn(t * 1.2, 2)],
    [hand, "rotation", (t) => turn(Math.sin(t * Math.PI * 2) * 0.6, 0)],
  ]);
  clip(document, make, "smile", seconds, [[face, "weights", (t) => [t, 1 - t]]]);
  // A material nothing shows, as an export leaves them.
  document.createMaterial("Leftover").setBaseColorTexture(picture("leftover"));
  return document;
}

/** A document as GLB bytes. */
export const glbOf = async (document: Document): Promise<Buffer> =>
  Buffer.from(await new WebIO().writeBinary(document));

/** A document as a `.gltf` with its data and pictures as files: what to write beside each other. */
export async function gltfFiles(document: Document, name: string): Promise<Record<string, Buffer>> {
  const { json, resources } = await new WebIO().writeJSON(document, { basename: name });
  return {
    [`${name}.gltf`]: Buffer.from(JSON.stringify(json)),
    ...Object.fromEntries(Object.entries(resources).map(([file, bytes]) => [file, Buffer.from(bytes)])),
  };
}

export type { Primitive };
