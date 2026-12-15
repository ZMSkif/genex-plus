/**
 * The glTF extensions a model may use here. Godot 4.7.2 reads the ones in {@link GODOT_READS} and
 * refuses a file that requires another; compressed geometry (Draco, meshopt, quantized numbers) is
 * not among them, so this plugin neither makes nor takes it. A rewrite keeps what the library knows
 * ({@link CARRIED}); a file with anything else is left alone, because a rewrite would drop it.
 */
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { type GltfJson, ModelRefused, Refusal } from "./gltf-file.ts";

/** What Godot 4.7.2 answers for `GLTFDocument.get_supported_gltf_extensions()`. */
export const GODOT_READS: ReadonlySet<string> = new Set([
  "EXT_texture_webp",
  "GODOT_single_root",
  "KHR_animation_pointer",
  "KHR_lights_punctual",
  "KHR_materials_emissive_strength",
  "KHR_materials_pbrSpecularGlossiness",
  "KHR_materials_unlit",
  "KHR_node_visibility",
  "KHR_texture_basisu",
  "KHR_texture_transform",
  "OMI_collider",
  "OMI_physics_body",
  "OMI_physics_shape",
]);

/** Extensions that change how the numbers themselves are stored: Godot reads none of them. */
const STORED_OTHERWISE: ReadonlySet<string> = new Set([
  "EXT_meshopt_compression",
  "EXT_texture_avif",
  "KHR_accessor_float16",
  "KHR_accessor_float64",
  "KHR_draco_mesh_compression",
  "KHR_mesh_primitive_restart",
  "KHR_mesh_quantization",
  "KHR_meshopt_compression",
]);

/** Extensions the library reads and writes back whole, as its classes. */
const CARRIED = ALL_EXTENSIONS.filter(
  ({ EXTENSION_NAME: name }) => !STORED_OTHERWISE.has(name) && (name.startsWith("KHR_") || GODOT_READS.has(name)),
);
const CARRIED_NAMES: ReadonlySet<string> = new Set(CARRIED.map(({ EXTENSION_NAME }) => EXTENSION_NAME));

const MESSAGE = {
  Stored: (names: string) =>
    `it uses ${names}, which Godot can't read and this plugin does not undo: export the model again without compression or quantization`,
  Required: (names: string) => `it requires ${names}, which Godot can't read: export the model again without it`,
  Lost: (names: string) => `it uses ${names}, which a rewrite here would lose: keep the original`,
} as const;

/** The classes of the extensions a rewrite keeps, for the library's reader and writer. */
export const carriedExtensions = () => [...CARRIED];

const namesIn = (list: unknown): string[] =>
  Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];

/** The extensions a document says it uses or requires, in name order. */
export const usedExtensions = (json: GltfJson): string[] =>
  [...new Set([...namesIn(json.extensionsUsed), ...namesIn(json.extensionsRequired)])].sort();

/** The extensions that keep Godot from importing the document, or from reading its numbers. */
export function unreadByGodot(json: GltfJson): string[] {
  const required = new Set(namesIn(json.extensionsRequired));
  return usedExtensions(json).filter(
    (name) => STORED_OTHERWISE.has(name) || (required.has(name) && !GODOT_READS.has(name)),
  );
}

/** Refuse a document whose extensions Godot can't read, or a rewrite would lose. */
export function checkExtensions(json: GltfJson): void {
  const used = usedExtensions(json);
  const stored = used.filter((name) => STORED_OTHERWISE.has(name));
  if (stored.length) throw new ModelRefused(Refusal.GodotCannotRead, MESSAGE.Stored(stored.join(", ")));
  const unread = unreadByGodot(json);
  if (unread.length) throw new ModelRefused(Refusal.GodotCannotRead, MESSAGE.Required(unread.join(", ")));
  const lost = used.filter((name) => !CARRIED_NAMES.has(name));
  if (lost.length) throw new ModelRefused(Refusal.WouldLose, MESSAGE.Lost(lost.join(", ")));
}
