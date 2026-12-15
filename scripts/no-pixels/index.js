/**
 * `@gltf-transform/functions` imports ndarray-pixels for the few steps that decode a picture
 * (resizing, palettes, solid colours), and the real one installs sharp, a native library of tens of
 * megabytes. Asset Optimizer runs none of those steps, so package.json overrides ndarray-pixels with
 * this one: a step that asks for pixels after all stops with these words.
 */
const refuse = () =>
  Promise.reject(new Error("Asset Optimizer reads no pixels: resize textures in Godot's import settings."));

/** A picture's pixels: never here. */
export const getPixels = refuse;
/** A picture from pixels: never here. */
export const savePixels = refuse;
/** The ways `ndarray-lanczos` resizes, for the plugin's bundle, where this file stands in for it too. */
export const [lanczos2, lanczos3] = [refuse, refuse];
/** An array of pixels, as `ndarray` makes one. */
export default refuse;
