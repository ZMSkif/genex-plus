# Hunyuan 3D in the web studio

Tencent HY 3D Global's web studio (`https://hy3d.tencent.ai/studio/...`) makes models with
Hunyuan 3D v3.1 on the person's own account: about 80 generations a day at no charge. You drive it
through the person's signed-in Chrome with this plugin's own browser connection (chrome-devtools-mcp;
its tools are `hunyuan-web-chrome__navigate_page`, `__new_page`, `__take_snapshot`, `__click`,
`__fill`, `__upload_file`, `__evaluate_script` and the like). Then `hunyuan-web__fetch-model` brings the file into
the game.

## Hard rules

- The person chose to automate the studio and accepts the risk to their account (the studio's
  terms, 4.4(g), forbid automated access). Keep it to what they ask for: one generation per thing
  they want, never batches "to have options", never several accounts.
- A login page, a captcha, a "verify you are human" check or any security prompt: stop and ask the
  person to deal with it in Chrome, then continue. Never try to solve or get around one.
- Never read, copy or export cookies or tokens, never type a password, never call the studio's
  generation endpoints yourself: start generations only by clicking the studio's own buttons.
- Never remove or hide the AI marks the studio puts on its output.
- Before starting a generation, read the works list (below): if a work for the same request is
  already running or done, use it instead of starting another.
- A browser tool that cannot reach Chrome (it times out or says it could not connect): tell the
  person to open `chrome://inspect/#remote-debugging` in Chrome (version 144 or later), turn remote
  debugging on, and allow the connection when Chrome asks. Then try again. The Browser section on the plugin's page
  checks Chrome and the person's sign-in in one press.

## The studio's modules

The left rail of 3D Studio: Geometry Generation, Component Splitting, Retopology, UV Unwrapping,
Texture Painting, Bone Binding, Animation Effects. Geometry is untextured: a game model needs
Geometry Generation, then Texture Painting on that geometry.

| Works-list `worksPipeline` | Module | Result fields (in `modelInfo`) |
| --- | --- | --- |
| 2 | Geometry Generation | `geometryGenerationRsp.glbUrl`, `.fbxUrl`, `.imageUrl` (preview) |
| 6 | Texture Painting | `texturePaintingRsp.glbUrl`, `.fbxUrl`, `.pbrImageUrl`, `.pbrMetallicImageUrl`, `.pbrRoughnessImageUrl`, `.pbrNormalImageUrl` |
| 4 | Retopology (low poly) | `lowPolyTopologyRsp`, `uvUnwrappingRsp`, `normalBakingRsp` |
| 3 | Component Splitting | `componentSplittingRsp` |

`pipelineStatus` 2 with `modelInfo.errorCode` 0 is a finished work. Other numbers seen while it
runs are not documented: treat a non-zero `errorCode` or a non-empty `errorMsg` as failed, and
anything else as still running.

## Reading the works list

Run this with `evaluate_script` on a studio page. It only reads the person's own list (the
endpoint answers a parameter-error line before its real answer, hence the last-line parse):

```js
async () => {
  const r = await fetch("/api/game3d/general_info/get_works_list", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ page: 1, pageSize: 10 }),
  });
  const lines = (await r.text()).trim().split("\n");
  const ok = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((j) => j?.errNo === 0);
  return (ok?.data?.list ?? []).map((w) => ({
    worksId: w.worksId, pipeline: w.worksPipeline, status: w.pipelineStatus, version: w.modelVersion,
    prompt: w.prompt, createdAt: w.createdAt, error: w.modelInfo?.errorCode, errorMsg: w.modelInfo?.errorMsg,
    rsp: Object.fromEntries(Object.entries(w.modelInfo ?? {}).filter(([k]) => k.endsWith("Rsp"))),
  }));
}
```

## Making a model

1. `new_page` `https://hy3d.tencent.ai/studio/creation/role/geo`. If it lands on `/login`, stop and
   ask the person to sign in.
2. Read the works list and note the newest `worksId`, so you can tell your work from older ones.
3. Geometry Generation panel:
   - **Text to Geometry**: one subject per prompt, in English, what it is and what it looks like
     (no scene, no camera, no gameplay). The box takes about 1,000 characters.
   - **Image to Geometry**, Single Image: `upload_file` on the upload field with an image from the
     game folder (png/jpg/webp, 128–4096 px, ≤10 MB). A clean front view on a plain background works
     best. Multi-View takes front/side/back pictures.
   - Select Model: 3D Generation V3.1.
   - Standardized A-pose: on for a character that will be rigged or animated, off otherwise.
   - Model Face Count: 50k for props and anything on mobile or the web, 500k for a hero model on
     desktop; 1M and 1.5M only when the person asks.
   - Click **Generate Now**. `take_snapshot` first if the panel looks different from this list, and
     follow what the page actually shows.
4. Wait: read the works list every 20–30 seconds (a generation takes one to a few minutes) until a
   new pipeline-2 work is finished or failed. Give up after 15 minutes and tell the person.
5. Texture: open **Texture Painting** in the left rail, pick the new geometry in the Assets list on
   the right (it is selected after generation), keep the same prompt or image, and generate. Wait
   for the new pipeline-6 work the same way.
6. Bring it in: `hunyuan-web__fetch-model` with the textured work's `glbUrl`, a short file name
   (`knight.glb`), its `worksId`, `stage: "texture"`, the prompt and `modelVersion`. The PBR maps
   are inside the GLB; fetch them separately only if the person asks. The tool checks the bytes are
   the kind of file the name says: `not-glb` or `wrong-content` means the URL is not that file, and
   `download-failed` naming a 403 or 404 means the link expired: read the works list again for a
   fresh URL. A busy or cut-short download is tried again by the tool itself.
7. Tell the person where the file landed, that a `provenance.json` sits beside it, and that the
   studio's file URLs are public links (anyone with the link can download them).

Rigging and animation (Bone Binding, Animation Effects) and Retopology work the same way on a
selected asset; their result fields are in the table above, and a rigged result is fetched with
`stage: "rig"` or `"animation"`.

## Into Godot

The delivered GLB sits in the game's `assets/hunyuan-web/<job id>/` (the tool answers the path; `provenance.json` beside it names the work and stage). Importing the same work again makes another copy, so check `assets/hunyuan-web/*/provenance.json` for its `worksId` first. Godot imports it on
the next scan. Check its scale against the player (Hunyuan models are about one unit tall), add
collision with the import suffixes (`-col`, `-convcol`) or a simple shape, and let Godot's import
LOD handle distance detail.
