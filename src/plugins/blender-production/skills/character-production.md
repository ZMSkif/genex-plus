# One asset, from reference to the game

The stages of a character and the gate each must pass. Props, weapons and environment pieces use the
same stages with other gates: `skills/references/other-assets.md`. Tool ids are for
`blender-production__run-tool`; read `overview` first. Sequences for other kinds of work:
`vendor/blender-skills/skills/blender-workflow-recipes/SKILL.md`.

## Before the first stage

1. **Project profile.** Read `docs/art/blender-profile.md` in the game. When it is missing, create it from
   `skills/references/profile-template.md` and fill in what the game already shows (its Godot project, delivered
   models, art documents). Ask the person only for what the game can't answer, in one short message.
   A value nobody gave is written `unknown`, never invented.
2. **Production log.** Read `docs/art/production/<asset>.md`, or start it from
   `skills/references/log-template.md`. It is how the next chat, or another agent, knows what was tried.
3. **The master.** Find the asset's newest `.blend` and note its sha256 (every answer gives it). Never edit
   a file someone else made: each tool run leaves a new version and the master stays as it was. Keep
   source `.blend` files in a folder with an empty `.gdignore` file, or Godot tries to import them.

## Stages

Go on only when a stage's gate is met, or the person accepts the gap in words; log which it was.

| Stage | Work | Gate and the tool that shows it |
|---|---|---|
| 1. Reference | Collect front, side and back views; note what no picture shows | The person agreed the references. `image-to-3d/init_master` sets them up at scale |
| 2. Blockout or import | Model it, or bring a generated or bought mesh in | Height and proportions match the profile: `skills/env_report`. Outline against the reference: `image-to-3d/review_render` (`silhouette`), then `genex/compare` |
| 3. Retopology and UVs | A mesh that bends at the joints, one clean UV layout | `skills/qa_check` passes; triangles within the profile's budget: `skills/mesh_stats`; even texel density: `skills/texel_density` |
| 4. Rig and weights | The profile's skeleton, at most 4 bones per vertex | `skills/rig_check` passes; `skills/stress_poses`, then pictures of shoulders, elbows, hips and knees |
| 5. Rough motion | Every clip blocked out, in flat colours, held items in the hand | **The person accepted every clip**, seen from the game's camera at game speed: see below. Nothing after this stage starts before |
| 6. Clean motion | The accepted clips, with the profile's names and frame rate | `genex/clip_check` on each clip, its `not_covered` read and looked at; `skills/loop_check` for every loop; pictures of the worst frames; the clip watched again |
| 7. Materials and bake | Detail into normal, AO and colour maps | No missing textures (`skills/qa_check`); seams and projection errors looked for up close: `image-to-3d/review_render` (`material`) |
| 8. Clothing and hair | Layers that follow the body | `skills/garment` with `check` over the clips' frames, then a look at each warned place from several angles |
| 9. Quality | The whole asset again after every fix | `skills/qa_check` and `image-to-3d/validate` pass on the version being delivered, not an earlier one |
| 10. Optimisation | Materials joined, texture sizes, LODs only where Godot's own are not enough | Budgets met and the outline unchanged at game distance: `genex/compare`, before against after |
| 11. Export | One `.glb` for Godot | `skills/references/godot-export.md` |
| 12. Load it back | The delivered file in an empty scene, then in Godot | `skills/check_export` with the source objects and several frames, `image-to-3d/roundtrip`, then the model in the running game |

## Rough motion first

Finished materials, cloth and steady feet are lost work when the blow itself does not read.

1. **Recorded motion before hand-keying.** Look for each clip in a library first: the Mixamo plugin, when it is
   on, brings clips in; `genex/assemble` puts one beside the character and `skills/retarget` moves it onto the
   game's skeleton. Key by hand what no library has.
2. Block out **all** the clips, not one to perfection: only the main poses, the timing and the held item.
3. Put them into the game as they are and play them there, from its camera and at its speed. Pictures of
   single frames do not answer whether a blow reads.
4. Ask the person about each clip by name, and log each answer with the version. What is refused goes back
   to its main poses, not to polishing.
5. An accepted clip is changed only for a named defect. Show it again afterwards: the acceptance was for the old one.

## When the person moves something by hand

Their pose is the answer to a question you could not settle. Agree on it: they set a key and save the file.

1. Before anything else, compare their file with the version you gave them: every bone and object, at the frames
   they keyed, rotations and places (`run-script`, with the other file in `inputs`).
2. Name the differences to them in plain words ("the right elbow came forward, the grip turned"), all of
   them, not only the one they spoke of.
3. Go on **from their file**. Never rebuild the clip from your own script over it. When a later step has to
   change what they set, ask first.

## How to judge

- **Never by one frame or one angle.** Compare before and after from the same camera, the same light and
  the profile's control frames.
- **A clean report approves nothing about the look.** Numbers find defects; they do not see a dull face.
- **Prove that a check can fail.** Before trusting a new check, show it a broken sample (delete a weight,
  shift a layer) and see it complain.
- **A check that looked at nothing is not a pass.** Read which objects and collections an answer covered. A test
  for parts going through each other that leaves the hand out says nothing about the hand.
- **Parts that do not touch can still be wrong.** An arm twisted past its joint and a blade held the wrong way
  round go through nothing.
- **A warning is a place to look, not an order to delete.** Geometry that comes close to another layer may
  be right; look from several sides before removing it, and keep the version from before.
- **Shape keys, hidden parts and animation are lost silently.** They count only when the file that was
  loaded back still has them.
- Say what was not checked: which clips, which distance, which device.

## What only the person approves

The likeness and style, the face, how the silhouette reads in the game, how motion feels, and any gap left
in a gate. Show pictures from the profile's angles with one plain question. Log their answer with the
version it was about: an approval does not carry over to a later version.

## When something fails twice

Stop repeating it. Log both attempts with what was seen, go back to the stage that caused it (bad
deformation is usually topology or weights, not the clip), and change one thing at a time.
