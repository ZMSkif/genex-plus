# Mixamo: humanoid characters and animations

Adobe Mixamo (mixamo.com) has free humanoid characters, an auto-rigger for a humanoid model of your
own, and thousands of motion-captured animations (walk, run, jump, attacks, idles, deaths). It is
free with an Adobe ID (not with an Enterprise or Federated ID) and has no API: you work on the site
in the person's own signed-in Chrome and bring each FBX in from their Downloads folder.

## In the person's Chrome

The plugin's browser tools (`mixamo-chrome__navigate_page`, `__take_snapshot`, `__click`, `__fill`,
`__upload_file`, `__wait_for` and the like) drive the person's Chrome. Use them only when the
person asked for characters or animations, and press only the site's own buttons.

1. Open `https://www.mixamo.com/#/`. If the page shows Log In and Sign Up for Free, stop and ask
   the person to log in in Chrome with their Adobe ID.
2. The character comes first: every animation is downloaded on the character shown on the right.
   - Mixamo's own: Characters, pick one (Y Bot and X Bot are plain test dummies).
   - The game's own humanoid (a Tripo, Hunyuan or Blender model): UPLOAD CHARACTER, upload its FBX,
     OBJ or a ZIP of it with its textures (`__upload_file`), then place the chin, wrists, elbows,
     knees and groin markers the page asks for and press Next. The auto-rigger takes a humanoid in
     a T- or A-pose with no props, wings or tails, centred at the origin.
     A model from `tripo__rig` with `spec: "mixamo"` already has Mixamo's bone names: it needs no
     upload, and Mixamo animations retarget onto it directly.
3. Animations: search by what the game needs ("running", "sword slash", "idle"). On the right,
   adjust it if needed; tick In Place for a locomotion clip the game's code moves itself
   (CharacterBody3D), which is nearly always.
4. Download. In the dialog: Format FBX Binary (.fbx), Frames per Second 30, and Skin With Skin for
   the character itself (once, usually on its idle or T-pose), Without Skin for every other
   animation. Press Download; Chrome saves the file to Downloads.
5. `mixamo__downloads` lists the fresh FBX files there; `mixamo__import-download` brings each into
   the game: `file` as listed, `name` without extension (`hero`, `hero_run`), `kind` `character` or
   `animation` as chosen under Skin, `motion` (the animation's name on Mixamo) and `character`.

Mixamo keeps only the last uploaded character: download what the game needs before uploading
another.

## In a Godot game

Godot 4.3 and later import FBX themselves (the ufbx importer), so the FBX goes in as it is.

- The character (With Skin): select it, open Advanced Import Settings, select its Skeleton3D, and
  under Retarget set Bone Map to a new BoneMap with the profile SkeletonProfileHumanoid. Godot maps
  Mixamo's bones (`mixamorig:Hips` and the rest) by their names; a bone the map shows in red or
  magenta is wrong or missing: set it by hand. Reimport.
- Each animation (Without Skin): in the Import dock set Import As to Animation Library, then set the
  same BoneMap (save it once as a `.tres` and reuse it) under its Skeleton3D's Retarget, with Remove
  Tracks > Unmapped Bones set to Remove. Reimport. Add the libraries to the character's
  AnimationPlayer and play them by name.
- Keep Rest Fixer > Retarget Method at its default (Overwrite Axis) unless the pose comes out bent.
- Name looping clips (idle, walk, run) so they loop: set Loop Mode in the Import dock's animation
  options, or end the name in `loop`.
- Run `godot__check`, then `godot__screenshot` with the character playing, then
  `godot__run-scene` with keys to check that walking plays the walk.

## In a web game (three.js)

three.js reads Mixamo's FBX itself: `FBXLoader` (`three/addons/loaders/FBXLoader.js`) loads the
character with its skeleton, and an animation file's `animations[0]` plays on it through
`AnimationMixer` (Mixamo's bone names match from file to file). Mixamo works in centimetres: scale
the loaded character by 0.01 when the game is in metres.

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
