/**
 * What the person's presses on Blender Production's page do with add-ons, against a stand-in site and a
 * stand-in Blender: which archives are taken, what may change the person's own Blender and how, and that no
 * agent's call gets there. No network and no Blender.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { PluginContext } from "../../src/plugin-sdk/index.d.ts";
import { AddonAction } from "../../src/plugins/blender-production/addon-desk.ts";
import { parseListing } from "../../src/plugins/blender-production/addon-site.ts";
import { ADDONS, RECOMMENDED, setOtherAddons } from "../../src/plugins/blender-production/addons.ts";
import { productionBackend } from "../../src/plugins/blender-production/backend.ts";
import { usableAddons } from "../../src/plugins/blender-production/listing.ts";
import { ownBlender } from "../../src/plugins/blender-production/own-blender.ts";
import { readyAddons } from "../../src/plugins/blender-production/script-run.ts";
import type { PluginManifest } from "../../src/shared/plugins.ts";
import { tmpDir } from "../helpers/tmp.ts";

const LOD = "lod_gen";
const UV = "zeeks_auto_uv_unwrap";
const SITE = "https://extensions.blender.org";
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
const archive = (id: string) => `archive of ${id}`;
const manifestOf = (id: string, version: string) => `schema_version = "1.0.0"\nid = "${id}"\nversion = "${version}"\n`;

/** The site's entry for an add-on. */
const entry = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  type: "add-on",
  version: "1.2.0",
  blender_version_min: "4.2.0",
  archive_hash: `sha256:${sha256(archive(id))}`,
  archive_size: archive(id).length,
  archive_url: `${SITE}/download/sha256:${sha256(archive(id))}/add-on-${id}.zip`,
  ...more,
});

interface State {
  blender: { version: string; folder: string } | null;
  addons: Array<{
    id: string;
    takesKeys?: string;
    copy?: string;
    mine?: { version: string; on?: boolean; byGenex: boolean };
  }>;
  work: { active: boolean; done: string[]; failures: Array<{ id?: string; code: string; facts: object }> } | null;
  refusal: { code: string } | null;
}
interface Start {
  program: string;
  args: readonly string[];
  env: Record<string, string>;
}

/** Blender's settings file with these add-ons switched on: each one's module name in a field filled up with zeros. */
const settingsWith = (ids: string[]) =>
  Buffer.concat([
    Buffer.from("BLENDER17-01v0503"),
    ...ids.map((id) => Buffer.concat([Buffer.from(`bl_ext.blender_org.${id}`), Buffer.alloc(8)])),
  ]);

/** A computer with its own Blender 5.3, the site's answers by URL, and what stands in for Blender's command. */
async function computer(
  options: {
    entries?: object[];
    blocklist?: object[];
    answer?: (url: string) => Response | undefined;
    running?: () => boolean | null;
    command?: (start: Start, folder: string) => Promise<void>;
    program?: string;
    /** What Genex finds of Blender; a ready 5.3 when left out. */
    blender?: { state: string; version?: string; path?: string };
    /** A computer that was there before, to start the plugin on again. */
    root?: string;
  } = {},
) {
  const root = options.root ?? (await tmpDir("baddons-page-"));
  const program = options.program ?? path.join(root, "Blender 5.3", "blender.exe");
  const home = path.join(root, "home");
  const folder = path.join(home, "AppData/Roaming/Blender Foundation/Blender/5.3");
  const storage = path.join(root, "storage");
  const asked: string[] = [];
  const starts: Start[] = [];
  const write = async (file: string, text: string | Buffer) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  };
  const put = (id: string, version = "1.2.0") =>
    write(path.join(folder, "extensions/blender_org", id, "blender_manifest.toml"), manifestOf(id, version));
  const site = async (url: string) => {
    asked.push(url);
    const own = options.answer?.(url);
    if (own) return own;
    if (url.startsWith(`${SITE}/api/`)) {
      const data = options.entries ?? [entry(LOD), entry(UV)];
      return Response.json({ version: "v1", blocklist: options.blocklist ?? [], data });
    }
    return new Response(archive(/add-on-(.+)\.zip/.exec(url)?.[1] ?? ""));
  };
  const installed = async ({ args }: Start) => {
    const id = /([^\\/]+)\.zip$/.exec(String(args.at(-1)))?.[1];
    if (args.includes("install-file") && id) await put(id);
    if (args.includes("--enable") && id) await write(path.join(folder, "config/userpref.blend"), settingsWith([id]));
    const gone = /^blender_org\.(.+)$/.exec(String(args.at(-1)))?.[1];
    if (args.includes("remove") && gone)
      await rm(path.join(folder, "extensions/blender_org", gone), { recursive: true });
  };
  const backend = productionBackend({
    platform: "win32",
    home,
    system: "win32-x64",
    fetch: site as typeof fetch,
    isRunning: async () => (options.running ? options.running() : false),
    async start(started, args, env) {
      const start = { program: started, args, env };
      starts.push(start);
      await (options.command ?? installed)(start, folder);
      return { code: 0, log: "Blender's own words" };
    },
  });
  const services: Record<string, () => unknown> = {
    "runtime.detect": () => options.blender ?? { id: "blender", state: "ready", version: "5.3.0", path: program },
    "storage.root": () => storage,
  };
  const context = {
    project: null,
    signal: new AbortController().signal,
    callId: 1,
    host: async (method: string) => (services[method] ?? assert.fail(method))(),
  } as unknown as PluginContext;
  const act = (name: string, args: Record<string, unknown> = {}) =>
    (backend.action ?? assert.fail())(name, args, context) as Promise<State>;
  /** Press, and wait until the work it started has ended. */
  async function press(name: string, ids: unknown, on?: unknown): Promise<State> {
    let state = await act(name, { ids, ...(on === undefined ? {} : { on }) });
    for (let i = 0; state.work?.active && i < 500; i++) {
      await wait(5);
      state = await act(AddonAction.State);
    }
    return state;
  }
  const review = (name: string, ids: unknown, on: unknown = []) =>
    (backend.review ?? assert.fail())(name, { ids, on } as Record<string, unknown>, context);
  const tool = (name: string) => (backend.tool ?? assert.fail())(name, { ids: [LOD] } as never, context);
  return { root, folder, storage, asked, starts, put, write, act, press, review, tool, program };
}

const stateOf = (state: State, id: string) => state.addons.find((addon) => addon.id === id) ?? assert.fail(id);
const copiesIn = (storage: string) => readdir(path.join(storage, "addons")).catch(() => []);

describe("what the official site offers", () => {
  const rows: Array<[string, Record<string, unknown>, boolean]> = [
    ["an add-on for this Blender", {}, true],
    ["one that needs a newer Blender", { blender_version_min: "5.4.0" }, false],
    ["one whose last Blender is an older one", { blender_version_max: "5.3.0" }, false],
    ["one whose limit is still ahead", { blender_version_max: "5.4.0" }, true],
    ["one for this system among others", { platforms: ["linux-x64", "windows-x64"] }, true],
    ["one for another system", { platforms: ["macos-arm64"] }, false],
    ["an asset library", { type: "asset-library" }, true],
    ["a theme", { type: "theme" }, false],
    ["an archive on another host", { archive_url: "https://example.com/a.zip" }, false],
    ["an archive on a host that only looks alike", { archive_url: `${SITE}.example.com/a.zip` }, false],
    ["an archive without https", { archive_url: "http://extensions.blender.org/a.zip" }, false],
    ["an archive without a SHA-256", { archive_hash: "md5:00" }, false],
    ["an archive of more than 512 MiB", { archive_size: 2 ** 30 }, false],
    ["a version that is no version", { version: "../../x" }, false],
  ];
  for (const [what, more, isTaken] of rows)
    it(`${isTaken ? "takes" : "passes over"} ${what}`, () => {
      const listing = parseListing({ data: [entry(LOD, more)] }, "5.3.0", "windows-x64");
      assert.equal(LOD in listing, isTaken);
    });

  it("takes only the catalogue's add-ons, the newest of each, and marks a blocked one", () => {
    const data = [entry(LOD, { version: "1.9.0" }), entry(LOD, { version: "1.10.0" }), entry("stranger"), entry(UV)];
    const listing = parseListing({ data, blocklist: [{ id: UV, reason: "harmful" }] }, "5.3.0", "windows-x64");
    assert.deepEqual(Object.keys(listing).sort(), [LOD, UV]);
    assert.equal((listing[LOD] as { version: string }).version, "1.10.0");
    assert.deepEqual(listing[UV], { blocked: "harmful" });
  });
});

describe("adding an add-on for agents", () => {
  it("keeps the official archive in the plugin's storage and leaves the person's Blender alone", async () => {
    const c = await computer();
    const state = await c.press(AddonAction.Add, [LOD]);
    assert.deepEqual(state.work?.done, [LOD]);
    assert.equal(stateOf(state, LOD).copy, "1.2.0");
    assert.equal(stateOf(state, LOD).mine, undefined);
    assert.equal(await readFile(path.join(c.storage, "addons", `${LOD}.zip`), "utf8"), archive(LOD));
    assert.match(c.asked[0] ?? "", /\?platform=windows-x64&blender_version=5\.3\.0$/);
    assert.equal(c.starts.length, 0);
    assert.equal(existsSync(c.folder), false);
    const asked = c.asked.length;
    await c.press(AddonAction.Add, [LOD]);
    assert.equal(c.asked.length, asked + 1, "the same version is not downloaded again");
    assert.equal(stateOf(await c.press(AddonAction.Drop, [LOD]), LOD).copy, undefined);
    assert.equal(existsSync(path.join(c.storage, "addons", `${LOD}.zip`)), false);
  });

  const redirect = (to: string) => (url: string) =>
    url.includes("/download/") ? new Response(null, { status: 302, headers: { location: to } }) : undefined;
  const body = (text: string) => (url: string) => (url.includes("/download/") ? new Response(text) : undefined);
  /** An answer whose connection is lost after the first bytes. */
  const broken = () =>
    new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(Buffer.from("a"));
          setImmediate(() => stream.error(new TypeError("terminated")));
        },
      }),
    );
  const refusals: Array<[string, string, Parameters<typeof computer>[0]]> = [
    ["other bytes of the same length", "bad-download", { answer: body(archive(LOD).toUpperCase()) }],
    ["more bytes than the site lists", "bad-download", { answer: body(`${archive(LOD)}!`) }],
    ["fewer bytes than the site lists", "bad-download", { answer: body("a") }],
    ["a redirect to another host", "site-elsewhere", { answer: redirect("https://example.com/a.zip") }],
    ["a redirect that leaves https", "site-elsewhere", { answer: redirect("http://extensions.blender.org/a.zip") }],
    ["a redirect without end", "site-refused", { answer: redirect(`${SITE}/download/again.zip`) }],
    ["an add-on the site blocks", "blocked", { blocklist: [{ id: LOD, reason: "harmful" }] }],
    ["an add-on the site has no version of", "not-offered", { entries: [entry(UV)] }],
    ["a site that is down", "site-refused", { answer: () => new Response(null, { status: 503 }) }],
    ["a site that answers a page", "site-answer", { answer: () => new Response("<html>") }],
    [
      "a download that breaks off",
      "site-broke",
      { answer: (url) => (url.includes("/download/") ? broken() : undefined) },
    ],
    ["a listing that breaks off", "site-broke", { answer: broken }],
  ];
  for (const [what, code, options] of refusals)
    it(`keeps nothing of ${what}`, async () => {
      const c = await computer(options);
      const state = await c.press(AddonAction.Add, [LOD]);
      assert.deepEqual(
        state.work?.failures.map((failure) => failure.code),
        [code],
      );
      assert.equal(stateOf(state, LOD).copy, undefined);
      assert.deepEqual(await copiesIn(c.storage), []);
    });

  it("follows a redirect to the site's own storage", async () => {
    const c = await computer({
      answer: (url) =>
        url.includes("/download/")
          ? new Response(null, { status: 302, headers: { location: `https://files.blender.org/add-on-${LOD}.zip` } })
          : undefined,
    });
    assert.deepEqual((await c.press(AddonAction.Add, [LOD])).work?.done, [LOD]);
  });

  it("goes on with the next add-on when one fails", async () => {
    const c = await computer({ entries: [entry(UV)] });
    const state = await c.press(AddonAction.Add, [LOD, UV]);
    assert.deepEqual(state.work?.done, [UV]);
    assert.deepEqual(
      state.work?.failures.map(({ id }) => id),
      [LOD],
    );
  });
});

describe("installing in the person's own Blender", () => {
  it("runs Blender's own command on the checked archive, as fixed words, and keeps the settings from before", async () => {
    const c = await computer();
    await c.write(path.join(c.folder, "config/userpref.blend"), settingsWith([UV]));
    await c.write(path.join(c.folder, "extensions/.cache/compat.dat"), "note");
    const state = await c.press(AddonAction.Install, [LOD]);
    assert.deepEqual(state.work?.failures, []);
    const [start] = c.starts;
    const zip = path.join(c.storage, "addons", `${LOD}.zip`);
    assert.deepEqual(start?.args, [
      ...["--command", "extension", "install-file", "--no-prefs"],
      ...["--repo", "blender_org", zip],
    ]);
    assert.equal(start?.program, c.program);
    assert.equal(start?.env.BLENDER_USER_RESOURCES, c.folder);
    assert.deepEqual(stateOf(state, LOD).mine, { version: "1.2.0", on: false, byGenex: true });
    const [kept = ""] = await readdir(path.join(c.storage, "blender-before"));
    const before = path.join(c.storage, "blender-before", kept);
    assert.deepEqual((await readdir(before)).sort(), ["compat.dat", "userpref.blend"]);
    assert.deepEqual(await readFile(path.join(before, "userpref.blend")), settingsWith([UV]));
  });

  it("switches on at once only what the press says, and lets Blender save that", async () => {
    const c = await computer();
    const state = await c.press(AddonAction.Install, [LOD, UV], [LOD]);
    assert.deepEqual(state.work?.failures, []);
    const switches = c.starts.map(({ args }) => args.filter((word) => word.startsWith("--") && word !== "--command"));
    assert.deepEqual(switches, [
      ["--enable", "--repo"],
      ["--no-prefs", "--repo"],
    ]);
    assert.deepEqual([stateOf(state, LOD).mine?.on, stateOf(state, UV).mine?.on], [true, false]);
  });

  it("switches on an add-on that needs graphics with a second start, which gives Blender them", async () => {
    const c = await computer({
      command: async ({ args }) => {
        if (args.includes("install-file")) return c.put(LOD);
        await c.write(path.join(c.folder, "config/userpref.blend"), settingsWith([LOD]));
      },
    });
    const state = await c.press(AddonAction.Install, [LOD], [LOD]);
    assert.deepEqual(state.work?.failures, []);
    assert.equal(stateOf(state, LOD).mine?.on, true);
    const [, second] = c.starts;
    assert.equal(c.starts.length, 2);
    assert.deepEqual(second?.args.slice(0, 2), ["--background", "--python-expr"]);
    assert.match(second?.args[2] ?? "", /gpu.*addon_enable\(module='bl_ext\.blender_org\.lod_gen'\).*save_userpref/);
    assert.equal(second?.env.BLENDER_USER_RESOURCES, c.folder);
  });

  it("says so when an add-on is installed and did not switch on, and still lets Genex remove it", async () => {
    const c = await computer({ command: async () => c.put(LOD) });
    const state = await c.press(AddonAction.Install, [LOD], [LOD]);
    assert.deepEqual(
      state.work?.failures.map(({ id, code }) => [id, code]),
      [[LOD, "not-switched-on"]],
    );
    assert.deepEqual(stateOf(state, LOD).mine, { version: "1.2.0", on: false, byGenex: true });
  });

  it("stops when an add-on that was on is off afterwards, and says where the settings from before are", async () => {
    const c = await computer({
      command: async ({ args }, folder) => {
        await c.put(String(args.at(-1)).includes(LOD) ? LOD : UV);
        await writeFile(path.join(folder, "config/userpref.blend"), settingsWith([LOD]));
      },
    });
    await c.write(path.join(c.folder, "config/userpref.blend"), settingsWith(["looptools"]));
    const state = await c.press(AddonAction.Install, [LOD, UV], [LOD, UV]);
    const [failure] = state.work?.failures ?? [];
    assert.equal(failure?.code, "switched-off");
    assert.match(JSON.stringify(failure?.facts), /looptools.*blender-before/);
    assert.equal(c.starts.length, 1);
  });

  for (const [what, on] of [
    ["one that is not being installed", [UV]],
    ["no list", "lod_gen"],
    ["a switch", ["--factory-startup"]],
    ["the same one twice", [LOD, LOD]],
  ] as const)
    it(`refuses to switch on ${what}, with nothing asked or started`, async () => {
      const c = await computer();
      assert.equal((await c.press(AddonAction.Install, [LOD], on)).refusal?.code, "choice");
      await assert.rejects(Promise.resolve(c.review(AddonAction.Install, [LOD], on)));
      assert.deepEqual([c.starts.length, c.asked.length], [0, 0]);
    });

  it("names in the confirmation what is switched on, and marks the add-ons that take over keys", async () => {
    const c = await computer();
    const { detail = "" } = await c.review(AddonAction.Install, [LOD, UV], [LOD]);
    assert.equal(detail.match(/switched on at once/g)?.length, 1);
    const state = await c.act(AddonAction.State);
    const keys = Object.fromEntries(state.addons.map(({ id, takesKeys }) => [id, takesKeys]));
    assert.match(keys.copy_attributes_menu ?? "", /Ctrl\+C/);
    assert.equal(keys[LOD], undefined);
    for (const id of RECOMMENDED) assert.equal(keys[id], undefined, id);
  });

  for (const [what, running, code] of [
    ["a Blender is open", true, "blender-running"],
    ["nobody can tell whether one is", null, "cannot-tell"],
  ] as const)
    it(`does nothing while ${what}`, async () => {
      const c = await computer({ running: () => running });
      for (const action of [AddonAction.Check, AddonAction.Install]) {
        const state = await c.press(action, [LOD]);
        assert.equal(state.refusal?.code, code);
        assert.equal(state.work, null);
      }
      assert.deepEqual([c.starts.length, c.asked.length], [0, 0]);
    });

  it("asks again right before each start, and stops the rest when a Blender was opened meanwhile", async () => {
    let asked = 0;
    const c = await computer({ running: () => ++asked > 2 });
    const state = await c.press(AddonAction.Install, [LOD, UV]);
    assert.deepEqual(state.work?.done, [LOD]);
    assert.deepEqual(
      state.work?.failures.map((failure) => failure.code),
      ["blender-running"],
    );
    assert.equal(c.starts.length, 1);
  });

  it("calls it failed when Blender ended well and the add-on is not there", async () => {
    const c = await computer({ command: async () => undefined });
    const state = await c.press(AddonAction.Install, [LOD]);
    assert.deepEqual(state.work?.failures, [
      { id: LOD, code: "command-failed", facts: { id: LOD, log: "Blender's own words" } },
    ]);
    assert.equal(stateOf(state, LOD).mine, undefined);
  });

  it("says which packages of other add-ons are gone, where the settings are, and goes no further", async () => {
    const c = await computer({
      command: async (_start, folder) =>
        rm(path.join(folder, "extensions/.local/lib/python3.13/site-packages/pillow-11.0.0.dist-info"), {
          recursive: true,
        }),
    });
    const packages = path.join(c.folder, "extensions/.local/lib/python3.13/site-packages");
    await c.write(path.join(packages, "pillow-11.0.0.dist-info/METADATA"), "");
    const state = await c.press(AddonAction.Install, [LOD, UV]);
    const [failure] = state.work?.failures ?? [];
    assert.equal(failure?.code, "packages-lost");
    assert.match(JSON.stringify(failure?.facts), /pillow.*blender-before/);
    assert.equal(c.starts.length, 1);
  });

  it("shows from Blender's settings which add-ons are switched on, and nothing when it can't read them", async () => {
    const c = await computer();
    for (const id of [LOD, UV]) await c.put(id);
    const on = async () => {
      const state = await c.act(AddonAction.State);
      return [stateOf(state, LOD).mine?.on, stateOf(state, UV).mine?.on];
    };
    const settings = path.join(c.folder, "config/userpref.blend");
    assert.deepEqual(await on(), [false, false], "a Blender without settings has none on");
    await c.write(settings, settingsWith([UV, `${LOD}_other`]));
    assert.deepEqual(await on(), [false, true]);
    await c.write(settings, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0]));
    assert.deepEqual(await on(), [undefined, undefined]);
  });

  it("leaves an add-on the person already has to Blender", async () => {
    const c = await computer();
    await c.put(LOD, "1.0.0");
    const state = await c.press(AddonAction.Install, [LOD]);
    assert.deepEqual(
      state.work?.failures.map((failure) => failure.code),
      ["already-there"],
    );
    assert.equal(c.starts.length, 0);
  });

  it("never uses a copy that changed after it was checked", async () => {
    const c = await computer();
    await c.press(AddonAction.Add, [LOD]);
    await writeFile(path.join(c.storage, "addons", `${LOD}.zip`), archive(LOD).toUpperCase());
    const state = await c.press(AddonAction.Install, [LOD]);
    assert.deepEqual(
      state.work?.failures.map((failure) => failure.code),
      ["copy-changed"],
    );
    assert.equal(c.starts.length, 0);
  });

  it("knows Genex's own download is not the person's, and a portable Blender keeps its own folder", async () => {
    const deps = { platform: "win32", home: "C:/people/ada" } as const;
    const genex = "C:/data/native-runtimes/blender/blender/blender-5.2.1/blender.exe";
    assert.equal(await ownBlender({ path: genex, version: "5.2.1" }, deps), null);
    const c = await computer({ program: genex });
    assert.equal((await c.press(AddonAction.Install, [LOD])).refusal?.code, "no-own-blender");
    const beside = path.join(await tmpDir("portable-"), "blender.exe");
    await mkdir(path.join(path.dirname(beside), "portable"));
    const own = await ownBlender({ path: beside, version: "5.3.0" }, deps);
    assert.equal(own?.folder, path.join(path.dirname(beside), "portable"));
  });
});

describe("removing from the person's own Blender", () => {
  it("removes only what Genex installed, with Blender's own command", async () => {
    const c = await computer();
    await c.put(UV);
    await c.press(AddonAction.Install, [LOD]);
    assert.equal((await c.press(AddonAction.Remove, [LOD, UV])).refusal?.code, "not-ours");
    assert.equal(c.starts.length, 1);
    const state = await c.press(AddonAction.Remove, [LOD]);
    assert.deepEqual(state.work?.done, [LOD]);
    const args = c.starts[1]?.args ?? [];
    assert.deepEqual([args.slice(0, 3), args.at(-1)], [["--command", "extension", "remove"], `blender_org.${LOD}`]);
    assert.equal(stateOf(state, LOD).mine, undefined);
    assert.ok(stateOf(state, UV).mine, "the person's own add-on stays");
  });

  it("lets its own packages go, but not one that another switched-on add-on needs", async () => {
    const site = "extensions/.local/lib/python3.13/site-packages";
    const c = await computer({
      command: async ({ args }, folder) => {
        if (args.includes("install-file")) {
          const at = path.join(folder, "extensions/blender_org", LOD);
          await c.put(LOD);
          for (const wheel of ["own_part-1.0-py3-none-any.whl", "Shared-2.0-py3-none-any.whl"])
            await c.write(path.join(at, "wheels", wheel), "");
          return;
        }
        await rm(path.join(folder, "extensions/blender_org", LOD), { recursive: true });
        await rm(path.join(folder, site), { recursive: true });
      },
    });
    await c.press(AddonAction.Install, [LOD]);
    await c.put(UV);
    await c.write(path.join(c.folder, "extensions/blender_org", UV, "wheels/shared-2.0-py3-none-any.whl"), "");
    await c.write(path.join(c.folder, "config/userpref.blend"), settingsWith([UV]));
    for (const name of ["own_part-1.0.dist-info", "shared-2.0.dist-info"])
      await c.write(path.join(c.folder, site, name, "METADATA"), "");
    const [failure] = (await c.press(AddonAction.Remove, [LOD])).work?.failures ?? [];
    assert.equal(failure?.code, "packages-lost");
    assert.match(JSON.stringify(failure?.facts), /"names":"shared"/);
  });
});

describe("who may change add-ons", () => {
  it("is never an agent: no tool does it, and each press that changes Blender or downloads is confirmed", async () => {
    const manifest = JSON.parse(await readFile("src/plugins/blender-production/plugin.json", "utf8")) as PluginManifest;
    const actions = new Map((manifest.actions ?? []).map((action) => [action.name, action]));
    for (const action of Object.values(AddonAction)) assert.ok(actions.has(action), action);
    const c = await computer();
    for (const action of Object.values(AddonAction)) {
      assert.equal(
        manifest.tools?.some(({ name }) => name === action),
        false,
      );
      await assert.rejects(c.tool(action), /Unknown Blender Production operation/);
    }
    for (const action of [AddonAction.Install, AddonAction.Remove]) {
      assert.equal(actions.get(action)?.native, true);
      const review = await c.review(action, [LOD, UV]);
      assert.match(review.message ?? "", /2 add-ons.*your own Blender 5\.3\.0\?$/);
      assert.ok(review.detail?.startsWith(actions.get(action)?.confirmation ?? "missing"), review.detail);
      assert.match(review.detail ?? "", /LODGen|LOD/);
    }
    const added = await c.review(AddonAction.Add, [LOD]);
    assert.match(added.message ?? "", /^Download 1 add-on, about [\d.]+ MB, for Genex's agents\?$/);
    assert.ok(added.detail?.startsWith(actions.get(AddonAction.Add)?.confirmation ?? "missing"));
    assert.deepEqual([c.starts.length, c.asked.length], [0, 0]);
  });

  it("stays within what the dialog can show, however many are chosen", async () => {
    const c = await computer();
    for (const action of [AddonAction.Add, AddonAction.Install, AddonAction.Remove]) {
      const { message = "", detail = "" } = await c.review(action, Object.keys(ADDONS));
      assert.ok(message.length <= 2000 && detail.length <= 4000, `${detail.length}`);
    }
  });

  const hostile: Array<[string, unknown]> = [
    ["no list", undefined],
    ["an empty list", []],
    ["a path", ["../../config"]],
    ["a switch", ["--factory-startup"]],
    ["a name of every object", ["__proto__"]],
    ["an add-on outside the catalogue", ["stranger"]],
    ["the same one twice", [LOD, LOD]],
    ["an object", [{ id: LOD }]],
    ["a known one with a path behind it", [`${LOD}/../../x`]],
  ];
  for (const [what, ids] of hostile)
    it(`refuses ${what}, with nothing asked, started or written`, async () => {
      const c = await computer();
      for (const action of [AddonAction.Add, AddonAction.Drop, AddonAction.Install, AddonAction.Remove]) {
        const state = await c.press(action, ids);
        assert.ok(state.refusal, action);
        assert.equal(state.work, null);
        if (action !== AddonAction.Drop) await assert.rejects(Promise.resolve(c.review(action, ids)));
      }
      assert.deepEqual([c.starts.length, c.asked.length, existsSync(c.storage)], [0, 0, false]);
    });

  it("offers first an add-on for each step of a game's character, all of them in the catalogue", () => {
    assert.equal(new Set(RECOMMENDED).size, RECOMMENDED.length);
    for (const id of RECOMMENDED) assert.ok(ADDONS[id], id);
    const groups = new Set(RECOMMENDED.map((id) => ADDONS[id]?.group));
    const steps = "retopology uv materials baking rigging weights animation clothing-and-hair lod export".split(" ");
    for (const step of steps) assert.ok(groups.has(step), step);
  });
});

describe("a computer where nobody has set Blender up", () => {
  const ALL = [AddonAction.Find, AddonAction.Add, AddonAction.Install];
  it("lists the add-ons and refuses the rest by name when there is no Blender, with nothing asked or written", async () => {
    const c = await computer({ blender: { state: "missing" } });
    const state = await c.act(AddonAction.State);
    assert.equal(state.blender, null);
    assert.equal(state.refusal, null);
    assert.ok(state.addons.length > RECOMMENDED.length);
    for (const action of ALL) {
      const { refusal, work } = await c.act(action, { ids: [LOD], query: "lod" });
      assert.match(refusal?.code ?? "", /^no-(own-)?blender$/, action);
      assert.equal(work, null);
    }
    assert.deepEqual([c.starts.length, c.asked.length], [0, 0]);
  });

  it("adds and searches for agents with Genex's own Blender, and only Install needs the person's", async () => {
    const downloaded = {
      state: "ready",
      version: "5.3.0",
      path: "C:/g/native-runtimes/blender/blender/blender-5.3.0/blender.exe",
    };
    const c = await computer({ blender: downloaded });
    assert.equal((await c.act(AddonAction.State)).blender, null);
    const { found } = (await c.act(AddonAction.Find, { query: "lod" })) as State & { found: string[] };
    assert.deepEqual(found, [LOD]);
    const state = await c.press(AddonAction.Add, [LOD]);
    assert.deepEqual(state.work?.failures, []);
    assert.ok(stateOf(state, LOD).copy);
    assert.equal((await c.act(AddonAction.Install, { ids: [LOD] })).refusal?.code, "no-own-blender");
    assert.equal(c.starts.length, 0);
  });
});

describe("searching the whole site", () => {
  const STRANGER = "shiny_new_tool";
  const strange = (more: Record<string, unknown> = {}) =>
    entry(STRANGER, { name: "Shiny New Tool", tagline: "Polishes\nswords", tags: ["Mesh"], ...more });

  it("finds an add-on beyond the catalogue, which can then be installed and is still known after a restart", async () => {
    const c = await computer({ entries: [entry(LOD), strange()] });
    assert.ok((await c.press(AddonAction.Install, [STRANGER])).refusal, "unknown before the search");
    const { found } = (await c.act(AddonAction.Find, { query: "polishes SWORDS" })) as State & { found: string[] };
    assert.deepEqual(found, [STRANGER]);
    const review = await c.review(AddonAction.Install, [STRANGER]);
    assert.match(review.detail ?? "", /Shiny New Tool/);
    const state = await c.press(AddonAction.Install, [STRANGER]);
    assert.deepEqual(state.work?.failures, []);
    assert.equal(stateOf(state, STRANGER).mine?.byGenex, true);
    const again = await computer({ root: c.root });
    assert.equal(stateOf(await again.act(AddonAction.State), STRANGER).mine?.version, "1.2.0");
  });

  it("lets a script name a found and added one as the first thing after a restart", async () => {
    const c = await computer({ entries: [strange()] });
    await c.act(AddonAction.Find, { query: "shiny" });
    await c.press(AddonAction.Add, [STRANGER]);
    setOtherAddons({});
    const deps = { platform: "win32" as const, home: c.root };
    const blender = { id: "blender", state: "ready", version: "5.3.0", path: c.program };
    const { copies, installed } = await readyAddons({ storage: c.storage, blender, deps });
    assert.deepEqual(usableAddons(copies, installed), [STRANGER]);
  });

  it("finds the catalogue's own too, best fit first, and asks the site once for several searches", async () => {
    const c = await computer({ entries: [entry(LOD, { name: "LODGen" }), strange({ tagline: "beside lodgen" })] });
    const search = async (query: string) =>
      ((await c.act(AddonAction.Find, { query })) as State & { found?: string[] }).found;
    assert.deepEqual(await search("lodgen"), [LOD, STRANGER]);
    assert.deepEqual(await search("shiny"), [STRANGER]);
    assert.deepEqual(await search("trombone"), []);
    assert.deepEqual(await search("  "), []);
    assert.equal(c.asked.length, 1);
  });

  it("puts a name that has the word whole before one that only holds its letters", async () => {
    const trigger = entry("audio_trigger", { name: "Audio Trigger" });
    const c = await computer({ entries: [trigger, entry("my_rig", { name: "My Rig" })] });
    const { found } = (await c.act(AddonAction.Find, { query: "rig" })) as State & { found: string[] };
    assert.deepEqual(found, ["my_rig", "audio_trigger"]);
  });

  const passedOver: Array<[string, object[], object[]]> = [
    ["a theme", [strange({ type: "theme" })], []],
    ["one the site blocks", [strange()], [{ id: STRANGER, reason: "harmful" }]],
    ["one for a newer Blender", [strange({ blender_version_min: "6.0.0" })], []],
    ["one whose archive is elsewhere", [strange({ archive_url: "https://example.com/a.zip" })], []],
    ["an id that is a path", [strange({ id: "../../config" })], []],
    ["an id of every object", [strange({ id: "__proto__" })], []],
  ];
  for (const [what, entries, blocklist] of passedOver)
    it(`passes over ${what}`, async () => {
      const c = await computer({ entries, blocklist });
      const state = (await c.act(AddonAction.Find, { query: "shiny" })) as State & { found: string[] };
      assert.deepEqual(state.found, []);
    });

  it("installs an asset library, and does not call it switched off", async () => {
    const id = "poly_haven";
    const c = await computer({ entries: [entry(id, { type: "asset-library" })], command: undefined });
    const state = await c.press(AddonAction.Install, [id], [id]);
    assert.deepEqual(state.work?.failures, []);
    assert.equal(stateOf(state, id).mine?.on, undefined);
  });
});
