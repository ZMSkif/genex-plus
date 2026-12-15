# From reference pictures to a model

A strict way to build from a picture: proportions first, every step compared with the reference from the
same camera. Read `overview` first, then the method: `vendor/blender-game-skills/skills/blender-image-to-3d/SKILL.md`. Its tools are `image-to-3d/…` here.

Also there: `vendor/blender-game-skills/skills/blender-image-to-3d/references/categories.md` (what matters for characters, vehicles, buildings, props),
`vendor/blender-game-skills/skills/blender-image-to-3d/references/rigging-animation.md`, `vendor/blender-game-skills/skills/blender-image-to-3d/references/delivery-and-acceptance.md` and
`vendor/blender-game-skills/skills/blender-image-to-3d/references/blender-5-notes.md`.

What is different here:

- `image-to-3d/init_master` makes the first scene from the pictures. The building itself, which the method
  does in scripts of its own (`build/NN_<phase>.py`), is one `blender__model` script that grows from phase
  to phase and gives a `.glb`: it takes no `.blend`. `build_template.py` is not shipped.
- Put that `.glb` beside the references with `genex/assemble`: the master first, then the model into `LOW`.
- The method names collections: `LOW`, `HIGH`, `RIG_DEF`, `SOCKETS`, `COLLISION`. An imported `.glb` is
  sorted into them by object kind; a `.blend` must have them, and `notes` says when one is missing.
- `compose_review.py` is `genex/compare`: `{"first": ["<reference>"], "second": ["<render>"]}` gives a sheet and how far the outlines agree.
- What no picture shows is a guess: list it for the person.
- The finished model goes on through `character-production`.
