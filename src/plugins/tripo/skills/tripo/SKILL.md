# Tripo 3D: models for the game

Tripo turns a text prompt into a 3D model (a GLB, textured with PBR maps by default) and can add a
skeleton to a model it made. There are two ways to use it; pick by whether the person saved an API
key.

## With the API key

- `tripo__balance` shows the account's balance (free, read-only). Check it before a run of models.
- `tripo__text-to-model` makes one model: `prompt` (what it is, its material and style, at most
  1024 characters), `name` (`treasure_chest.glb`), optional `texture: false` for a plain mesh
  (cheaper), `faceLimit` (a whole number of faces, 1000 to 1500000: about 50000-100000 for a
  game-ready prop, 10000-50000 for a web or mobile game), `negativePrompt` (what to avoid, at most
  255 characters) and `autoSize: true` (real-world size in meters). It waits for Tripo (a few
  minutes) and delivers the GLB into the game's assets. Its answer's `filesExpireAt` says until when
  Tripo keeps the task's files for `tripo__rig` and `tripo__fetch-task`.
- `tripo__rig` adds a skeleton to a model Tripo made in the last seven days: `task` (the task id
  from text-to-model's answer), `name`, optional `rigType` (`biped` by default; `quadruped`,
  `avian`, `serpentine` and the like for creatures) and, for a biped, `spec` (the bone names:
  `mixamo`, `unity`, `unreal`, `vrm` or `actorcore` to match the engine's humanoid animations). It
  suits a character standing in a plain pose.
- Each call spends the person's Tripo API credits and asks them first. One call per model the game
  needs; never batches "to have options". If they decline, don't ask again for the same thing.
- A `still-running` refusal means Tripo is still working: the task is paid for. Call
  `tripo__fetch-task` with its task id a few minutes later; it brings the model in and spends
  nothing new. Never start the same prompt again instead.
- A `create-unknown` refusal means Tripo did not say whether it started the task: it may be running
  and paid for. Check `tripo__balance` (frozen credits) and wait a few minutes; never send the same
  prompt again at once.
- A `no-key` refusal means no key is unlocked: use the browser way below, or ask the person to save
  or unlock the key on the Tripo 3D plugin's page. `key-refused` means the saved key no longer
  works; `no-balance` means the account needs a top-up.
- Any refusal that names a Tripo task id came after the task was paid for: bring it in with
  `tripo__fetch-task` and that id, never by making the model again.
- Before a task exists, `rate-limited` and `tripo-unavailable` mean Tripo is busy or failing: try
  once more a minute or two later, not in a loop. `content-rejected` means Tripo's content policy refused the prompt.
  `expired` means Tripo deleted the task's files (after seven days): make the model again only if
  the person agrees.

## Without a key: the person's own Chrome

The plugin's browser tools (`tripo-chrome__navigate_page`, `__take_snapshot`, `__click`, `__fill`,
`__wait_for` and the like) drive the person's signed-in Chrome. Use them only when the person asked
for a model, one model at a time.

1. Open `https://studio.tripo3d.ai/workspace/generate`. If the page shows a Sign in button, stop and
   ask the person to sign in in Chrome.
2. Take a snapshot, type the prompt into the page's own text box and press its Generate button.
   Wait for the model to finish (it can take a few minutes); say what you are waiting for.
3. Press the model's own Export button, choose GLB, and press Download. Chrome saves the file to
   Downloads.
4. `tripo__downloads` lists the fresh model files there; `tripo__import-download` brings the one
   you just saved into the game (`file` as listed, `name` without extension, `prompt`).

Studio work counts against the person's Tripo Studio plan, not the API key; the page shows what is
left.

## Hard rules

- A login page, a captcha, a "verify you are human" check or any security prompt: stop and ask the
  person to deal with it in Chrome, then continue. Never try to solve or get around one.
- Never read, copy or export cookies or tokens, never type a password, never call Tripo's web
  endpoints yourself in the browser: only the site's own buttons.
- Tripo's Acceptable Use Policy (section 6) forbids automated access except through its official
  API and tools. The browser way acts only on the person's explicit request, one model at a time,
  pressing the buttons they would press; for anything more, use the API key.
- A browser tool that cannot reach Chrome (it times out or says it could not connect): tell the
  person to open `chrome://inspect/#remote-debugging` in Chrome, turn remote debugging on, and
  allow the connection when Chrome asks. The Browser section on the Tripo 3D plugin's page checks
  Chrome in one press.

## Licence

- API output is made with paid credits and governed by Tripo's Terms of Service.
- On Tripo Studio, the pricing page labels free-plan output non-commercial, and the Terms of
  Service (5.2.1) say free-plan outputs are public; on a paid plan the person owns the output.
- Every file's `provenance.json` says where it came from. Mention the licence when the person
  plans to sell or publish the game, and list the models in the game's credits.

## In the game

A GLB loads as it is: three.js `GLTFLoader` in a web game, or Godot's own import (a scene with its
meshes, materials and, when rigged, its `Skeleton3D`). Without `autoSize` Tripo's models come in
real-world-ish size only by chance: scale them to the game's units after loading. Keep one model
per file, named for what it is.
