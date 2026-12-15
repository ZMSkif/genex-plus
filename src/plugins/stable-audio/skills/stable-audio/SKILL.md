# Stable Audio: game sound effects made on this computer

Stable Audio 3 Small SFX makes short sounds from an English description, on the person's processor.
It is free and offline, and needs no account or graphics card. It makes sound effects only: for music
use the Music (ACE-Step) plugin, for voices another tool. The sounds belong to the person. Selling a
game made with them needs a free registration with Stability AI, which the plugin's page explains.

## Before the first sound

- `stable-audio__status` says whether it can work here. When it can't, tell the person its `next`
  words and carry on with other work; you can't install it yourself.
- Decide which sounds the game needs: those that tell the player something happened. A short sound
  for each action beats a long one, and silence beats a hum. Don't add ambience, loops or repeated
  beeps the person didn't ask for.

## Describing a sound

Write one line in English about one physical sound, in this order:

1. **Source**: what makes it. "old heavy revolver", "steel longsword", "leather boot".
2. **Action**: what happens, and to what. "single gunshot", "slices through air", "lands on gravel".
3. **Character**: two or three words. "sharp dry crack with a short low thump".
4. **Distance and room**: "close-mic, dry, no reverb". The game adds its own room.
5. **What must not be there**: "no music, no voice", and what the model would add by itself ("no
   gunshot" for a reload).

Name materials and movements, not feelings or game words: the model knows "red-hot iron pressed into
leather", not "epic debuff". Magic and interface sounds work best built from real things: embers,
stone, glass, cloth, a wooden click. "Hiss" and "burning" alone come out as plain static, so give
them an impact to start with.

| Sound | `seconds` | Example |
| --- | --- | --- |
| Shot | 0.6 | single gunshot from an old heavy revolver, sharp dry powder crack with a short punchy low thump, close-mic, outdoors, no reverb, no music |
| Hit on armour | 0.5 | bullet hitting a body in thick leather armour, short heavy thud with a leather slap, close-mic, dry, no gunshot, no music |
| Blade | 0.5 | steel sword cutting fast through air, thin bright whoosh, close-mic, dry, no impact, no music |
| Reload | 1.5 | hurried hands loading a revolver, brass cartridges dropping into steel chambers in quick succession, then a hard metal snap, close-mic, dry, no gunshot, no music |
| Spell | 1.5 | one heavy iron brand slammed into leather, deep dull thump, then coals crackle for a moment and die away, close-mic, dry, no voice, no music |
| Interface | 0.3 | small wooden latch click, soft and dry, close-mic, no beep, no music |

## Making it

- `stable-audio__make-sound` with `prompt`, `seconds`, `name` and usually `variants: 4`. Up to 1
  second gives one event; longer keeps several. It starts at its attack, ends where it dies away,
  and may be shorter than asked.
- `mono: true` for a sound placed in a 3D world. `format: "ogg"` for the web, `"wav"` for an engine.
- `loop: true` only for something steady, such as an engine or rain, and only when the game needs it.
- You can't hear the result. Ask the person to listen and pick; say what each file is for. Put only
  the chosen ones in the game and delete the rest.
- To change the length of a take they liked, use its `seed` with the same prompt: a different length
  may still change it. The same prompt, `seconds` and `seed` give the same sound.
- When none is right, change the wording, not only the seed: ask what is wrong (too long, too dull,
  wrong material) and change that part of the line.

## Layers

A strong sound is often two or three quiet ones played together. Make each separately, play them at
once in the game and set their volumes there: a shot is the crack plus a low thump; a sword hit is
the whoosh, the metal contact and the body; a spell is the impact plus embers dying away. Alternate
two or three variants of a sound that repeats often, with a small random pitch change, so it doesn't
tire the player.

## Refusals

- `not-installed`, `installing`: the person installs it on the Sound effects (Stable Audio) plugin's
  page (Settings › Plugins).
- `missing-runtime`: Microsoft's Visual C++ Redistributable is missing; give the person the address in
  the message. `unsupported`: this computer can't run it.
- `low-memory`, `out-of-memory`: ask the person to close a program, then try once more.
- `no-sound`: every variant was silent, damaged or, for a loop, uneven. Describe it more concretely.
- `timed-out`: ask for fewer variants or a shorter sound.
- `runner-failed`: try once more, then tell the person its message.
- `bad-args`, `bad-name`: fix what the message names.
