/**
 * The add-ons beyond the catalogue: what the person's searches on the official site found, as the site
 * describes it. Kept in the plugin's storage, so one that was added stays known after a restart. Only a
 * person's search writes here; an agent has no way to it.
 */
import path from "node:path";
import { atomicWriteJson, readJsonIfExists } from "../../substrate/fsx.ts";
import { ADDON_ID, type Addon, setOtherAddons } from "./addons.ts";

const RECORD = "addons/others.json";
/** How many are remembered; the ones found longest ago are forgotten first. */
const MAX_OTHERS = 400;

const isAddon = (value: unknown): value is Addon => {
  const { name, group, line, blender, bytes, network } = (value ?? {}) as Partial<Addon>;
  const areWords = [name, group, line, blender].every((word) => typeof word === "string");
  return areWords && typeof bytes === "number" && typeof network === "boolean";
};

async function readOthers(storage: string): Promise<Record<string, Addon>> {
  const record = await readJsonIfExists<Record<string, unknown>>(path.join(storage, RECORD)).catch(() => null);
  const known = Object.entries(record ?? {}).filter(([id, addon]) => ADDON_ID.test(id) && isAddon(addon));
  return Object.fromEntries(known) as Record<string, Addon>;
}

/** Read the add-ons known beyond the catalogue, for everything that asks `addons.ts` for one. */
export async function loadOthers(storage: string): Promise<void> {
  setOtherAddons(await readOthers(storage));
}

/** Remember what a search found. Once there are too many, the oldest that are not `inUse` are forgotten. */
export async function rememberOthers(
  storage: string,
  found: Readonly<Record<string, Addon>>,
  inUse: ReadonlySet<string>,
): Promise<void> {
  const before = Object.entries(await readOthers(storage)).filter(([id]) => !Object.hasOwn(found, id));
  const spare = before.filter(([id]) => !inUse.has(id));
  const room = Math.max(0, MAX_OTHERS - (before.length - spare.length) - Object.keys(found).length);
  const kept = new Set([...inUse, ...(room ? spare.slice(-room) : []).map(([id]) => id)]);
  const known = Object.fromEntries([...before.filter(([id]) => kept.has(id)), ...Object.entries(found)]);
  await atomicWriteJson(path.join(storage, RECORD), known);
  setOtherAddons(known);
}
