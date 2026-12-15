/**
 * What Blender Production ships of other people's work: the two skill collections unchanged at their
 * pinned commits, every script that runs taken from them, and a closed list that matches what each
 * script's own parser declares.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { buildPlugins } from "../../scripts/build-plugins.mjs";
import { CATALOG, NUMBER_LIMITS, POLICY, PROVEN, SceneNeed } from "../../src/plugins/blender-production/policy.ts";
import type { PluginManifest } from "../../src/shared/plugins.ts";
import { candidatePaths } from "../../src/substrate/plugins/native-candidates.ts";
import { tmpDir } from "../helpers/tmp.ts";

const PLUGIN = "src/plugins/blender-production";
const VENDOR = `${PLUGIN}/vendor`;
const RECORD = "vendor.json";
/** The scripts that could start programs or run any Python: see the plugin's section in docs/plugins.md. */
const NOT_SHIPPED = ["run_in_blender", "check_addon", "batch_process", "track_camera", "vse_edit", "build_template"];

interface Repo {
  id: string;
  commit: string;
  files: Record<string, string>;
}

const filesUnder = async (folder: string) =>
  (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(folder, path.join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
    .sort();

describe("Blender Production's vendored skills", () => {
  it("are byte for byte the recorded files, and nothing else is there", async () => {
    const repos = JSON.parse(await readFile(path.join(VENDOR, RECORD), "utf8")) as Repo[];
    const recorded = repos.flatMap(({ id, files }) => Object.keys(files).map((file) => `${id}/${file}`));
    assert.deepEqual(await filesUnder(VENDOR), [...recorded, RECORD].sort());
    for (const { id, commit, files } of repos) {
      assert.match(commit, /^[0-9a-f]{40}$/);
      assert.ok(files.LICENSE, `${id} keeps its license`);
      for (const [file, sha256] of Object.entries(files)) {
        const bytes = await readFile(path.join(VENDOR, id, file));
        assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, `${id}/${file}`);
      }
    }
  });

  it("run only as the closed list says, with arguments their parsers declare", async () => {
    assert.deepEqual(Object.keys(POLICY).sort(), Object.keys(CATALOG).sort());
    const limited = new Set<string>();
    for (const [id, policy] of Object.entries(POLICY)) {
      const { script, options } = CATALOG[id] ?? assert.fail(id);
      await readFile(path.join(PLUGIN, script));
      assert.ok(!NOT_SHIPPED.some((name) => id.endsWith(`/${name}`)), id);
      const rules = [policy.files, policy.contents, policy.words, policy.outputs, policy.refused, policy.patterns];
      for (const flag of [...rules, policy.choices].flatMap((rule) => Object.keys(rule ?? {})))
        assert.ok(flag in options, `${id} has --${flag}`);
      assert.equal(policy.saves !== undefined, "save" in options, `${id} says whether it saves`);
      if (options.blend?.required) assert.equal(policy.scene, SceneNeed.Needed, id);
      for (const flag of Object.keys(options)) limited.add(flag);
    }
    for (const flag of Object.keys(NUMBER_LIMITS)) assert.ok(limited.has(flag), `some tool has --${flag}`);
    for (const id of Object.keys(PROVEN)) assert.ok(id in POLICY, id);
  });

  it("reach the built package unchanged, every script in the file a job is handed", async () => {
    const resources = await tmpDir("blender-production-built-");
    await buildPlugins(path.resolve("."), resources, { dependencies: false });
    const built = path.join(resources, "plugins/blender-production");
    const toolbox = JSON.parse(await readFile(path.join(built, "toolbox.json"), "utf8")) as Record<string, string>;
    for (const { script } of Object.values(CATALOG))
      assert.equal(toolbox[script], await readFile(path.join(PLUGIN, script), "utf8"), script);
    const manifest = JSON.parse(await readFile(path.join(built, "plugin.json"), "utf8")) as PluginManifest;
    for (const skill of manifest.skills) {
      if (!("file" in skill)) assert.fail("every skill is a file");
      const index = await readFile(path.join(built, skill.file), "utf8");
      const references = skill.references ?? [];
      for (const file of references)
        assert.equal(await readFile(path.join(built, file), "utf8"), await readFile(path.join(PLUGIN, file), "utf8"));
      const named = [...index.matchAll(/`((?:vendor|skills\/references)\/[^`]+\.md)`/g)].map(([, file]) => file ?? "");
      for (const file of named) assert.ok(references.includes(file), `${skill.name} can open ${file}`);
      assert.doesNotMatch(index, /`references\//, `${skill.name} names its references by their whole path`);
      const tools = [...index.matchAll(/`((?:skills|image-to-3d|genex)\/[a-z_0-9]+)`/g)].map(([, id]) => id ?? "");
      for (const id of tools) assert.ok(id in POLICY, `${skill.name} names ${id}`);
    }
  });
});

it("Blender Production finds the Blender that Local Blender downloads on Windows", async () => {
  const runtimes = async (id: string) =>
    (JSON.parse(await readFile(`src/plugins/${id}/plugin.json`, "utf8")) as PluginManifest).nativeRuntimes ?? [];
  const [local] = await runtimes("blender");
  const [ours] = await runtimes("blender-production");
  const pins = (local?.installs ?? []).filter(({ platform }) => platform?.startsWith("win32"));
  assert.ok(pins.length > 0, "Local Blender pins a Windows Blender");
  for (const { executable } of pins) {
    const installed = path.win32.join("C:\\data", "native-runtimes", "blender", local?.id ?? "", executable);
    const found = await candidatePaths(
      ours?.candidates.find((file) => file.startsWith("studio:native-runtimes/")) ?? "",
      {
        platform: "win32",
        env: {},
        home: "",
        studio: "C:\\data",
        storage: "",
        settings: {},
        list: async () => [executable.split("/")[0] ?? ""],
        registryValue: async () => null,
        registryKeys: async () => [],
      },
    );
    assert.deepEqual(found, [installed]);
  }
});
