# Audio post

Raw generated audio is often too loud, too quiet or clicks at its loop point. Clean it once with
ffmpeg before it goes into the game. Run ffmpeg only when it is installed (`ffmpeg -version`);
otherwise tell the person in one line and keep the raw file.

## Loudness (two passes, EBU R128)

Targets: music -16 to -18 LUFS, sound effects -14 to -16 LUFS, voice -16 LUFS, true peak -1.5 dB.

```
ffmpeg -hide_banner -i in.wav -af loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json -f null -
```

Take `input_i`, `input_tp`, `input_lra`, `input_thresh` and `target_offset` from that JSON, then:

```
ffmpeg -i in.wav -af loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=<input_i>:measured_TP=<input_tp>:measured_LRA=<input_lra>:measured_thresh=<input_thresh>:offset=<target_offset>:linear=true -ar 48000 out.wav
```

## Trim and format

- Trim silence at the start of a sound effect: `-af silenceremove=start_periods=1:start_threshold=-50dB`.
- Music and long ambience: Ogg Vorbis (`-c:a libvorbis -q:a 5 out.ogg`). Short sound effects: WAV.
- Mono for sounds placed in the world (AudioStreamPlayer3D/2D), stereo for music.

## Loops in Godot

- Cut a loop on a zero crossing; a short crossfade of the tail into the head hides a click:
  `-af afade=t=out:st=<len-0.05>:d=0.05`.
- In Godot, an `.ogg` loops by its import option `loop=true` (Import dock, or the `.import`
  file's `[params] loop=true`); set `loop_offset` (seconds) when the intro should not repeat. A
  `.wav` loops with `edit/loop_mode=2` (Forward; 0 reads the loop from the WAV, 1 turns it off),
  between `edit/loop_begin` and `edit/loop_end`, counted in samples (-1 is the end).
- Log each processed file with `godot-studio__log-asset` (the source stays the original maker).
