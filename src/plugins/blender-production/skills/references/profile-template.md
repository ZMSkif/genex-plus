# Template: the project profile

Copy everything below the line into `docs/art/blender-profile.md` in the game and replace every value.
The values shown belong to an invented example. Write `unknown` where nobody has decided.

---

# Blender profile

## Target

- Engine: Godot 4, one `.glb` per asset
- Devices: mid-range PC; phones later
- Camera in play: third person, 4 to 8 m away

## Budgets

| Asset | Triangles | Materials | Textures |
|---|---|---|---|
| Main character | 20,000 | 2 | 2048 |
| Other character | 10,000 | 1 | 1024 |
| Prop in the hand | 3,000 | 1 | 1024 |
| Environment piece | 1,500 | 1, shared | trim sheet 2048 |

## Scale and axes

- 1 unit is 1 m; the main character is 1.75 m
- Feet on the ground at the origin; the front looks along -Y in Blender (+Z in Godot)
- Transforms applied before export

## Skeleton

- Master: `assets/src/rig/base.blend`, armature `Rig`
- Bones: `hips`, `spine`, `chest`, `neck`, `head`, `upper_arm.L` … `foot.R`
- At most 4 bones per vertex
- Sockets: `socket_hand_r` (bone `hand.R`), `socket_back` (bone `chest`)

## Held items

| Item | Grip | Working edge, as `genex/clip_check` takes it | Agreed |
|---|---|---|---|
| `Sword` | `socket_hand_r`, blade along the socket's Y | `sword:-X=hand.R:0,0,1` | person, from side and top views, version 3 |

## Motion

- Parts every clip is checked with: `head=Body:neck,head`, `torso=Body:hips,spine,chest`, `hand.R=Body:hand.R*`, …, `sword=Sword`
- Feet: `foot.L`, `foot.R`; floor at 0; limbs: `arm.R=upper_arm.R,forearm.R,hand.R`, …
- Speed the game gives the character, in metres a second: `walk-loop` 1.5
- Limits that differ from the tool's own, with the reason: none
- Accepted from the game's camera: clip, version, date

## Names

- Files `<kind>_<name>`; meshes `SM_` fixed, `SK_` skinned; materials `M_`; textures `T_<name>_<map>`
- Clips: `idle-loop`, `walk-loop`, `jump`

## Style

- Painted colour, rough surfaces, thick shapes; no photo textures
- References: `docs/art/references/`

## Control views

- Angles: front, left, back, three quarters from above, and the game's own camera
- Frames: first, middle and last of each clip, and the hardest pose
- Light: the same neutral light every time

## Known problems

- None yet. Write each with the asset, the version and what avoids it.
