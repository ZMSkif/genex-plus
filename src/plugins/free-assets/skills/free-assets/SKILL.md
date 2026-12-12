# Free CC0 assets from Poly Haven

Poly Haven's library is public domain (CC0): free for any use, commercial included, no credit
required. It holds realistic props and furniture, rocks, plants and trees, PBR ground, wall and
wood materials, and HDRI skies. It has no characters, creatures or stylized low-poly kits.

## When to use it

- Before generating or modelling a prop, material or sky the game needs, call
  `free-assets__search` with two or three plain words (`wooden crate`, `forest ground`,
  `sunset sky`). Take a match that fits the game's look; generate only what the library lacks.
- Keep the game's look in one style: a realistic Poly Haven asset next to stylized generated ones
  stands out. When the game has an art bible, follow it over a close match.

## Bringing one in

- `free-assets__add {"id": "<id from search>"}` downloads it into the game's assets with a
  `LICENSE.txt` and a `provenance.json` (each file's address, size and sha256), and answers
  `files` and `main`, the file to use. Every file is checked against Poly Haven's listing before
  any reaches the game; a refusal (`corrupt`, `refused`, `too-large`, `too-slow`) leaves nothing
  behind, so try again once, or a lower resolution, before making the asset another way.
- Resolution: `1k` by default. Ask for `2k` only for a hero asset seen up close and `4k` only when
  the person asks; a 4k texture set can weigh hundreds of MB.
- Adding the same id at the same resolution again answers the files already there: never copy or
  rename them by hand, and never delete `LICENSE.txt` or `provenance.json`.

## Using the files

- Model: `main` is a `.gltf` with its `.bin` and textures beside it; keep them together. Godot
  imports it on its next scan: instance the `.gltf` as a scene. A web game loads it with
  three.js's `GLTFLoader`.
- Texture: JPEG maps named by role (`_diff` colour, `_nor_gl` OpenGL normal, `_rough`, `_ao`,
  `_arm` AO/roughness/metal, `_disp` height). In Godot put them on a `StandardMaterial3D`
  (normal map from `_nor_gl`); in three.js on a `MeshStandardMaterial`.
- Sky: one `.hdr`. In Godot use it as a `PanoramaSkyMaterial` panorama in the `WorldEnvironment`;
  in three.js load it with `HDRLoader` (`RGBELoader` is its deprecated old name) as the
  scene's environment and background.
- When the game keeps a credits or asset log, add a line: title, author, "Poly Haven, CC0".
