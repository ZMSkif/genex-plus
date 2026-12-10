# ElevenLabs: voice lines and sound effects

ElevenLabs makes speech (text to speech, many voices and languages) and sound effects (a text
description to a short sound, optionally looping). There are two ways to use it; pick by whether
the person saved an API key.

## With the API key

- `elevenlabs__voices` lists the account's voices (free, read-only). Pick one that fits the
  character; say which one you chose and why.
- `elevenlabs__speak` makes one line: `text`, `voice` (a voice id), `name` (`guard_halt.mp3`).
- `elevenlabs__sound-effect` makes one sound: `text` (plain description: what, material, distance,
  dry or reverberant), `name`, optional `seconds` (0.5–30), `loop` for ambience, `influence`.
- Each call spends the person's credits and asks them first. One call per sound the game needs;
  never batches "to have options". If they decline, don't ask again for the same thing.
- A `no-key` refusal means no key is unlocked: use the browser way below, or ask the person to
  save or unlock the key on the ElevenLabs plugin's page.

## Without a key: the person's own Chrome

The plugin's browser tools (`elevenlabs-chrome__navigate_page`, `__take_snapshot`, `__click`,
`__fill`, `__wait_for` and the like) drive the person's signed-in Chrome.

1. Sound effects: `https://elevenlabs.io/app/sound-effects`. Speech:
   `https://elevenlabs.io/app/speech-synthesis/text-to-speech`.
2. Take a snapshot, type the prompt or line into the page's own text box, pick the voice or length
   with the page's own controls, and press its Generate button. Wait for the result to appear.
3. Press the result's own Download button. Chrome saves the file to Downloads.
4. `elevenlabs__downloads` lists the fresh audio files there; `elevenlabs__import-download` brings
   the one you just saved into the game (`file` as listed, `name` without extension, `kind`,
   `prompt`).

## Hard rules

- A login page, a captcha, a "verify you are human" check or any security prompt: stop and ask the
  person to deal with it in Chrome, then continue. Never try to solve or get around one.
- Never read, copy or export cookies or tokens, never type a password, never call ElevenLabs'
  web endpoints yourself in the browser: only the site's own buttons.
- A browser tool that cannot reach Chrome (it times out or says it could not connect): tell the
  person to open `chrome://inspect/#remote-debugging` in Chrome, turn remote debugging on, and
  allow the connection when Chrome asks. The Browser section on the ElevenLabs plugin's page checks
  Chrome and the person's sign-in in one press.
- Licence: on the free plan, output is for non-commercial use with attribution to ElevenLabs; a
  paid plan allows commercial use. Every file's `provenance.json` says so. Mention it when the
  person plans to sell or publish the game, and list the files in the game's credits.

## In Godot

MP3 imports as `AudioStreamMP3`. For a looping sound set `loop = true` in its import settings
(`.import`), and play it with `AudioStreamPlayer` (UI, music) or `AudioStreamPlayer2D/3D` (in the
world). Keep voice lines short and one per file, named for what they say.
