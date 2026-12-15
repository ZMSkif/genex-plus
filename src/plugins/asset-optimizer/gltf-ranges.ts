/**
 * Whether a model's numbers are where it says they are. A buffer, a view of one or an accessor that
 * reaches past the bytes there are would be read from whatever lies behind them in memory, so such a
 * file is refused before the model library makes arrays of it.
 */
import { type GltfJson, ModelRefused, Refusal } from "./gltf-file.ts";

/** The bytes of one number, by glTF's component types. */
const NUMBER_BYTES: Readonly<Record<number, number>> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUMBERS_IN = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 } as const;

const MESSAGE = {
  Buffer: (index: number) => `its buffer ${index} has fewer bytes than it says`,
  View: (index: number) => `its buffer view ${index} lies outside its buffer`,
  Accessor: (index: number) => `its accessor ${index} reaches past the data it names`,
  Image: (index: number) => `its picture ${index} names data that is not there`,
} as const;

const broken = (message: string) => new ModelRefused(Refusal.Broken, message);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

/** A run of equal items in a view: where it begins, how many, their bytes and the step between them. */
interface Run {
  bufferView: number;
  byteOffset?: number;
  count: number;
  itemBytes: number;
  stride?: number;
}

type Accessor = NonNullable<GltfJson["accessors"]>[number];
type View = NonNullable<GltfJson["bufferViews"]>[number];
type Buffer = NonNullable<GltfJson["buffers"]>[number];

const isHeld = ({ byteLength }: Buffer, held: number): boolean => isCount(byteLength) && byteLength <= held;

const isInside = ({ byteOffset = 0, byteLength }: View, buffer: Buffer | undefined): boolean =>
  buffer !== undefined && isCount(byteOffset) && isCount(byteLength) && byteOffset + byteLength <= buffer.byteLength;

/** Whether a view holds a run to its last byte. */
function isInView({ byteOffset = 0, count, itemBytes, stride = itemBytes }: Run, view: View | undefined): boolean {
  if (!view || ![byteOffset, count, stride].every(isCount)) return false;
  return count === 0 || byteOffset + stride * (count - 1) + itemBytes <= view.byteLength;
}

/** Check a model's buffers, views, accessors and pictures against the bytes each buffer really has. */
export function checkRanges(json: GltfJson, held: readonly number[]): void {
  const { buffers = [], bufferViews: views = [], accessors = [], images = [] } = json;
  for (const [index, buffer] of buffers.entries())
    if (!isHeld(buffer, held[index] ?? 0)) throw broken(MESSAGE.Buffer(index));
  for (const [index, view] of views.entries())
    if (!isInside(view, buffers[view.buffer])) throw broken(MESSAGE.View(index));
  for (const [index, accessor] of accessors.entries())
    if (!runsOf(accessor, views).every((run) => isInView(run, views[run.bufferView])))
      throw broken(MESSAGE.Accessor(index));
  for (const [index, { bufferView }] of images.entries())
    if (bufferView !== undefined && !views[bufferView]) throw broken(MESSAGE.Image(index));
}

/** What an accessor reads: its own numbers, and the ones that replace some of them with their places. */
function runsOf({ bufferView, byteOffset, componentType, count, type, sparse }: Accessor, views: readonly View[]) {
  const itemBytes = (NUMBER_BYTES[componentType] ?? Number.NaN) * NUMBERS_IN[type];
  const own = bufferView === undefined ? [] : [{ bufferView, stride: views[bufferView]?.byteStride }];
  const runs: Run[] = own.map((run) => ({ ...run, byteOffset, count, itemBytes }));
  if (!sparse) return runs;
  const placeBytes = NUMBER_BYTES[sparse.indices.componentType] ?? Number.NaN;
  runs.push({ ...sparse.indices, count: sparse.count, itemBytes: placeBytes });
  runs.push({ ...sparse.values, count: sparse.count, itemBytes });
  return runs;
}
