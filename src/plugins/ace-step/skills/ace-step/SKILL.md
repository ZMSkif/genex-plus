# ACE-Step: game music made on this computer

ACE-Step 1.5 makes whole music tracks from a text description, locally on the person's NVIDIA
GPU. It is free, needs no account, and its code and weights are MIT licensed: the music may ship in
a commercial game. Each track arrives in the game as an MP3 with a `provenance.json` beside it.

## Before the first track

- `ace-step__status` says whether this computer can run it. When `supported` is false, tell the
  person its `next` words as they are (no NVIDIA card with 4 GB, or an old driver) and use another
  way to get music. Don't retry.
- When it isn't installed, ask the person to press Install on the Music (ACE-Step) plugin's page
  (Settings › Plugins). It downloads 2.4 GB, then about 11.5 GB of model weights on the first start.
  You can't install it yourself.

## Making a track

- `ace-step__make-music` with `prompt`, `name` (`village_theme.mp3`) and optional `seconds`
  (10–240, default 60) and `lyrics`.
- Write the prompt as genre, mood, instruments, tempo and use: "calm fantasy village theme,
  acoustic guitar and flute, warm, 90 bpm, loopable background music". Concrete instruments and a
  bpm work better than adjectives alone.
- Leave `lyrics` out for instrumental music, which is what most game music should be. With lyrics,
  tag the sections: `[Verse]`, `[Chorus]`, `[Bridge]`.
- Ask for what the game needs: a 60–120 s loop for a level, 10–20 s for a stinger or a victory
  jingle. One call per track; don't make variations "to have options" unless the person asks.
- A track that should loop may not end exactly on its start. Fade or crossfade the loop point in
  the game's audio code rather than expecting a seamless file.

## Refusals

- `low-vram`: a game or another program holds the graphics card's memory, so ACE-Step wasn't started.
  Tell the person how much it needs and how much is free, as the message says, and carry on with
  other work. Don't close anything yourself and don't retry until they say there is room.
- `server-starting`: ACE-Step is still loading (its first start downloads its weights). Tell the
  person, carry on with other work, and try again in a few minutes.
- `server-failed`: ACE-Step stopped while starting; its log's end is in the message. Tell the
  person, who can look at the plugin's page.
- `not-ace-step`: another program uses port 8001. Ask the person to stop it.
- `bad-audio`: ACE-Step sent something that isn't an MP3, or a file too large; nothing was
  delivered. Try once more; then tell the person.
- `generation-failed` or `generation-timeout`: try once more with a shorter track; then tell the
  person. A timed-out track may still finish on the server, but it is not delivered: don't wait
  for it.
- `server-error`: ACE-Step's server answered with an error or not at all. Check `ace-step__status`
  and try once more; then tell the person.
- `bad-args` or `bad-name`: fix the arguments the message names.

After a track arrives, load it in the game and check that it plays where it should.
