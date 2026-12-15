/**
 * Which add-ons in the person's own Blender came there through Genex, by Blender's user folder: the only
 * ones the page offers to remove.
 */
import path from "node:path";
import { atomicWriteJson, readJsonIfExists } from "../../substrate/fsx.ts";
import { ADDONS } from "./addons.ts";

const RECORD = "own-blender.json";

type Records = Record<string, Record<string, { version: string; at: string }>>;

const fileIn = (storage: string) => path.join(storage, RECORD);
const readAll = async (storage: string): Promise<Records> =>
  (await readJsonIfExists<Records>(fileIn(storage)).catch(() => null)) ?? {};

/** What Genex installed in this Blender user folder, by add-on id. */
export async function readInstalledByGenex(storage: string, folder: string) {
  const records = (await readAll(storage))[folder] ?? {};
  return Object.fromEntries(Object.entries(records).filter(([id]) => Object.hasOwn(ADDONS, id)));
}

/** Note that Genex installed the add-on there. */
export async function rememberInstalled(storage: string, folder: string, id: string, version: string) {
  const all = await readAll(storage);
  const entry = { version, at: new Date().toISOString() };
  await atomicWriteJson(fileIn(storage), { ...all, [folder]: { ...all[folder], [id]: entry } });
}

/** Note that Genex removed the add-on there. */
export async function forgetInstalled(storage: string, folder: string, id: string) {
  const all = await readAll(storage);
  const { [id]: _gone, ...left } = all[folder] ?? {};
  await atomicWriteJson(fileIn(storage), { ...all, [folder]: left });
}
