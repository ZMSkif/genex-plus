// genex/clip_check for real: clips whose one defect has a known size, measured by the Blender installed on this
// computer through the process sandbox. Opt-in as blender-production-live.test.ts is; `STUDIO_BLENDER_KEEP`
// names a folder to keep the answers in.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { type LiveProduction, liveProduction, type ToolAnswer } from "../helpers/blender-production.ts";

const isLive = process.platform === "win32" && process.env.STUDIO_BLENDER_TESTS === "1";
const CLIPS = "assets/clips.blend";
const PARTS = [
  ...["head=Body:neck,head", "torso=Body:hips,spine,chest", "sword=Sword"],
  ...["L", "R"].flatMap((side) => [
    `hand.${side}=Body:hand.${side}*`,
    `arm.${side}=Body:upper_arm.${side},forearm.${side}`,
    `leg.${side}=Body:thigh.${side},shin.${side}`,
    `foot.${side}=Body:foot.${side}`,
  ]),
];
const CHECK = {
  object: "Rig",
  parts: PARTS,
  items: ["sword"],
  feet: ["foot.L", "foot.R"],
  limbs: ["arm.R=upper_arm.R,forearm.R,hand.R"],
  floor: 0,
};

interface Row {
  kind: string;
  who: string;
  frame: number;
  worst: number;
}

describe("a clip's check in the installed Blender", {
  skip: !isLive && "Windows with STUDIO_BLENDER_TESTS=1 only",
}, () => {
  let live: LiveProduction;
  const answers: Record<string, ToolAnswer> = {};

  /** Check one clip; answers what was found, and what was not covered as one text. */
  async function check(action: string, more: Record<string, unknown> = {}) {
    const answer = await live.run({
      tool: "genex/clip_check",
      file: CLIPS,
      arguments: { ...CHECK, action, ...more },
    });
    answers[`${action} ${Object.keys(more).join(" ")}`] = answer;
    const { found, not_covered: gaps } = answer.result as { found: Row[]; not_covered: string[] };
    return { answer, found, gaps: gaps.join("\n") };
  }

  before(async () => {
    live = await liveProduction({ also: ["clips"] });
  });

  after(async () => {
    const keep = process.env.STUDIO_BLENDER_KEEP;
    if (keep) await mkdir(keep, { recursive: true });
    if (keep) await writeFile(path.join(keep, "answers.json"), JSON.stringify(answers, null, 2));
    await live?.dispose();
  });

  it("finds nothing in the clean one, gives no pass, and names a hand the call leaves out", async () => {
    const { answer, found, gaps } = await check("clean");
    assert.deepEqual(found, []);
    assert.equal(answer.pass, undefined);
    assert.doesNotMatch(gaps, /in no part/);
    const left = await check("clean", { parts: PARTS.filter((part) => !part.startsWith("hand.L")) });
    assert.match(left.gaps, /hand\.L/);
  });

  it("finds the hand in the chest", async () => {
    const { answer, found } = await check("hit");
    assert.equal(answer.pass, false);
    const row = found.find(({ kind, who }) => kind === "intersection" && who === "hand.R and torso");
    assert.ok(row && row.frame > 3 && row.frame < 11, JSON.stringify(found));
  });

  for (const [clip, kind, who, worst] of [
    ["twisted", "twist", "arm.R: forearm.R", 100],
    ["slide", "foot_slide", "foot.L", 0.12],
    ["sink", "under_floor", "foot.L", 0.05],
    ["pop", "jump", "head", 40.1],
  ] as const)
    it(`measures the known defect: ${clip}`, async () => {
      const { answer, found } = await check(clip);
      assert.equal(answer.pass, false);
      assert.deepEqual([...new Set(found.map((row) => row.kind))], [kind], JSON.stringify(found));
      const row = found.find((one) => one.who === who) ?? assert.fail(JSON.stringify(found));
      assert.ok(Math.abs(row.worst - worst) < 0.03 * worst, `${row.worst}`);
    });

  it("tells an edge that leads the blow from one that trails it, and where it points in the hand", async () => {
    const strike = [2, 12];
    const leads = await check("swing", { edge: "sword:+Z=hand.R:0,0,1", strike });
    assert.deepEqual(leads.found, []);
    const trails = await check("swing", { edge: "sword:-Z=hand.R", strike });
    assert.deepEqual(
      trails.found.map(({ kind }) => kind),
      ["edge_trails"],
    );
    assert.match(trails.gaps, /agreed direction/);
    const { edge_in_hand: edge } = trails.answer.result as { edge_in_hand: { direction: number[] } };
    assert.ok((edge.direction[2] ?? 0) < -0.99, JSON.stringify(edge));
  });
});
