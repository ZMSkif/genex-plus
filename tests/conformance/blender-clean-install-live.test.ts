// A computer on which nobody has set Blender up: the page's own press installs the whole set for making a game
// from the official site, and the rig add-ons then rig a figure. It runs in a user folder of its own, made
// empty and removed afterwards, so the person's Blender, its add-ons and settings are never touched and may be
// open. Opt-in: STUDIO_BLENDER_TESTS=1 and STUDIO_BLENDER_INSTALL=1, Windows with Blender 5.3. It downloads
// about 133 MB and starts one windowless Blender for each add-on and one more. Add-on ids in place of the 1,
// with commas between them, install only those and rig nothing.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import type { PluginContext } from "../../src/plugin-sdk/index.d.ts";
import { AddonAction } from "../../src/plugins/blender-production/addon-desk.ts";
import { blenderUserFolder, RECOMMENDED } from "../../src/plugins/blender-production/addons.ts";
import { productionBackend } from "../../src/plugins/blender-production/backend.ts";
import { systemDeps } from "../../src/plugins/blender-production/own-blender.ts";
import { MINUTE_MS, SECOND_MS } from "../../src/shared/duration.ts";
import { tmpDir } from "../helpers/tmp.ts";

const run = promisify(execFile);
const PROGRAM = path.join(process.env.ProgramFiles ?? "", "Blender Foundation", "Blender 5.3", "blender.exe");
const WANTED = process.env.STUDIO_BLENDER_INSTALL ?? "";
const IDS = WANTED === "1" ? RECOMMENDED : WANTED.split(",").filter(Boolean);
const isAsked = process.env.STUDIO_BLENDER_TESTS === "1" && IDS.length > 0;
const isLive = process.platform === "win32" && isAsked && existsSync(PROGRAM);
const INSTALL_TIMEOUT_MS = 40 * MINUTE_MS;
const MARK = "RIGGED ";

/** A CloudRig figure generated from its metarig, a Mixamo skeleton in its proportions, and controls over that. */
const RIG = `
import bpy, json
out = {}
def only(thing):
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.select_all(action="DESELECT")
    thing.hide_set(False)
    thing.select_set(True)
    bpy.context.view_layer.objects.active = thing
def armatures():
    return {o.name for o in bpy.data.objects if o.type == "ARMATURE"}
def attempt(name, step):
    try:
        out[name] = step()
    except Exception as error:
        out[name] = f"failed: {error}"
def cloudrig():
    bpy.ops.object.cloudrig_metarig_add(metarig_name="META-Cloud_Human")
    before = armatures()
    only(bpy.context.object)
    bpy.ops.pose.cloudrig_generate()
    return max(len(bpy.data.objects[name].data.bones) for name in armatures() - before)
def mixamo():
    bpy.ops.object.mode_set(mode="OBJECT") if bpy.context.object and bpy.context.object.mode != "OBJECT" else None
    before = armatures()
    bpy.ops.object.armature_human_metarig_add()
    source = bpy.data.objects[next(iter(armatures() - before))]
    bpy.context.scene.bp_retarget.source = source
    before = armatures()
    bpy.ops.bpr.create_mixamo()
    skeleton = bpy.data.objects[next(iter(armatures() - before))]
    return skeleton.name if "mixamorig:Hips" in skeleton.data.bones else "no Hips"
def controls():
    skeleton = bpy.data.objects[out["mixamo"]]
    only(skeleton)
    before = len(skeleton.data.bones)
    bpy.ops.mr.make_rig(bake_anim=False, ik_arms=True, ik_legs=True)
    return len(skeleton.data.bones) - before
bpy.ops.preferences.addon_enable(module="rigify")
attempt("cloudrig", cloudrig)
attempt("mixamo", mixamo)
attempt("controls", controls)
print("${MARK}" + json.dumps(out))
`;

interface State {
  addons: Array<{ id: string; mine?: { version: string; on?: boolean } }>;
  work: { active: boolean; done: string[]; failures: unknown[] } | null;
  refusal: { code: string } | null;
}

describe("a computer where nobody has set Blender up", { skip: !isLive && "opt-in" }, () => {
  it("gets the set from one press, and the rig add-ons rig a figure", {
    timeout: INSTALL_TIMEOUT_MS,
  }, async (t) => {
    const home = await tmpDir("studio-clean-blender-");
    const folder = blenderUserFolder("5.3.0", home, "win32") ?? assert.fail("no user folder");
    await mkdir(folder, { recursive: true });
    const backend = productionBackend({
      ...systemDeps("win32", home),
      system: "win32-x64",
      fetch,
      // The folder is this test's own, so a Blender the person has open does not matter.
      isRunning: async () => false,
    });
    const services: Record<string, unknown> = {
      "runtime.detect": { id: "blender", state: "ready", version: "5.3.0", path: PROGRAM },
      "storage.root": path.join(home, "storage"),
    };
    const context = { project: null, signal: t.signal, callId: 1, host: async (name: string) => services[name] };
    const act = (name: string, args: Record<string, unknown> = {}) =>
      (backend.action ?? assert.fail())(name, args, context as unknown as PluginContext) as Promise<State>;

    let state = await act(AddonAction.Install, { ids: IDS, on: IDS });
    assert.equal(state.refusal, null);
    let told = 0;
    while (state.work?.active) {
      await wait(SECOND_MS);
      state = await act(AddonAction.State);
      const done = state.work?.done.length ?? 0;
      if (done > told) t.diagnostic(`${done} of ${IDS.length} installed`);
      told = done;
    }
    t.diagnostic(`failures: ${JSON.stringify(state.work?.failures)}`);
    const mine = new Map(state.addons.map((addon) => [addon.id, addon.mine]));
    const missing = IDS.filter((id) => !mine.get(id));
    assert.deepEqual(missing, [], "installed");
    const off = IDS.filter((id) => !mine.get(id)?.on);
    assert.deepEqual(off, [], "switched on");
    if (WANTED !== "1") return;

    const script = path.join(home, "rig.py");
    await writeFile(script, RIG);
    const env = { ...process.env, BLENDER_USER_RESOURCES: folder };
    const options = { env, timeout: 5 * MINUTE_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true };
    const { stdout } = await run(PROGRAM, ["--background", "--python-exit-code", "1", "--python", script], options);
    const said = stdout.split(/\r?\n/).find((line) => line.startsWith(MARK)) ?? assert.fail(stdout.slice(-4000));
    t.diagnostic(said);
    const rigged = JSON.parse(said.slice(MARK.length)) as Record<string, unknown>;
    assert.ok(Number(rigged.cloudrig) > 100, "CloudRig made a control rig");
    assert.doesNotMatch(String(rigged.mixamo), /^(no Hips|failed)/);
    assert.ok(Number(rigged.controls) > 0, "Mixamo Rig added its controls");
  });
});
