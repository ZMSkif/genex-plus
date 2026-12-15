// What happens to the model's raw audio before a game gets it. The model places a sound somewhere in
// a few seconds of near-silence; a game needs the sound alone: starting at its attack, ending where
// it has died away, its peak at one level, and, for a loop, its end running into its start.
// Pure functions over one Float32Array per channel; nothing here reads a file or runs a program.

/** The model's own sample rate. */
export const SAMPLE_RATE = 44100;
const HOP = Math.round(SAMPLE_RATE / 1000);
const BYTES_PER_FLOAT = 4;
const WAV_HEADER_BYTES = 44;
const WAV_SAMPLE_BYTES = 2;
const WAV_PCM = 1;
const PCM_MAX = 32767;

const level = (decibels) => 10 ** (decibels / 20);

/** Where every sound's loudest sample ends up: 1 dB under full scale. */
export const PEAK = level(-1);
/** A sound whose loudest sample is under this is silence. */
const SILENCE = level(-50);
/** Relative to the loudest millisecond: surely part of the sound. */
const ATTACK = level(-26);
/** Relative to the loudest millisecond: where a sound's start is looked for, kept within these. */
const START_FLOOR = { min: level(-48), max: level(-30) };
/** A sound that gets from barely there to its attack in this time is a hit: it starts at the attack. */
const SHARP_RISE_MS = 40;
/** Relative to the loudest millisecond: where a tail has died away, kept within these. */
const TAIL_FLOOR = { min: level(-54), max: level(-40) };
/** How far over the background's own level a sound has to be. */
const OVER_BACKGROUND = level(6);
/** The share of milliseconds taken as background before a sound, and in a whole recording. */
const BACKGROUND_SHARE = { before: 0.2, whole: 0.1 };

/** Up to this many seconds a sound is one event; a longer one may be several, such as a reload. */
export const ONE_SHOT_SECONDS = 1;
/** This much quiet lies between two events. */
const EVENT_GAP_MS = 200;
const PRE_ROLL_MS = 1;
const FADE_MS = 10;
/** Of the events a longer sound may start at, the first whose stretch has this share of the best one's energy. */
const GOOD_START = 0.8;
/** A sound cut while it still rings fades over this share of its length, within these milliseconds. */
const CUT_FADE = { share: 0.15, minMs: 10, maxMs: 150 };

/** The model answers best with a few whole seconds: some fractional lengths come out as static. */
const GENERATED_MIN_SECONDS = 3;
const GENERATED_EXTRA_SECONDS = 1;
/** A loop also needs room for its seam and for the silence the model leaves at the end. */
const LOOP_EXTRA_SECONDS = 3;
const LOOP_SEAM = { share: 0.25, maxSeconds: 0.5 };
const LOOP_WINDOW_MS = 50;
/** A loop is cut where no window is this far under the typical one. */
const LOOP_STEADY = level(-12);

/** Why a raw recording can't become a sound. */
export const SoundProblem = {
  Silent: "silent",
  NoSteadyPart: "no-steady-part",
  Broken: "broken-audio",
};

const MESSAGE = {
  [SoundProblem.Silent]: "The model made silence.",
  [SoundProblem.NoSteadyPart]: "No stretch of this sound is steady enough to loop at that length.",
  [SoundProblem.Broken]: "The model's audio is damaged.",
};

const problem = (code) => Object.assign(new Error(MESSAGE[code]), { code });
const clamp = (value, { min, max }) => Math.min(max, Math.max(min, value));
const samplesIn = (milliseconds) => Math.round((milliseconds / 1000) * SAMPLE_RATE);

/** The whole seconds the model is asked for when a sound of `seconds` is wanted. */
export function generatedSeconds(seconds, loop) {
  if (loop) return Math.ceil(seconds + LOOP_SEAM.maxSeconds) + LOOP_EXTRA_SECONDS;
  return Math.max(GENERATED_MIN_SECONDS, Math.ceil(seconds) + GENERATED_EXTRA_SECONDS);
}

/** Interleaved little-endian 32-bit floats as one array per channel. */
export function splitChannels(bytes, count) {
  const frames = bytes.length / (BYTES_PER_FLOAT * count);
  if (!Number.isInteger(frames) || frames === 0) throw problem(SoundProblem.Broken);
  return Array.from({ length: count }, (_, channel) =>
    Float32Array.from({ length: frames }, (_value, i) => bytes.readFloatLE((i * count + channel) * BYTES_PER_FLOAT)),
  );
}

/** The loudest sample of all channels; audio holding anything but numbers is refused. */
function peakOf(channels) {
  let peak = 0;
  for (const channel of channels)
    for (const value of channel) {
      if (!Number.isFinite(value)) throw problem(SoundProblem.Broken);
      peak = Math.max(peak, Math.abs(value));
    }
  return peak;
}

/** The loudest sample of each `hop` samples, over all channels. */
function envelope(channels, hop) {
  const length = channels[0].length;
  return Float32Array.from({ length: Math.ceil(length / hop) }, (_, window) => {
    const end = Math.min(length, (window + 1) * hop);
    let peak = 0;
    for (const channel of channels)
      for (let i = window * hop; i < end; i++) peak = Math.max(peak, Math.abs(channel[i]));
    return peak;
  });
}

/** The level that `share` of `levels` stay under; 0 with none. */
function quantile(levels, share) {
  const sorted = Float32Array.from(levels).sort();
  return sorted[Math.floor(sorted.length * share)] ?? 0;
}

/** Both channels as one: their mean, or the louder one when the two cancel each other out. */
function toMono(channels) {
  if (channels.length < 2) return channels;
  const mixed = channels[0].map((value, i) => (value + channels[1][i]) / 2);
  const peaks = channels.map((channel) => peakOf([channel]));
  if (peakOf([mixed]) >= Math.max(...peaks) / 2) return [mixed];
  return [channels[peaks[0] >= peaks[1] ? 0 : 1]];
}

/** The last index before `from` where `levels` is under `floor`, plus one. */
function walkBack(levels, from, floor) {
  let start = from;
  while (start > 0 && levels[start - 1] >= floor) start--;
  return start;
}

/** The window after the last one, from `from` on, that is at least `floor`; `gap` quiet windows end the search. */
function walkOn(levels, from, floor, gap) {
  let end = from + 1;
  for (let i = end; i < levels.length && i - end < gap; i++) if (levels[i] >= floor) end = i + 1;
  return end;
}

/**
 * The first and last-plus-one millisecond of the sound in `levels`, at most about `most` of them
 * wanted. A one-shot is the single event around the loudest moment; a longer sound starts at the
 * event from which that length holds the most sound and goes on to the last event in it.
 */
function soundBounds(levels, most, oneShot) {
  const peak = levels.reduce((loudest, value) => Math.max(loudest, value), 0);
  const whole = quantile(levels, BACKGROUND_SHARE.whole) * OVER_BACKGROUND;
  const tail = clamp(whole, { min: peak * TAIL_FLOOR.min, max: peak * TAIL_FLOOR.max });
  const starts = eventStarts(levels, tail);
  const loudest = levels.indexOf(peak);
  const event = oneShot ? starts.findLast((start) => start <= loudest) : fullestStart(levels, starts, most);
  const { attack, start } = attackFrom(levels, event, peak);
  const gap = oneShot ? EVENT_GAP_MS : Number.POSITIVE_INFINITY;
  return { start, end: walkOn(levels.subarray(0, start + most), oneShot ? loudest : attack, tail, gap) };
}

/** Where each event begins: the first millisecond over `floor` after a quiet gap, or of all. */
function eventStarts(levels, floor) {
  const starts = [];
  let last = -EVENT_GAP_MS;
  for (let i = 0; i < levels.length; i++) {
    if (levels[i] < floor) continue;
    if (i - last >= EVENT_GAP_MS) starts.push(i);
    last = i;
  }
  return starts;
}

/** The first of `starts` from which `length` milliseconds hold nearly as much energy as from any. */
function fullestStart(levels, starts, length) {
  const energies = starts.map((start) =>
    levels.subarray(start, start + length).reduce((total, value) => total + value * value, 0),
  );
  const best = Math.max(...energies);
  return starts[energies.findIndex((energy) => energy >= best * GOOD_START)];
}

/** The attack of the event at `event`, and where the sound starts: there for a hit, earlier for a slow rise. */
function attackFrom(levels, event, peak) {
  let attack = event;
  while (attack < levels.length - 1 && levels[attack] < peak * ATTACK) attack++;
  const before = levels.subarray(Math.max(0, event - EVENT_GAP_MS), attack);
  const background = quantile(before, BACKGROUND_SHARE.before) * OVER_BACKGROUND;
  const floor = clamp(background, { min: peak * START_FLOOR.min, max: peak * START_FLOOR.max });
  const heard = walkBack(levels, attack, floor);
  // What the model puts in the few milliseconds before a hit would only delay it in the game.
  if (attack - heard > SHARP_RISE_MS) return { attack, start: heard };
  return { attack, start: walkBack(levels, attack, peak * START_FLOOR.max) };
}

/** Half a cosine from 0 to 1. */
const ease = (share) => (1 - Math.cos(Math.PI * share)) / 2;

function fadeOut(channel, length) {
  const fade = Math.min(length, channel.length);
  for (let i = 0; i < fade; i++) channel[channel.length - 1 - i] *= ease(i / fade);
}

function fadeIn(channel, length) {
  for (let i = 0; i < Math.min(length, channel.length); i++) channel[i] *= ease(i / length);
}

/** The channels with their loudest sample at {@link PEAK}. */
function normalised(channels) {
  const gain = PEAK / peakOf(channels);
  return channels.map((channel) => channel.map((value) => value * gain));
}

const shaped = (channels) => ({ channels: normalised(channels), seconds: channels[0].length / SAMPLE_RATE });

/** The raw channels checked and, when asked, made one; silence is refused. */
function prepared(raw, mono) {
  if (peakOf(raw) < SILENCE) throw problem(SoundProblem.Silent);
  return mono ? toMono(raw) : raw;
}

/** The sound in a raw recording: from its attack to the end of its tail, at most `seconds` long. */
export function shapeSound(raw, { seconds, mono }) {
  const channels = prepared(raw, mono);
  const wanted = Math.ceil((seconds * SAMPLE_RATE) / HOP);
  const bounds = soundBounds(envelope(channels, HOP), wanted, seconds <= ONE_SHOT_SECONDS);
  const onset = bounds.start * HOP;
  const start = Math.max(0, onset - samplesIn(PRE_ROLL_MS));
  const most = Math.round(seconds * SAMPLE_RATE);
  const end = Math.min(channels[0].length, bounds.end * HOP + samplesIn(FADE_MS));
  const cut = end - start > most;
  const length = cut ? most : end - start;
  const cutFade = clamp(length * CUT_FADE.share, { min: samplesIn(CUT_FADE.minMs), max: samplesIn(CUT_FADE.maxMs) });
  const parts = channels.map((channel) => channel.slice(start, start + length));
  for (const part of parts) {
    // Only what comes before the attack fades in, so the attack itself is whole.
    fadeIn(part, onset - start);
    fadeOut(part, cut ? Math.round(cutFade) : samplesIn(FADE_MS));
  }
  return shaped(parts);
}

/** The longest run of windows at least `floor`, as its first window and how many there are. */
function longestRun(levels, floor) {
  let best = { start: 0, length: 0 };
  let start = 0;
  for (let i = 0; i <= levels.length; i++) {
    if (i < levels.length && levels[i] >= floor) continue;
    if (i - start > best.length) best = { start, length: i - start };
    start = i + 1;
  }
  return best;
}

/**
 * A loop of exactly `seconds` from the recording's steadiest stretch: what follows its last sample
 * in the recording is blended over its start at equal power, so playing it again is heard as going on.
 */
export function shapeLoop(raw, { seconds, mono }) {
  const channels = prepared(raw, mono);
  const length = Math.round(seconds * SAMPLE_RATE);
  const seam = Math.round(Math.min(seconds * LOOP_SEAM.share, LOOP_SEAM.maxSeconds) * SAMPLE_RATE);
  const window = samplesIn(LOOP_WINDOW_MS);
  const levels = envelope(channels, window);
  const steady = longestRun(levels, quantile(levels, 0.5) * LOOP_STEADY);
  const spare = steady.length * window - (length + seam);
  if (spare < 0) throw problem(SoundProblem.NoSteadyPart);
  const start = steady.start * window + Math.floor(spare / 2);
  if (start + length + seam > channels[0].length) throw problem(SoundProblem.NoSteadyPart);
  const loops = channels.map((channel) => {
    const part = channel.slice(start, start + length);
    for (let i = 0; i < seam; i++) {
      const angle = (Math.PI / 2) * (i / seam);
      part[i] = part[i] * Math.sin(angle) + channel[start + length + i] * Math.cos(angle);
    }
    return part;
  });
  return shaped(loops);
}

/** The channels as a 16-bit PCM WAV file. */
export function wavBytes(channels) {
  const frames = channels[0].length;
  const block = channels.length * WAV_SAMPLE_BYTES;
  const wav = Buffer.alloc(WAV_HEADER_BYTES + frames * block);
  wav.write("RIFF", 0, "latin1");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8, "latin1");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(WAV_PCM, 20);
  wav.writeUInt16LE(channels.length, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * block, 28);
  wav.writeUInt16LE(block, 32);
  wav.writeUInt16LE(WAV_SAMPLE_BYTES * 8, 34);
  wav.write("data", 36, "latin1");
  wav.writeUInt32LE(frames * block, 40);
  channels.forEach((channel, c) => {
    for (let i = 0; i < frames; i++) {
      const held = Math.min(1, Math.max(-1, channel[i]));
      wav.writeInt16LE(Math.round(held * PCM_MAX), WAV_HEADER_BYTES + i * block + c * WAV_SAMPLE_BYTES);
    }
  });
  return wav;
}
