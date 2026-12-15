/**
 * What the Sound effects plugin does to the model's raw audio before a game gets it: the sound starts
 * at its attack and keeps all of it, its tail ends where it has died away, a shot is the one event
 * asked for, a loop's end runs into its start, and the peak is where every sound's is. The sounds
 * here are made by formula; no model runs.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  generatedSeconds,
  PEAK,
  SoundProblem,
  shapeLoop,
  shapeSound,
  splitChannels,
  wavBytes,
} from "../../src/plugins/stable-audio/lib/sound.mjs";

const RATE = 44100;
const ms = (value: number) => Math.round((value / 1000) * RATE);
const db = (value: number) => 10 ** (value / 20);

/** A repeatable noise source, -1 to 1. */
function noise(seed = 1) {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 2147483648 - 1;
  };
}

/** `seconds` of hiss at `level`, with a hit (loudest at its first sample, then decaying) at each of `hits`. */
function recording(options: {
  seconds: number;
  hiss?: number;
  hits: Array<{ at: number; peak: number; decay: number }>;
}) {
  const next = noise();
  const out = new Float32Array(Math.round(options.seconds * RATE));
  for (let i = 0; i < out.length; i++) out[i] = next() * (options.hiss ?? 0);
  for (const hit of options.hits)
    for (let i = ms(hit.at), k = 0; i < out.length; i++, k++)
      out[i] = (out[i] ?? 0) + hit.peak * Math.exp(-k / ms(hit.decay)) * Math.cos(k * 0.2);
  return out;
}

const peakOf = (samples: Float32Array) => samples.reduce((most, value) => Math.max(most, Math.abs(value)), 0);
const stereo = (samples: Float32Array) => [samples, samples.slice()];
const coded = (code: string) => (error: { code?: string }) => {
  assert.equal(error.code, code);
  return true;
};

describe("a one-shot sound", () => {
  for (const [what, hiss] of [
    ["digital silence", 0],
    ["a faint hiss", db(-55)],
    ["an audible hiss", db(-36)],
  ] as const) {
    it(`starts at its attack after ${what}, with the whole attack kept`, () => {
      const raw = recording({ seconds: 3, hiss, hits: [{ at: 400, peak: 0.5, decay: 60 }] });
      const shaped = shapeSound(stereo(raw), { seconds: 0.5, mono: false });
      const left = shaped.channels[0] as Float32Array;
      const loudest = left.findIndex((value) => Math.abs(value) >= PEAK * 0.99);
      assert.ok(loudest >= 0 && loudest <= ms(3), `the hit's first sample is ${loudest} samples in`);
      assert.ok(Math.abs(peakOf(left) - PEAK) < 1e-4, "the attack was not cut or faded");
    });
  }

  it("starts at a sharp attack, not at the few faint milliseconds the model puts before it", () => {
    const raw = recording({ seconds: 3, hits: [{ at: 400, peak: 0.5, decay: 60 }] });
    for (let i = ms(385); i < ms(400); i++) raw[i] = 0.5 * db(-34) * Math.cos(i * 0.2);
    const left = shapeSound(stereo(raw), { seconds: 0.5, mono: false }).channels[0] as Float32Array;
    const loudest = left.findIndex((value) => Math.abs(value) >= PEAK * 0.99);
    assert.ok(loudest >= 0 && loudest <= ms(3), `the hit's first sample is ${loudest} samples in`);
  });

  it("keeps a slow rise from where it can first be heard", () => {
    const raw = new Float32Array(3 * RATE);
    for (let i = 0; i < ms(800); i++) raw[ms(500) + i] = (i / ms(800)) ** 2 * Math.sin(i * 0.1);
    const shaped = shapeSound([raw], { seconds: 2, mono: true });
    assert.ok(shaped.seconds > 0.65 && shaped.seconds < 0.85, `${shaped.seconds} s of the 0.8 s rise`);
  });

  it("ends where the sound has died away, not at the length asked for, and ends in silence", () => {
    const raw = recording({ seconds: 3, hiss: db(-70), hits: [{ at: 200, peak: 0.8, decay: 20 }] });
    const shaped = shapeSound(stereo(raw), { seconds: 1.5, mono: false });
    assert.ok(shaped.seconds > 0.08 && shaped.seconds < 0.3, `${shaped.seconds} s`);
    for (const channel of shaped.channels) assert.ok(Math.abs(channel.at(-1) ?? 1) < 1e-3, "no click at its end");
  });

  it("is never longer than asked, and fades when it is cut while it still rings", () => {
    const raw = recording({ seconds: 3, hits: [{ at: 100, peak: 0.8, decay: 900 }] });
    const shaped = shapeSound(stereo(raw), { seconds: 0.4, mono: false });
    assert.equal(shaped.channels[0]?.length, Math.round(0.4 * RATE));
    assert.ok(Math.abs(shaped.channels[0]?.at(-1) ?? 1) < 1e-3);
  });

  it("is the loudest of several events: not a faint click before it, nor the next hit", () => {
    const raw = recording({
      seconds: 3,
      hits: [
        { at: 100, peak: 0.08, decay: 5 },
        { at: 900, peak: 0.8, decay: 30 },
        { at: 1900, peak: 0.5, decay: 30 },
      ],
    });
    const shaped = shapeSound(stereo(raw), { seconds: 1, mono: false });
    const left = shaped.channels[0] as Float32Array;
    assert.ok(left.findIndex((value) => Math.abs(value) >= PEAK * 0.99) <= ms(3), "it starts with the loud hit");
    assert.ok(shaped.seconds < 0.5, `${shaped.seconds} s: the third event is not in it`);
  });
});

describe("a longer sound", () => {
  it("keeps all its events, such as four steps, up to the length asked for", () => {
    const hits = [300, 900, 1500, 2100].map((at) => ({ at, peak: 0.6, decay: 25 }));
    const shaped = shapeSound(stereo(recording({ seconds: 6, hits })), { seconds: 4, mono: false });
    assert.ok(shaped.seconds > 1.8 && shaped.seconds < 2.3, `${shaped.seconds} s holds the four steps`);
  });

  it("keeps the several events of a sound as short as a reload", () => {
    const hits = [200, 600, 1000, 1400].map((at) => ({ at, peak: 0.6, decay: 15 }));
    const shaped = shapeSound(stereo(recording({ seconds: 3, hits })), { seconds: 1.5, mono: false });
    assert.ok(shaped.seconds > 1.2 && shaped.seconds < 1.45, `${shaped.seconds} s holds the four clicks`);
  });

  it("starts where the length asked for holds the most sound, not at a faint event long before it", () => {
    const faint = { at: 100, peak: 0.05, decay: 15 };
    const hits = [1500, 1900, 2300].map((at) => ({ at, peak: 0.7, decay: 15 }));
    const raw = recording({ seconds: 4, hits: [faint, ...hits] });
    const shaped = shapeSound(stereo(raw), { seconds: 1.5, mono: false });
    const left = shaped.channels[0] as Float32Array;
    assert.ok(left.findIndex((value) => Math.abs(value) >= PEAK * 0.99) <= ms(3), "it starts at the first loud event");
    assert.ok(shaped.seconds > 0.8 && shaped.seconds < 1.1, `${shaped.seconds} s holds all three`);
  });

  it("keeps a steady sound whole instead of taking its level for background noise", () => {
    const raw = recording({ seconds: 6, hiss: 0.3, hits: [] });
    assert.ok(Math.abs(shapeSound(stereo(raw), { seconds: 5, mono: false }).seconds - 5) < 0.01);
  });
});

describe("a sound's channels and level", () => {
  it("has its peak at the same level whatever the model's was, over full scale included", () => {
    for (const peak of [0.02, 0.4, 2.5]) {
      const raw = recording({ seconds: 2, hits: [{ at: 100, peak, decay: 50 }] });
      const shaped = shapeSound(stereo(raw), { seconds: 1, mono: false });
      assert.ok(Math.abs(peakOf(shaped.channels[0] as Float32Array) - PEAK) < 1e-4, String(peak));
    }
  });

  it("is one channel when asked, and does not cancel out when the two are each other's opposite", () => {
    const raw = recording({ seconds: 2, hits: [{ at: 100, peak: 0.5, decay: 50 }] });
    const shaped = shapeSound([raw, raw.map((value) => -value)], { seconds: 1, mono: true });
    assert.equal(shaped.channels.length, 1);
    assert.ok(Math.abs(peakOf(shaped.channels[0] as Float32Array) - PEAK) < 1e-4);
  });

  it("keeps the two channels' balance", () => {
    const raw = recording({ seconds: 2, hits: [{ at: 100, peak: 0.5, decay: 50 }] });
    const shaped = shapeSound([raw, raw.map((value) => value / 2)], { seconds: 1, mono: false });
    const [left, right] = shaped.channels.map(peakOf);
    assert.ok(Math.abs((left ?? 0) / (right ?? 1) - 2) < 1e-3);
  });

  it("refuses silence and audio that isn't numbers", () => {
    const silent = new Float32Array(RATE);
    assert.throws(() => shapeSound([silent], { seconds: 1, mono: false }), coded(SoundProblem.Silent));
    const broken = recording({ seconds: 1, hits: [{ at: 10, peak: 0.5, decay: 50 }] });
    broken[500] = Number.NaN;
    assert.throws(() => shapeSound([broken], { seconds: 1, mono: false }), coded(SoundProblem.Broken));
  });
});

describe("a loop", () => {
  it("runs from its end into its start, at the length asked for", () => {
    // A steady tone between a quiet start and the silence the model leaves at the end.
    const raw = new Float32Array(9 * RATE);
    for (let i = ms(300); i < raw.length - ms(1800); i++) raw[i] = 0.4 * Math.sin(i * 0.01) + 0.1 * Math.sin(i * 0.037);
    const shaped = shapeLoop([raw, raw.slice()], { seconds: 4, mono: false });
    const left = shaped.channels[0] as Float32Array;
    assert.equal(left.length, 4 * RATE);
    const steps = Array.from(left, (value, i) => Math.abs(value - (left[(i + 1) % left.length] ?? 0)));
    const seam = steps.at(-1) ?? 1;
    const inside = steps.slice(0, -1).reduce((most, step) => Math.max(most, step), 0);
    assert.ok(seam <= inside * 1.05, `the step over the seam is ${seam}, inside the loop at most ${inside}`);
  });

  it("is refused when no stretch of the sound is steady enough", () => {
    const raw = recording({ seconds: 8, hits: [{ at: 100, peak: 0.8, decay: 40 }] });
    assert.throws(() => shapeLoop([raw], { seconds: 4, mono: false }), coded(SoundProblem.NoSteadyPart));
  });
});

describe("the length the model is asked for", () => {
  it("is a whole number of seconds, longer than the sound, and never very short", () => {
    for (const seconds of [0.3, 0.5, 1, 1.7, 2, 4.2, 30]) {
      const asked = generatedSeconds(seconds, false);
      assert.ok(Number.isInteger(asked) && asked > seconds && asked >= 3, `${seconds} s: ${asked} s`);
    }
    assert.ok(generatedSeconds(10, true) >= 13, "a loop needs room for its seam and the silence at the end");
  });
});

describe("the files", () => {
  it("takes the model's interleaved floats apart by channel", () => {
    const bytes = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer);
    const [left, right] = splitChannels(bytes, 2);
    assert.deepEqual(
      Array.from(left ?? [], (v) => v.toFixed(1)),
      ["0.1", "0.3"],
    );
    assert.deepEqual(
      Array.from(right ?? [], (v) => v.toFixed(1)),
      ["0.2", "0.4"],
    );
    assert.throws(() => splitChannels(bytes.subarray(0, 10), 2), coded(SoundProblem.Broken));
    assert.throws(() => splitChannels(Buffer.alloc(0), 2), coded(SoundProblem.Broken));
  });

  it("writes a 16-bit WAV whose header matches its samples", () => {
    const wav = wavBytes([new Float32Array([0, 1, -1]), new Float32Array([0.5, 2, -2])]);
    assert.equal(wav.subarray(0, 4).toString("latin1") + wav.subarray(8, 16).toString("latin1"), "RIFFWAVEfmt ");
    assert.equal(wav.readUInt32LE(4), wav.length - 8);
    assert.deepEqual([wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24)], [1, 2, RATE]);
    assert.deepEqual([wav.readUInt32LE(28), wav.readUInt16LE(32), wav.readUInt16LE(34)], [RATE * 4, 4, 16]);
    assert.equal(wav.readUInt32LE(40), 12);
    const samples = Array.from({ length: 6 }, (_, i) => wav.readInt16LE(44 + i * 2));
    assert.deepEqual(samples, [0, 16384, 32767, 32767, -32767, -32767], "over full scale is held, never wrapped");
  });
});
