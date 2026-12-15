/**
 * The node tree `gn_builder` makes from a JSON file of the game. It sets any property of any node the
 * file names, so a node that runs code or reaches a file of its own is refused before the job.
 */
import { readFile } from "node:fs/promises";

const MAX_SPEC_BYTES = 256 * 1024;
/** Nodes that import, write or load a file, or run a script. */
const REACHING_NODE = /import|outputfile|script|export/i;
/** A node is named by its type's plain identifier. */
const NODE_TYPE = /^[A-Za-z]\w{0,63}$/;
/** Text that reads as a path out of the job. */
const PATH_TEXT = /^(\/|\\|~|[A-Za-z]:)|\.\.[\\/]|:\/\//;

const MESSAGE = {
  NotJson: "The node file is not a JSON object of at most 256 KiB.",
  Node: (type: string) =>
    `The node file uses ${JSON.stringify(type.slice(0, 80))}: nodes that read or write files or run scripts can't be used here.`,
  Path: "The node file has a path in it: name objects, materials and pictures that are already in the scene.",
} as const;

/** Every string anywhere in the value, keys included. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) => [key, ...stringsIn(item)]);
}

/** Refuse a node file whose tree could reach past the scene. */
export async function checkNodeSpec(file: string): Promise<void> {
  const text = await readFile(file, "utf8");
  let spec: unknown = null;
  if (text.length <= MAX_SPEC_BYTES)
    try {
      spec = JSON.parse(text);
    } catch {
      throw new Error(MESSAGE.NotJson);
    }
  if (typeof spec !== "object" || spec === null || Array.isArray(spec)) throw new Error(MESSAGE.NotJson);
  const nodes = "nodes" in spec && typeof spec.nodes === "object" && spec.nodes ? Object.values(spec.nodes) : [];
  for (const node of nodes) {
    const type = String(Array.isArray(node) ? node[0] : node);
    if (!NODE_TYPE.test(type) || REACHING_NODE.test(type)) throw new Error(MESSAGE.Node(type));
  }
  if (stringsIn(spec).some((found) => PATH_TEXT.test(found))) throw new Error(MESSAGE.Path);
}
