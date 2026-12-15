/**
 * The Mixamo plugin's animation library: a search by words over a pinned list, a film from a chosen
 * side and an FBX delivered into the game, with no sign-in. The Hub here is a fetch of the test's
 * own: redirects to other hosts, bytes that miss their hash and files that are not FBX bring nothing in.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { addFromLibrary } from "../../src/plugins/mixamo/backend.mjs";
import { allowedHop } from "../../src/plugins/mixamo/lib/hub.mjs";
import { LibraryKind, mixamoLibrary } from "../../src/plugins/mixamo/lib/library.mjs";
import { tmpDir } from "../helpers/tmp.ts";

const FBX = Buffer.concat([Buffer.from("Kaydara FBX Binary  \0\x1a\0", "latin1"), Buffer.alloc(64, 7)]);
const FILM = Buffer.from("a short film");
const CDN = "https://us.aws.cdn.hf.co/file/";
const PROMPTS = {
  "Sword_And_Shield_Slash_2.fbx": { prompt: "Sword And Shield Slash 2", description: "Sword And Shield Fast Slash" },
  "Great_Sword_Run.fbx": { prompt: "Great Sword Run", description: "Great Sword Run" },
  "Dying.fbx": { prompt: "Dying", description: "Dying From A Crouched Position" },
  "../evil.fbx": { prompt: "Evil", description: "Evil" },
};
const FRAMES = { "Sword_And_Shield_Slash_2.fbx": 45, "Great_Sword_Run.fbx": 18, "Dying.fbx": 216 };
const CHARACTERS = { "Y_Bot.fbx": { name: "Y Bot" }, "Aciana.fbx": { name: "Aciana" }, "a/b.fbx": { name: "Evil" } };
const TABLE = `file,file_original,name,uuid,bone_count,covers_animation_rig
character_refined/Y_Bot.fbx,character/Y_Bot.fbx,Y Bot,0,65,true
character_refined/Aciana.fbx,character/Aciana.fbx,Aciana,1,57,false
`;
const SLASH = "animation_motion/Sword_And_Shield_Slash_2.fbx";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isCode = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

/** A Hub that names each file's hash and sends its bytes from its file server, and what was asked of it. */
function hub(files: Record<string, Buffer> = {}, server = CDN) {
  const held: Record<string, Buffer> = {
    "animation_motion_prompts.json": Buffer.from(JSON.stringify(PROMPTS)),
    "animation_motion_frames.json": Buffer.from(JSON.stringify(FRAMES)),
    "animation_motion_render/Sword_And_Shield_Slash_2/v002.mp4": FILM,
    "characters.json": Buffer.from(JSON.stringify(CHARACTERS)),
    "characters.csv": Buffer.from(TABLE),
    "character_tpose/Y_Bot.png": Buffer.from("a picture"),
    "character_refined/Y_Bot.fbx": FBX,
    [SLASH]: FBX,
  };
  const asked: string[] = [];
  const answer = async (address: string | URL | Request) => {
    const url = String(address);
    asked.push(url);
    const name = url.startsWith(server) ? url.slice(server.length) : url.replace(/^.*\/resolve\/[0-9a-f]{40}\//, "");
    if (!held[name]) return new Response("no", { status: 404 });
    if (url.startsWith(server)) return new Response(new Uint8Array(files[name] ?? held[name]));
    const headers = { location: `${server}${name}`, "x-linked-etag": `"${sha256(held[name])}"` };
    return new Response(null, { status: 302, headers });
  };
  return { library: mixamoLibrary({ fetch: answer as typeof fetch }), asked, held };
}

/** A host that keeps what it was asked to deliver. */
async function context() {
  const root = await tmpDir("studio-mixamo-library-");
  const delivered: Record<string, Buffer> = {};
  const ctx = {
    signal: new AbortController().signal,
    host: async (method: string, args?: { output: string }) => {
      if (method === "storage.root") return root;
      if (method !== "assets.deliver" || !args) throw new Error(`unexpected host call ${method}`);
      for (const name of await readdir(args.output)) delivered[name] = await readFile(path.join(args.output, name));
      return Object.keys(delivered).map((name) => `assets/${name}`);
    },
  };
  return { ctx, delivered, root };
}

describe("the Mixamo plugin's animation library", () => {
  it("finds animations by every word, in English and in Russian, and refuses hostile names in the list", async () => {
    const { library } = hub();
    const root = await tmpDir("studio-mixamo-library-");
    const ids = async (query: string) =>
      (await library.search(LibraryKind.Animation, { query }, root)).found.map((one: { id: string }) => one.id);
    assert.deepEqual(await ids("sword slash"), ["Sword_And_Shield_Slash_2"]);
    assert.deepEqual(await ids("меч щит"), ["Sword_And_Shield_Slash_2"]);
    assert.deepEqual(await ids("двуручный меч бег"), ["Great_Sword_Run"]);
    assert.deepEqual(await ids("смерть"), ["Dying"]);
    assert.deepEqual(await ids("trombone"), []);
    assert.equal((await library.search(LibraryKind.Animation, { query: "" }, root)).total, 3);
  });

  it("answers pages, with each animation's length", async () => {
    const { library } = hub();
    const root = await tmpDir("studio-mixamo-library-");
    const first = await library.search(LibraryKind.Animation, { query: "sword", limit: 1 }, root);
    assert.equal(first.total, 2);
    assert.equal(first.next, 1);
    assert.equal(first.found[0].seconds, 1.5);
    const second = await library.search(LibraryKind.Animation, { query: "sword", limit: 1, offset: first.next }, root);
    assert.notEqual(second.found[0].id, first.found[0].id);
  });

  it("keeps the list in the plugin's storage, so the next start asks the Hub for nothing", async () => {
    const root = await tmpDir("studio-mixamo-library-");
    await hub().library.search(LibraryKind.Animation, { query: "sword" }, root);
    const again = hub();
    assert.equal((await again.library.search(LibraryKind.Animation, { query: "sword" }, root)).total, 2);
    assert.deepEqual(again.asked, []);
  });

  it("hands a film over from the side that was asked", async () => {
    const root = await tmpDir("studio-mixamo-library-");
    const { library } = hub();
    const film = await library.film("Sword_And_Shield_Slash_2", "left", root);
    assert.equal(film, `data:video/mp4;base64,${FILM.toString("base64")}`);
    await assert.rejects(library.film("Sword_And_Shield_Slash_2", "toString", root), isCode("bad-view"));
  });

  it("delivers an animation under the game's name, with where it came from and the terms", async () => {
    const { ctx, delivered, root } = await context();
    const added = await addFromLibrary(
      hub().library,
      LibraryKind.Animation,
      { animation: "Sword_And_Shield_Slash_2", name: "hero_slash" },
      ctx,
    );
    assert.deepEqual(Object.keys(delivered).sort(), ["hero_slash.fbx", "provenance.json"]);
    assert.deepEqual(delivered["hero_slash.fbx"], FBX);
    assert.equal(added.sha256, sha256(FBX));
    const provenance = JSON.parse(String(delivered["provenance.json"]));
    assert.equal(provenance.motion, "Sword And Shield Slash 2");
    assert.match(provenance.url, /^https:\/\/huggingface\.co\/datasets\/.*Sword_And_Shield_Slash_2\.fbx$/);
    assert.match(provenance.terms, /royalty free/);
    assert.match(provenance.terms, /public repositories/);
    assert.deepEqual(await readdir(path.join(root, "staging")), []);
  });

  it("names the file after the animation when the game gives no name", async () => {
    const { ctx, delivered } = await context();
    await addFromLibrary(hub().library, LibraryKind.Animation, { animation: "Sword_And_Shield_Slash_2" }, ctx);
    assert.ok(delivered["sword_and_shield_slash_2.fbx"]);
  });

  it("finds characters, says which lack bones, shows one and delivers it", async () => {
    const { ctx, delivered, root } = await context();
    const { library } = hub();
    const all = await library.search(LibraryKind.Character, { query: "" }, root);
    assert.deepEqual(all.found, [
      { id: "Y_Bot", title: "Y Bot", hasAllBones: true },
      { id: "Aciana", title: "Aciana", hasAllBones: false },
    ]);
    const picture = `data:image/png;base64,${Buffer.from("a picture").toString("base64")}`;
    assert.equal(await library.picture("Y_Bot", root), picture);
    await addFromLibrary(library, LibraryKind.Character, { character: "Y_Bot", name: "dummy" }, ctx);
    assert.deepEqual(delivered["dummy.fbx"], FBX);
    assert.equal(JSON.parse(String(delivered["provenance.json"])).character, "Y Bot");
  });

  const refused: Array<[string, Record<string, unknown>, string]> = [
    ["an id with a folder", { animation: "../evil" }, "bad-id"],
    ["no id", {}, "bad-id"],
    ["an id the library has not", { animation: "Trombone" }, "not-there"],
    ["a game name with a folder", { animation: "Sword_And_Shield_Slash_2", name: "../x" }, "bad-name"],
    ["another argument", { animation: "Sword_And_Shield_Slash_2", url: "https://example.com" }, "bad-args"],
  ];
  for (const [what, args, code] of refused)
    it(`refuses ${what} and delivers nothing`, async () => {
      const { ctx, delivered } = await context();
      await assert.rejects(addFromLibrary(hub().library, LibraryKind.Animation, args, ctx), isCode(code));
      assert.deepEqual(delivered, {});
    });

  it("refuses bytes that miss the Hub's hash, after asking again", async () => {
    const { ctx, delivered } = await context();
    const { library, asked } = hub({ [SLASH]: Buffer.concat([FBX, Buffer.from("x")]) });
    await assert.rejects(
      addFromLibrary(library, LibraryKind.Animation, { animation: "Sword_And_Shield_Slash_2" }, ctx),
      isCode("corrupt"),
    );
    assert.equal(asked.filter((url) => url === `${CDN}${SLASH}`).length, 3);
    assert.deepEqual(delivered, {});
  });

  it("refuses a file that is not an FBX", async () => {
    const { ctx, delivered } = await context();
    const { library, held } = hub();
    held[SLASH] = Buffer.from("<html>not an animation</html>");
    await assert.rejects(
      addFromLibrary(library, LibraryKind.Animation, { animation: "Sword_And_Shield_Slash_2" }, ctx),
      isCode("not-fbx"),
    );
    assert.deepEqual(delivered, {});
  });

  it("never follows the Hub to another host", async () => {
    const elsewhere = "https://files.example.com/";
    const { library, asked } = hub({}, elsewhere);
    const root = await tmpDir("studio-mixamo-library-");
    await assert.rejects(library.search(LibraryKind.Animation, { query: "sword" }, root), isCode("library-error"));
    assert.ok(asked.every((url) => !url.startsWith(elsewhere)));
  });

  it("takes a redirect only to the Hub or its file servers, over https and with nothing else in it", () => {
    const from = "https://huggingface.co/datasets/a";
    assert.equal(allowedHop(from, "/api/b"), "https://huggingface.co/api/b");
    assert.equal(allowedHop(from, `${CDN}x?y=1`), `${CDN}x?y=1`);
    const hostile = [
      "http://huggingface.co/a",
      "https://huggingface.co.example.com/a",
      "https://evilhf.co/a",
      "https://user:pass@huggingface.co/a",
      "https://huggingface.co:8443/a",
      "file:///etc/passwd",
      null,
    ];
    for (const to of hostile) assert.equal(allowedHop(from, to), null, String(to));
  });
});
