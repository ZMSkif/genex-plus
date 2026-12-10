# Style lock

A game looks like one game when every generated asset follows the same few rules.

1. Before the first generation in a game, read `docs/design/art-bible.md`. If it is not there,
   write it with the person's idea in mind and show it to them in two or three lines: a style
   line (for example "low-poly, flat shading, warm palette, soft rim light"), a palette of 4 to 6
   hex colors, the camera and scale (one Godot unit = one meter, characters about 1.7 m), and what
   to avoid ("no photo textures, no text in images").
2. Start every prompt to an image, 3D, texture or sprite generator with the style line, then the
   asset itself. Keep the same negative terms in every prompt.
3. For a series (enemies, props, tiles), generate one, get the person's yes on it, and use it as
   the reference image for the rest when the source takes one.
4. When the person changes the look, change the art bible first, then regenerate what no longer
   fits. Never mix two styles silently.
