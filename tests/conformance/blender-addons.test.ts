/**
 * The add-ons Blender Production copies into a job, over a made-up Blender user folder: which are
 * found, which are refused and why, and that the person's folder is only read.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import {
  ADDONS,
  AddonRuns,
  addonRuns,
  BUILT_IN_ADDONS,
  chooseAddons,
  blenderUserFolder,
  installedAddons,
  officialAddons,
  packAddons,
} from "../../src/plugins/blender-production/addons.ts";
import { tmpDir } from "../helpers/tmp.ts";

const LOD = "lod_gen";
const manifest = (id: string) => `schema_version = "1.0.0"\nid = "${id}"\nversion = "1.2.3"\n[permissions]\nid = "x"\n`;

/** A Blender add-on folder holding the named add-ons. */
async function person(...ids: string[]) {
  const root = await tmpDir("blender-addons-");
  const folder = path.join(root, "blender_org");
  for (const id of ids) {
    await mkdir(path.join(folder, id, "wheels"), { recursive: true });
    await mkdir(path.join(folder, id, "__pycache__"));
    await writeFile(path.join(folder, id, "blender_manifest.toml"), manifest(id));
    await writeFile(path.join(folder, id, "__init__.py"), `# ${id}\n`);
    await writeFile(path.join(folder, id, "wheels/a.whl"), Buffer.from([0, 10, 255]));
    await writeFile(path.join(folder, id, "__pycache__/a.pyc"), "old");
  }
  return { root, folder, pack: path.join(root, "jobs/addons.pack") };
}

/** A folder's every file with its size and time. */
async function listing(folder: string) {
  const names = (await readdir(folder, { recursive: true })).sort();
  return Promise.all(names.map(async (name) => [name, (await stat(path.join(folder, name))).mtimeMs]));
}

describe("Blender Production's add-ons", () => {
  it("are found by their own manifests, catalogue ones only", async () => {
    const { folder } = await person(LOD, "univ", "not_in_the_catalogue");
    await writeFile(path.join(folder, "univ/blender_manifest.toml"), manifest("another"));
    assert.deepEqual(await installedAddons(folder), { [LOD]: "1.2.3" });
    assert.deepEqual(await installedAddons(path.join(folder, "nowhere")), {});
  });

  it("are copied into one file with their wheels, leaving the person's folder as it was", async () => {
    const { folder, pack } = await person(LOD, "univ");
    const before = await listing(folder);
    assert.deepEqual(await packAddons(new Map([[LOD, { folder }]]), pack), { [LOD]: "1.2.3" });
    const bytes = await readFile(pack);
    const line = bytes.indexOf("\n");
    const files = JSON.parse(bytes.subarray(0, line).toString()) as Array<{ path: string; size: number }>;
    assert.deepEqual(
      files.map((file) => file.path),
      [`${LOD}/__init__.py`, `${LOD}/blender_manifest.toml`, `${LOD}/wheels/a.whl`],
    );
    assert.equal(bytes.length, line + 1 + files.reduce((sum, { size }) => sum + size, 0));
    assert.deepEqual([...bytes.subarray(-3)], [0, 10, 255]);
    assert.deepEqual(await listing(folder), before);
  });

  it("are refused with a code that says what to do", () => {
    const installed = { [LOD]: "1.0.0", thebetterbaker: "1.0.0", goblend: "1.0.0" };
    const refused: Array<[string[], string]> = [
      [["no_such_addon"], "addon-unknown"],
      [["constructor"], "addon-unknown"],
      [["../lod_gen"], "addon-unknown"],
      [["os"], "addon-unknown"],
      [["univ"], "addon-missing"],
      [["thebetterbaker"], "addon-window-only"],
      [["goblend"], "addon-needs-project"],
      [Object.keys(ADDONS).slice(0, 9), "addon-too-many"],
    ];
    for (const [names, code] of refused) assert.throws(() => chooseAddons(names, installed, "5.3"), { code }, names[0]);
    assert.deepEqual(chooseAddons([LOD, "rigify", LOD], installed, "5.3"), { builtIn: ["rigify"], official: [LOD] });
  });

  it("are refused when their folder holds a link, and no pack is left", async () => {
    const { root, folder, pack } = await person(LOD);
    await mkdir(path.join(root, "private"));
    await writeFile(path.join(root, "private/key.txt"), "secret");
    await symlink(path.join(root, "private"), path.join(folder, LOD, "data"), "junction");
    await assert.rejects(packAddons(new Map([[LOD, { folder }]]), pack), { code: "addon-unusable" });
    assert.ok(!existsSync(pack));
  });

  it("claim to run in the background only once that was shown", () => {
    for (const id of BUILT_IN_ADDONS) assert.ok(!Object.hasOwn(ADDONS, id), id);
    assert.equal(addonRuns(LOD).runs, AddonRuns.Background);
    assert.equal(addonRuns("bool_tool").runs, AddonRuns.Unknown);
    assert.ok(addonRuns("goblend").why);
  });

  it("are looked for in the folder of the Blender that runs the job", () => {
    const at = officialAddons(blenderUserFolder("5.3.0", path.join("C:", "people", "ada"), "win32") ?? "");
    assert.match(
      at.replaceAll("\\", "/"),
      /ada\/AppData\/Roaming\/Blender Foundation\/Blender\/5\.3\/extensions\/blender_org$/,
    );
    assert.equal(blenderUserFolder("..", "x", "win32"), null);
  });

  it("are not reached through run-tool, whose catalogue leaves the script runner out", async () => {
    const catalog = await readFile("src/plugins/blender-production/catalog.json", "utf8");
    assert.ok(!catalog.includes("run_script"));
  });
});
