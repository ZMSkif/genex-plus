/**
 * `genex/clip_check` and what `run-script` answers, as far as they go without Blender: the measuring runs
 * on scenes of plain boxes with one known defect each, in the Python of this computer.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { before, describe, it } from "node:test";
import { buildRequest } from "../../src/plugins/blender-production/request.ts";
import { PYTHON, pythonJson } from "../helpers/python.ts";
import { tmpDir } from "../helpers/tmp.ts";

const TOOLS = "src/plugins/blender-production/tools";
const FIXTURES = "tests/fixtures/blender-production";
const skip = PYTHON ? false : "there is no Python on this computer";

interface Row {
  kind: string;
  who: string;
  frame: number;
  worst: number;
}
interface Clip {
  pass?: boolean;
  found: Row[];
  worst_frames: number[];
  not_covered: string[];
  cut_short?: { at_frame: number; next_frames: number[] };
  verdict: string;
  refused?: string;
}

describe("a clip's check", { skip }, () => {
  let clips: Record<string, Clip>;
  const clip = (name: string) => clips[name] ?? assert.fail(name);
  /** The one defect a case has, as "kind who". */
  const only = (name: string): Row => {
    const { found, pass } = clip(name);
    assert.deepEqual([found.length, pass], [1, false], `${name}: ${JSON.stringify(found)}`);
    return found[0] ?? assert.fail(name);
  };

  before(async () => {
    clips = await pythonJson(`${FIXTURES}/clip_stand_in.py`, [TOOLS]);
  });

  it("finds nothing in a clean one, and still does not call it good", () => {
    const { pass, found, not_covered, verdict } = clip("clean");
    assert.deepEqual([pass, found], [undefined, []]);
    assert.match(not_covered.join(" "), /head and torso/, "a joint between two parts is named as not covered");
    for (const { verdict } of Object.values(clips).filter((answer) => answer.verdict))
      assert.doesNotMatch(verdict, /good|fine|approved/i);
    assert.match(verdict, /not a pass/i);
  });

  for (const [name, kind, who, frame, worst] of [
    ["hand in head", "intersection", "hand and head", 6.5, 0.15],
    ["sword deeper in hand", "intersection", "hand and sword", 5, 0.09],
    ["under the floor", "under_floor", "foot", 9, 0.03],
    ["foot slide", "foot_slide", "foot", 13, 0.12],
    ["twisted forearm", "twist", "arm: fore", 13, 108],
    ["jump", "jump", "wrist", 7, 50],
    ["edge turned over", "edge_turned", "sword", 1, 180],
  ] as const)
    it(`finds the known defect and its worst frame: ${name}`, () => {
      const row = only(name);
      assert.deepEqual([row.kind, row.who, row.frame], [kind, who, frame]);
      assert.ok(Math.abs(row.worst - worst) < 0.02 * worst + 0.002, `${row.worst}`);
      assert.deepEqual(clip(name).worst_frames, [frame]);
    });

  it("finds an edge that trails the blow it was told of", () => {
    const row = only("edge trails");
    assert.deepEqual([row.kind, row.worst], ["edge_trails", 180]);
    assert.ok(row.frame >= 4 && row.frame <= 8);
  });

  it("takes a swing for no twist, a steady fast turn for no jump, and a walk on the spot for no slide", () => {
    for (const name of ["swung, not twisted", "fast but steady", "walk on the spot"])
      assert.deepEqual(clip(name).found, [], name);
  });

  it("takes a corner beside a surface's edge for no depth, however the rounding falls", () => {
    const { depths } = clips as unknown as { depths: Record<string, number> };
    assert.equal(depths["straight under a face"], 0.02);
    assert.equal(depths["in front of it"], 0);
    assert.ok((depths["beside its edge, level with it"] ?? 1) < 1e-6);
  });

  it("says what it did not cover", () => {
    const missing = (name: string, words: RegExp) => {
      assert.equal(clip(name).pass, undefined, name);
      assert.match(clip(name).not_covered.join("\n"), words, name);
    };
    missing("hand left out", /hand\.L is in no part/);
    for (const words of [/held item/, /floor/, /feet/, /limbs/, /edge/]) missing("nothing named", words);
    missing("foot in the air", /foot never came/);
    missing("edge not agreed", /agreed/);
    missing("whole frames skipped", /jumps/);
  });

  it("says when its time ran out, and which frames are left", () => {
    const { cut_short, pass } = clip("cut short");
    assert.equal(pass, undefined);
    assert.ok(cut_short && cut_short.at_frame < 13);
    assert.deepEqual(cut_short.next_frames, [Math.floor(cut_short.at_frame), 13]);
  });

  it("refuses what it could not measure honestly", () => {
    for (const [name, words] of [
      ["a bad step", /step/],
      ["feet without a floor", /floor/],
      ["a strike with no edge", /edge/],
      ["an unknown item", /axe/],
      ["an edge of nothing held", /items/],
    ] as const)
      assert.match(clip(name).refused ?? "", words, name);
  });

  it("reads parts and directions as the skills write them", () => {
    const { words, directions } = clips as unknown as Record<string, Record<string, unknown[]>>;
    assert.deepEqual(words, {
      "sword=Sword": ["sword", "Sword", []],
      "hand.R=Body:hand.R*,wrist.R": ["hand.R", "Body", ["hand.R*", "wrist.R"]],
      "head=Body:lib:Head": ["head", "Body", ["lib:Head"]],
    });
    assert.deepEqual(directions, { "-X": [-1, 0, 0], "+Z": [0, 0, 1], "0,3,4": [0, 0.6, 0.8] });
  });
});

it("a clip's check takes parts and an edge as the skills write them, and keeps no scene", async () => {
  const directory = await tmpDir("clip-check-");
  await writeFile(path.join(directory, "hero.blend"), "x");
  const call = (values: Record<string, unknown>, save?: boolean) =>
    buildRequest({ tool: "genex/clip_check", file: "hero.blend", inputs: [], values, save }, directory, "hero-v001");
  const values = {
    object: "Rig",
    action: "attack",
    parts: ["torso=Body:hips,spine*", "hand.R=Body:hand.R*", "sword=Sword"],
    edge: "sword:-X=hand.R:0,0,1",
  };
  const { argv } = await call(values);
  assert.ok(argv.includes("--edge=sword:-X=hand.R:0,0,1"));
  assert.ok(argv.includes("hand.R=Body:hand.R*"));
  assert.ok(argv.every((token) => typeof token === "string"));
  await assert.rejects(call(values, true), /nothing to save/);
  await assert.rejects(call({ ...values, seconds: 900 }), /seconds must be from 1 to 240/);
  await assert.rejects(call({ ...values, parts: ["--save=x"] }), /parts/);
});

describe("what a script of the agent's answers", { skip }, () => {
  it("is delivered whatever it is, or refused in words", async () => {
    const said = await pythonJson<Record<string, { answer?: unknown; answer_refused?: string }>>(
      `${FIXTURES}/script_answers.py`,
      [TOOLS, "src/plugins/blender-production/vendor/blender-skills/shared"],
    );
    assert.deepEqual(said.dict, { answer: { tris: 12 } });
    assert.deepEqual(said.list, { answer: [1, 2] });
    assert.deepEqual(said.text, { answer: "done" });
    assert.deepEqual(said.none, { answer: null });
    assert.deepEqual(said.vector, { answer: { at: [0.5, 1.5], names: ["a", "b"] } });
    assert.deepEqual(said.unset, {});
    for (const name of ["object", "not a number", "circle", "huge"]) {
      const { answer_refused: refused = "" } = said[name] ?? {};
      assert.ok(!("answer" in (said[name] ?? {})), name);
      assert.match(refused, /result/, name);
    }
    assert.match(said.object?.answer_refused ?? "", /Thing/);
  });
});
