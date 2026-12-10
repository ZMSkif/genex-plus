// Hunyuan 3D (web studio): brings a finished work's file from the studio's storage into the game.
// The generation itself happens in the person's own browser (see skills/web-studio/SKILL.md); this
// backend only downloads a URL the studio already made public and hands it to Genex's delivery.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** The studio's own storage host: the only place a file is taken from. */
const STUDIO_HOST = "hy-3d-studio-pre-sg-1258344703.cos.ap-singapore.myqcloud.com";
/** The largest file taken (a 1.5M-face textured GLB is well under this). */
const MAX_BYTES = 300 * 1024 * 1024;
/** How long one download may take. */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
/** A file name: one plain part, one known extension. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.(glb|fbx|obj|png|jpg|jpeg)$/;
/** A works id as the studio writes it. */
const WORKS_ID = /^[A-Za-z0-9_-]{1,80}$/;
/** What the agent may say about a stage. */
const STAGES = new Set(["geometry", "texture", "lowpoly", "rig", "animation", "other"]);
/** A GLB begins with these four bytes. */
const GLB_MAGIC = "glTF";

/** A tool error the agent reads, with a code Studio counts. */
function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** The studio URL, checked: https, the studio's host, no credentials or port. */
function studioUrl(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw failure("bad-url", "That is not a URL. Pass a glbUrl, fbxUrl or pbr*ImageUrl from the studio's works list.");
  }
  const plain = url.protocol === "https:" && !url.username && !url.password && !url.port;
  if (!plain || url.hostname !== STUDIO_HOST) {
    throw failure("not-studio-host", `Only files on ${STUDIO_HOST} are taken. Use a URL from the studio's works list.`);
  }
  return url;
}

/** Stream the body to `file`, stopping past MAX_BYTES; returns its size and sha256. */
async function download(url, file, signal) {
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const response = await fetch(url, {
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok || !response.body)
    throw failure("download-failed", `The studio's storage answered ${response.status}.`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BYTES)
    throw failure("too-large", `The file is ${declared} bytes, over the ${MAX_BYTES}-byte limit.`);
  const hash = createHash("sha256");
  const handle = await open(file, "wx");
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw failure("too-large", `The file passed the ${MAX_BYTES}-byte limit.`);
      hash.update(chunk);
      await handle.write(chunk);
    }
  } finally {
    await handle.close();
  }
  return { size, sha256: hash.digest("hex") };
}

/** A .glb must really be one: a page of HTML saved as .glb breaks Godot's import later. */
async function checkGlb(file) {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    if (head.toString("latin1") !== GLB_MAGIC) throw failure("not-glb", "The downloaded file is not a GLB.");
  } finally {
    await handle.close();
  }
}

/** The provenance record that travels with the file. */
function provenance(args, url, name, stats) {
  return {
    source: "Tencent HY 3D Global web studio (hy3d.tencent.ai)",
    worksId: args.worksId,
    stage: args.stage,
    modelVersion: typeof args.modelVersion === "string" ? args.modelVersion.slice(0, 40) : null,
    prompt: typeof args.prompt === "string" ? args.prompt.slice(0, 2000) : null,
    file: name,
    bytes: stats.size,
    sha256: stats.sha256,
    url: url.href,
    fetchedAt: new Date().toISOString(),
    terms:
      "Tencent HY 3D Terms of Service (2026-02-06): output rights assigned to the user (6.3); outputs carry visible and invisible AI marks (6.7); automated access is prohibited (4.4(g)).",
  };
}

/** Download one finished file and deliver it, with its provenance, into the game. */
async function fetchModel(args, ctx) {
  const url = studioUrl(args.url);
  const name = String(args.name ?? "");
  if (!FILE_NAME.test(name)) throw failure("bad-name", "name must be one plain file name such as knight.glb.");
  const worksId = String(args.worksId ?? "");
  if (!WORKS_ID.test(worksId)) throw failure("bad-works-id", "worksId must be the work's id from the works list.");
  const stage = STAGES.has(args.stage) ? args.stage : "other";
  // The host takes a UUID for the delivery folder; worksId and stage live in provenance.json.
  const jobId = randomUUID();
  const root = await ctx.host("storage.root");
  const staging = path.join(root, "staging", jobId);
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    const file = path.join(staging, name);
    const stats = await download(url, file, ctx.signal);
    if (name.endsWith(".glb")) await checkGlb(file);
    const record = provenance({ ...args, worksId, stage }, url, name, stats);
    await writeFile(path.join(staging, "provenance.json"), `${JSON.stringify(record, null, 2)}\n`);
    const files = await ctx.host("assets.deliver", { output: staging, jobId });
    return { files, bytes: stats.size, sha256: stats.sha256 };
  } finally {
    // Delivered or refused, nothing of this download stays in the plugin's storage.
    await rm(staging, { recursive: true, force: true });
  }
}

/** @type {import('../../plugin-sdk/index.d.ts').Activate} */
/** The Browser panel's check: the studio's creation page, which sends a signed-out visitor to /login. */
const SITE = { url: "https://hy3d.tencent.ai/studio/creation/role/geo", signedOut: /^\/login(\/|$)/ };

export const activate = async () => ({
  async tool(name, args, ctx) {
    if (name === "fetch-model") return fetchModel(args, ctx);
    throw failure("unknown-tool", `No tool named ${name}.`);
  },
  async action(name, _args, ctx) {
    // Built beside this backend from one source (scripts/build-plugins.mjs).
    const { browserAction } = await import("./browser-check.mjs");
    return browserAction(name, SITE, ctx);
  },
});
