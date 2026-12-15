# Mixamo: humanoid animations and characters

Adobe Mixamo has 2,317 motion-captured humanoid animations (idles, walks, runs, jumps, sword and
shield attacks, blocks, hits, deaths, spells, dances) and 114 rigged characters.

| The game needs | Use |
| --- | --- |
| An animation | `mixamo__search-animations`, then `mixamo__add-animation` |
| A ready humanoid (a stand-in, a crowd, a test dummy) | `mixamo__search-characters`, then `mixamo__add-character` |
| A rig for the game's own model | Blender: the Blender Production plugin, as below |
| A clip that walks on the spot, or cut or faster | Blender, as below |

None of these needs a browser or a sign-in.

## Animations from the library

1. `mixamo__search-animations` with one to three words: `sword shield slash`, `great sword`, `run`,
   `death`. Every word must match, so drop a word when little comes back. An empty query lists all
   2,317. Each answer has an `id`, a title, a description and its length in seconds.
   Mixamo's own words: `idle`, `walk`, `run`, `strafe`, `turn`, `jump`, `roll`, `dodge`, `block`,
   `impact` or `hit` (being hit), `death` or `dying`, `slash`, `attack`, `combo`, `kick`, `cast`.
2. Keep a character's animations in one family: `sword and shield` has its own idle, walk, run,
   strafes, jump, attacks, block, impact and death, all from one stance. Mixing families makes the
   stance jump between clips.
3. `mixamo__add-animation` with the `id`, once for each animation, and `name` as the game calls it
   (`hero_slash`). It delivers the FBX without a character and answers its path in the game.
4. The person can look at every animation from four sides and add it on the Mixamo page (the Mixamo
   button of the game). When the choice is one of taste, name two or three
   candidates by title and ask them to look there.

What a library file holds: Mixamo's 65-bone skeleton (`mixamorig:Hips` and so on) with one
animation at 30 frames a second. It has no mesh, and no sword or shield either: hang the game's own
weapon on the hand bone with a BoneAttachment3D and set its grip. A clip may move the Hips forward
(there is no In Place here): when the game's code moves the character, keep the Hips' height and hold
its X and Z at their first key, or use Godot's root motion.

## The game's own character: the rig is made in Blender

The Blender Production plugin does it on this computer, with no site in between. Its
`rigging-and-animation` skill has the whole order; in short:

1. A skeleton in the model: `skills/rigify_build` (Rigify fitted to the mesh, then a game skeleton),
   or the CloudRig or Bulletproof Retarget add-on in a script.
2. `skills/bind_mesh`, then `skills/rig_check` and `skills/stress_poses` until elbows, knees, shoulders
   and hips bend well.
3. Bring the clips in here with `mixamo__add-animation`, put one beside the character with
   `genex/assemble`, and move it onto the character's skeleton with `skills/retarget`: `--in-place` for a
   clip the game's code moves itself (CharacterBody3D), which is nearly always for walking and running.
4. Export one GLB with all the clips.

A character that already has Mixamo's bone names (from `mixamo__add-character`, or `tripo__rig` with
`spec: "mixamo"`) needs no step 1 to 3: every clip plays on it through one BoneMap, as below.
A library character whose `hasAllBones` is false lacks some finger or toe bones; its body moves the same.

## In a Godot game

Godot 4.3 and later import FBX themselves (the ufbx importer); the FBX goes in as it is. Godot's
importer turns `mixamorig:Hips` into `mixamorig_Hips`: every bone keeps Mixamo's name with `_` for
`:`. Retargeting is set in files, no editor needed:

1. Write one BoneMap for every Mixamo file, `res://assets/mixamo_bone_map.tres`:

   ```
   [gd_resource type="BoneMap" format=3]

   [sub_resource type="SkeletonProfileHumanoid" id="profile"]

   [resource]
   profile = SubResource("profile")
   bone_map/Hips = &"mixamorig_Hips"
   bone_map/Spine = &"mixamorig_Spine"
   bone_map/Chest = &"mixamorig_Spine1"
   bone_map/UpperChest = &"mixamorig_Spine2"
   bone_map/Neck = &"mixamorig_Neck"
   bone_map/Head = &"mixamorig_Head"
   bone_map/LeftShoulder = &"mixamorig_LeftShoulder"
   bone_map/LeftUpperArm = &"mixamorig_LeftArm"
   bone_map/LeftLowerArm = &"mixamorig_LeftForeArm"
   bone_map/LeftHand = &"mixamorig_LeftHand"
   bone_map/LeftUpperLeg = &"mixamorig_LeftUpLeg"
   bone_map/LeftLowerLeg = &"mixamorig_LeftLeg"
   bone_map/LeftFoot = &"mixamorig_LeftFoot"
   bone_map/LeftToes = &"mixamorig_LeftToeBase"
   ```

   and the same eight Left lines again for Right. Fingers follow Mixamo's names:
   `LeftThumbMetacarpal`, `LeftThumbProximal`, `LeftThumbDistal` are `mixamorig_LeftHandThumb1`,
   `2`, `3`; `LeftIndexProximal`, `LeftIndexIntermediate`, `LeftIndexDistal` are
   `mixamorig_LeftHandIndex1`, `2`, `3`; Middle, Ring and Little (Mixamo's Pinky) the same way. Map a
   finger only when the imported skeleton has it.
2. After the first import, each FBX has a `.fbx.import` beside it. Find its skeleton's path in the
   imported scene (Mixamo's is `Armature/Skeleton3D`) and set, in place of `_subresources={}`:

   ```
   _subresources={
   "nodes": {
   "PATH:Armature/Skeleton3D": {
   "retarget/bone_map": Resource("res://assets/mixamo_bone_map.tres"),
   "retarget/remove_tracks/unmapped_bones": 2
   }
   }
   }
   ```

   Its bones are then the profile's (`Hips`, `LeftUpperArm`…) and the skeleton is the unique node
   `%GeneralSkeleton`.
3. For each animation, also set `importer="animation_library"` and
   `type="AnimationLibrary"` in its `.import`. It loads as an AnimationLibrary whose tracks name
   `%GeneralSkeleton:<bone>`, so it plays on any character imported with the same BoneMap: add it to
   the character's AnimationPlayer (`add_animation_library("mixamo", load("res://…/run.fbx"))`).
4. `godot__check` reimports; then `godot__screenshot` with the character playing, and
   `godot__run-scene` with keys to see that walking plays the walk.

Loop idle, walk and run clips: set the animation's loop mode in code (`Animation.LOOP_LINEAR`) or
name the clip ending in `loop`.

## In a web game (three.js)

three.js reads Mixamo's FBX itself: `FBXLoader` (`three/addons/loaders/FBXLoader.js`) loads the
character with its skeleton, and an animation file's `animations[0]` plays on it through
`AnimationMixer` (Mixamo's bone names match from file to file). If the character comes out a
hundred times too big, the file is in centimetres: scale it by 0.01.

## Mixamo's own site

Only when the person asks for mixamo.com itself. The plugin's browser tools
(`mixamo-chrome__navigate_page`, `__take_snapshot`, `__click`, `__fill`, `__wait_for`) drive the person's
Chrome at `https://www.mixamo.com/#/`; every animation is downloaded on the character shown on the
right, as FBX (binary), 30 frames per second, Without Skin. Then `mixamo__downloads` lists what was saved
and `mixamo__import-download` brings it in: `file` as listed, `name` without extension, `kind`
`character` or `animation`.

- A login page, a captcha or any security prompt: stop and ask the person to deal with it in Chrome.
- Never read, copy or export cookies or tokens, never type a password, never call Mixamo's or Adobe's
  web endpoints yourself: only the site's own buttons, one short list of files at a time.
- A browser tool that cannot reach Chrome: ask the person to open `chrome://inspect/#remote-debugging`,
  turn remote debugging on, and allow the connection when Chrome asks. The Browser section on the Mixamo
  plugin's page checks Chrome in one press.

## Licence

Adobe's Mixamo FAQ: characters and animations may be used royalty free in personal, commercial and
non-profit projects, video games included. It gives no right to share or sell the files on their
own: keep the raw FBX out of public repositories and asset packs (ship them inside the built game).
Every file's `provenance.json` says where it came from; list Mixamo in the game's credits.
