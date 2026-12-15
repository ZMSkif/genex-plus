# Mixamo: humanoid characters and animations

Adobe Mixamo (mixamo.com) has free humanoid characters, an auto-rigger for a humanoid model of your
own, and thousands of motion-captured animations (walk, run, jump, attacks, idles, deaths). It is
free with an Adobe ID (not with an Enterprise or Federated ID) and has no API: you work on the site
in the person's own signed-in Chrome and bring each FBX in from their Downloads folder.

## In the person's Chrome

The plugin's browser tools (`mixamo-chrome__navigate_page`, `__take_snapshot`, `__click`, `__fill`,
`__upload_file`, `__wait_for` and the like) drive the person's Chrome. Use them only when the
person asked for characters or animations, and press only the site's own buttons.

1. Open `https://www.mixamo.com/#/`. If the page shows Log In and Sign Up for Free, or lands on
   Adobe's sign-in page (`auth.services.adobe.com`), stop and ask the person to log in in that same
   Chrome with their Adobe ID; Adobe sends them back to Mixamo. Then open the address again: signed
   in, the top right corner holds their account's menu instead of Log in.
2. The character comes first: every animation is downloaded on the character shown on the right.
   - Mixamo's own: Characters, pick one (Y Bot and X Bot are plain test dummies).
   - The game's own humanoid (a Tripo, Hunyuan or Blender model): UPLOAD CHARACTER, upload its FBX,
     OBJ or a ZIP of it with its textures (`__upload_file`), then place the markers the page asks
     for (take a snapshot to see them) and go on. The auto-rigger takes a humanoid in
     a T- or A-pose with no props, wings or tails, centred at the origin.
     A model from `tripo__rig` with `spec: "mixamo"` is rigged with Mixamo's bone naming (Tripo's
     docs): Mixamo animations should fit it with the same BoneMap, without the upload. Check that its
     bone names match before relying on it.
3. Animations: search by what the game needs ("running", "sword slash", "idle"). On the right,
   adjust it if needed; tick In Place for a locomotion clip the game's code moves itself
   (CharacterBody3D), which is nearly always.
4. Download. In the dialog take FBX (binary), 30 frames per second, and With Skin for the
   character itself (once, usually on its idle or T-pose), Without Skin for every other animation;
   take a snapshot first and use the labels the dialog shows. Press Download; Chrome saves the file to Downloads.
5. `mixamo__downloads` lists the fresh FBX files there; `mixamo__import-download` brings each into
   the game: `file` as listed, `name` without extension (`hero`, `hero_run`), `kind` `character` or
   `animation` as chosen under Skin, `motion` (the animation's name on Mixamo) and `character`.

Mixamo keeps only the last uploaded character: download what the game needs before uploading
another.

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
3. For each animation (Without Skin), also set `importer="animation_library"` and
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

## Hard rules

- A login page, a captcha, a "verify you are human" check or any security prompt: stop and ask the
  person to deal with it in Chrome, then continue. Never try to solve or get around one.
- Never read, copy or export cookies or tokens, never type a password, never call Mixamo's or
  Adobe's web endpoints yourself in the browser: only the site's own buttons.
- Act only on the person's request, one character or a short list of animations at a time, as the
  person would press the buttons; never download the library in bulk.
- A browser tool that cannot reach Chrome (it times out or says it could not connect): tell the
  person to open `chrome://inspect/#remote-debugging` in Chrome, turn remote debugging on, and
  allow the connection when Chrome asks. The Browser section on the Mixamo plugin's page checks
  Chrome in one press.

## Licence

Adobe's Mixamo FAQ: characters and animations may be used royalty free in personal, commercial and
non-profit projects, video games included. It gives no right to share or sell the files on their
own: keep the raw FBX out of public repositories and asset packs (ship them inside the built game).
Every file's `provenance.json` says where it came from; list Mixamo in the game's credits.
