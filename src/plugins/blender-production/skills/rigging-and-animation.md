# Skeletons, motion, faces, clothing and simulation

Read `overview` first: it says how a tool is run. Open the reference for the work at hand, not all of them.

| Work | Reference | Tools |
|---|---|---|
| Skeleton, weights, hard poses | `vendor/blender-skills/skills/blender-character-rigging/SKILL.md` | `skills/rig_check`, `skills/bind_mesh`, `skills/rigify_build`, `skills/stress_poses` |
| Clips, retargeting, loops | `vendor/blender-skills/skills/blender-animation/SKILL.md` | `skills/retarget`, `skills/bake_action`, `skills/loop_check`, `genex/clip_check` |
| Face shapes and lip sync | `vendor/blender-skills/skills/blender-facial-shapekeys/SKILL.md` | `skills/shapekeys` |
| Clothes over a body | `vendor/blender-skills/skills/blender-clothing/SKILL.md` | `skills/garment` |
| Hair, fur, hair cards | `vendor/blender-skills/skills/blender-hair-grooming/SKILL.md` | `skills/groom` |
| Cloth, rigid bodies, baking motion to keys | `vendor/blender-skills/skills/blender-simulation/SKILL.md` | `skills/sim_setup` |

- Fix the mesh first: a joint with too few loops cannot be weighted well.
- Keep the project profile's bone names and bone count. Every clip of a game must fit one skeleton.
- Retargeting works on two armatures in one scene: bring both in with `genex/assemble`. Read the bone
  map it proposes (`show-map`) before you use it.
- Look for a recorded clip before you key one by hand: the Mixamo plugin, when it is on, then `skills/retarget`.
- `genex/clip_check` measures one clip: contacts, floor, foot slide, twist, jumps, the held item's edge. See below.
- A `.glb` carries bones and shape keys, not simulations, hair strands or constraints: bake motion to
  keys and turn hair into cards.
- Judge motion in motion. Single frames hide sliding feet, pops and a shirt that flickers.
- A warning that a shirt is near the body is a place to look from several sides, not a face to delete.

## Rigging a humanoid, from mesh to clips

This is the way to rig the game's own character: on this computer, with Rigify and add-ons, and no site.
Work through it in order; each step saves the file the next one reads.

1. **Mesh.** One upright body in a T- or A-pose, facing -Y, feet at 0, scale applied, loops at the joints.
   Weapons, hair and loose parts are objects of their own.
2. **Skeleton.** `skills/rigify_build` with `add: basic_human`, `fit: Body`, and `no-face` when the face does
   not move. It sets the height only. **The joints are yours to place**: draw the body from the front and the
   side, read where wrists, elbows, shoulders, hips, knees, ankles and the neck are, and move the metarig's
   edit bones there with a script (one side, then symmetrize). Draw again with the bones showing through, and
   go on only when each joint sits inside the body where it bends. Keep elbows and knees slightly bent.
3. **Control rig and game skeleton.** `skills/rigify_build` again with `generate` and `game-skeleton`. The first
   is for posing, the second is what the game gets. A CloudRig character works the same way in a script with
   the `cloudrig` add-on (`skills/references/add-ons.md`), when the project already uses it.
4. **Weights.** `skills/bind_mesh` on the game skeleton, then `skills/rig_check`. Fix what it names; the
   `easyweight` add-on tidies and mirrors, `mesh_data_transfer` copies weights onto clothes or a new mesh.
5. **Hard poses.** `skills/stress_poses`, drawn from two sides. Elbows, knees, shoulders, hips and neck must hold
   their volume. Back to the weights, or to the loops, until they do.
6. **Clips.** The Mixamo plugin brings them in as FBX. `genex/assemble` puts one beside the character,
   `skills/retarget` moves it onto the game skeleton (`show-map` first; `in-place` for a clip the game moves).
   For many clips at once, the `bulletproof_retarget` add-on in one script.
7. **Check and export.** `genex/clip_check` on each clip, then one `.glb` with them all (`skills/references/godot-export.md`).

**A character that already has Mixamo's skeleton** needs no new one: its clips fit as they are. To change such a
clip by hand, the `mixamo_rig` add-on builds controls over that skeleton and bakes the result back.

## Checking a clip

`run-tool {"tool": "genex/clip_check", "file": "assets/hero-v004.blend", "arguments": {"object": "Rig", "action": "attack", "parts": ["head=Body:head", "torso=Body:hips,spine*", "hand.R=Body:hand.R*", "sword=Sword"], "items": ["sword"], "feet": ["foot.L"], "limbs": ["arm.R=upper_arm.R,forearm.R,hand.R"], "floor": 0, "edge": "sword:-X=hand.R:0,0,1", "strike": [8, 12]}}`

- Name **every** part, both hands and each finger chain (`hand.R*`) included. Keep the list in the project profile, so every
  chat checks the same.
- Read `not_covered` first. What it lists was not measured, whatever the rest says; look at those places yourself.
- The limits are places to look, not anatomy. A twist under the limit can still be an arm no person has.
- `worst_frames` are for your eyes: draw each from several sides. `skills/render_batch` draws whole frames only;
  when a defect is at 12.5, look at 12 and 13, and draw 12.5 with a script of your own.
- A clip that walks on the spot needs `move`, the speed the game gives the character, or its feet are said to slide.
- `cut_short` means the time ran out: call again with the frames it names, or fewer parts.
- It never approves a clip. The person does, in motion, from the game's camera.
