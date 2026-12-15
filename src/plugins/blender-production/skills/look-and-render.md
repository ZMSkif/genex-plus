# Cameras, light, renders, time of day and weather

Read `overview` first: it says how a tool is run. Open the reference for the work at hand, not all of them.
These make pictures: concept shots, icons, store art, review renders. Godot lights the game itself.

| Work | Reference | Tools |
|---|---|---|
| Fit a camera to a subject | `vendor/blender-skills/skills/blender-camera-framing/SKILL.md` | `skills/camera_frame` |
| Studio light, HDRI, a turntable | `vendor/blender-skills/skills/blender-lighting-lookdev/SKILL.md` | `skills/turntable` |
| Stills, passes, frame ranges | `vendor/blender-skills/skills/blender-rendering/SKILL.md` | `skills/render_batch` |
| Bloom, exposure, a background plate | `vendor/blender-skills/skills/blender-compositing/SKILL.md` | `skills/composite` |
| Dawn, sunset, night, fog | `vendor/blender-skills/skills/blender-time-of-day/SKILL.md`; `vendor/blender-skills/skills/blender-time-of-day/references/light-values.md`, `vendor/blender-skills/skills/blender-time-of-day/references/night-and-moods.md`, `vendor/blender-skills/skills/blender-time-of-day/references/fog-volumetrics.md` | `skills/scene_mood` |
| Rain, snow, wet ground, lightning | `vendor/blender-skills/skills/blender-weather-fx/SKILL.md`, `vendor/blender-skills/skills/blender-weather-fx/references/weather-values.md` | `skills/precipitation`, `skills/surface_weather`, `skills/lightning` |

- `skills/render_batch` renders from the scene's camera: place one with `skills/camera_frame` (`create`,
  `activate`, `save: true`) and render the `.blend` it delivers.
- At most 31 files come out of a job: render a long clip in parts with `frames`.
- The `preview` preset renders at half of `res`: pass `percent` 100 for the size you asked.
- Start small: a quarter of the size and few samples. Pass `device` CPU to Cycles when another program uses the graphics card.
- For a quick check of a shape use `skills/review_shots`, not a beauty render.
