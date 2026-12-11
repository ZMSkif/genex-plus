# ElevenLabs: voice lines and sound effects

ElevenLabs makes speech (text to speech, many voices and languages) and sound effects (a text
description to a short sound, optionally looping). There are two ways to use it; pick by whether
the person saved an API key.

## With the API key

- `elevenlabs__voices` lists up to 100 of the account's voices (free, read-only); `search` narrows
  them ("old british narrator"). Pick one that fits the character; say which one you chose and why.
- `elevenlabs__speak` makes one line: `text` (at most 5000 characters), `voice` (a voice id),
  `name` (`guard_halt.mp3`), optional `model`: `eleven_multilingual_v2` (default),
  `eleven_v4` (most expressive), `eleven_v3` or `eleven_flash_v2_5` (half the price per character).
  A retired model (`eleven_turbo_v2_5`) is refused with `bad-model` naming its successor.
- `elevenlabs__sound-effect` makes one sound: `text` (plain description: what, material, distance,
  dry or reverberant), `name`, optional `seconds` (a number, 0.5–30), `loop: true` for ambience,
  `influence` (0–1). A loop is made with ElevenLabs' older sound model, the only one that loops.
- Each call spends the person's credits and asks them first. One call per sound the game needs;
  never batches "to have options". If they decline, don't ask again for the same thing.
- A `no-key` refusal means no key is unlocked: use the browser way below, or ask the person to
  save or unlock the key on the ElevenLabs plugin's page.
- Other refusals carry a code: `no-credits` (tell the person; don't retry), `no-permission` (the
  key lacks that endpoint; the person widens it in ElevenLabs), `voice-not-found` (list voices
  again), `rate-limited` (the plugin already waited and tried again; wait a minute), `timeout`,
  `api-unavailable` or `network`. After a `timeout` or `api-unavailable` on a paid call the
  sound may still have been made and charged: ask before trying again.

## Without a key: the person's own Chrome

The plugin's browser tools (`elevenlabs-chrome__navigate_page`, `__take_snapshot`, `__click`,
`__fill`, `__wait_for` and the like) drive the person's signed-in Chrome.

1. Sound effects: `https://elevenlabs.io/app/sound-effects`. Speech:
   `https://elevenlabs.io/app/speech-synthesis/text-to-speech`.
2. Take a snapshot, type the prompt or line into the page's own text box, pick the voice or length
   with the page's own controls, and press its Generate button. Wait for the result to appear.
3. Press the result's own Download button. Chrome saves the file to Downloads.
4. `elevenlabs__downloads` lists the fresh audio files there; `elevenlabs__import-download` brings
   the one you just saved into the game (`file` as listed, `name` without extension, `kind`:
   `voice`, `sound-effect` or `music`, and `prompt`). A file whose bytes are not the audio its
   extension says is refused (`not-audio`).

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
