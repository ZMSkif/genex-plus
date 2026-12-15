# Asset sources

Use only sources this session actually has: a plugin's tools (`hunyuan-web__`, `free-assets__`,
`blender__`, `genex__`) or a connected MCP server's tools. Never invent a tool name, never scrape a site the
person has not set up, and never remove a service's watermark or AI mark.

## Which source first

Unless the game's `docs/design/sources.md` gives another order, try these in order and take the
first one this session has:

| Need | First | Then | Then |
| --- | --- | --- | --- |
| 3D prop, furniture, rock, plant | `free-assets__search` (Poly Haven, CC0) | `hunyuan-web` (the person's HY 3D studio) | Tripo, a CC0 kit (Kenney, Quaternius) or Local Blender |
| 3D model the library lacks | `hunyuan-web` (the person's HY 3D studio) | Tripo or Meshy MCP | Local Blender, or a CC0 kit (Kenney, Quaternius) |
| Rig and animation | Tripo `rig`; Quaternius Universal Animation Library (CC0) retargeted in Godot | Genex character tools | Blender |
| 2D sprites, pixel art | PixelLab or Aseprite MCP | ComfyUI MCP | Kenney (CC0) |
| Textures, PBR, skies | `free-assets__search` (Poly Haven, CC0) | ambientCG (CC0) or Material Maker | ComfyUI |
| Sound effects | `stable-audio__make-sound` (local, Stability AI Community License) | ElevenLabs MCP | Freesound, CC0 or CC-BY only; gdfxr for 8-bit sounds |
| Music | ACE-Step (MIT) | Suno MCP | ElevenLabs Music |
| Voice | LocalText2Voice with Qwen3-TTS, VoxCPM2 or Chatterbox | ElevenLabs | Piper `ru_RU` voices (CC0) |

When the first source fails or is not connected, say so in one line and use the next. Ask the
person before spending a paid service's credits on more than one try of the same asset.

## What the license allows

- CC0: anything. CC-BY: credit the author in the game's credits and in the log.
- ElevenLabs Free and Recraft Free: not for a game anyone sells; say so when you use them.
- Suno: commercial use only on Pro or Premier, and only for files taken through its own download.
- Meshy Free: previews only; a GLB needs Pro.
- Stable Audio: free under $1M revenue with "Powered by Stability AI" in the credits.
- Voices F5-TTS, XTTS-v2, Higgs and Fish are non-commercial: never use them in a game.
- Hunyuan 3D web studio: the output is the person's; it carries Tencent's AI marks, leave them.

## Log every outside file

Right after a file lands in the game, call `godot-studio__log-asset` with its path, source,
license, plan and prompt. One row per file; a new call for the same file replaces its row.
