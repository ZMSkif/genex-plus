/**
 * The Questions page's fixture, asked through the tool the agents call: a look to choose among
 * three pictures, a list where several can be picked, a clip and a sound to judge, two questions
 * closed before, and one more that arrives once the window is up. The pictures and the clip are
 * the app's own; the sound is a short tone made here.
 */
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { QuestionAsker } from "../../shared/questions.ts";
import { callQuestionTool } from "../core/question-tools.ts";
import { QuestionTool } from "../core/question-tools-prompts.ts";
import type { StudioCore } from "../studio-core.ts";

/** Where the built app keeps its own pictures, beside the bundle this runs from. */
const APP_MEDIA = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "renderer", "media");
const LOOKS = "looks";
const MEDIA: Readonly<Record<string, string>> = {
  "campfire.jpg": "home-backdrop-campfire.jpg",
  "clouds.jpg": "home-backdrop-clouds.jpg",
  "city.jpg": "home-backdrop-city.jpg",
  "intro.mp4": "genex-promo.mp4",
};

const TONE_HZ = 660;
const TONE_RATE = 8000;
const TONE_SECONDS = 0.6;
const WAV_HEADER_BYTES = 44;

/** A short fading tone as an 8-bit mono WAV. */
function tone(): Buffer {
  const samples = Math.round(TONE_RATE * TONE_SECONDS);
  const wav = Buffer.alloc(WAV_HEADER_BYTES + samples);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(TONE_RATE, 24);
  wav.writeUInt32LE(TONE_RATE, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples, 40);
  for (let at = 0; at < samples; at += 1) {
    const level = Math.sin((2 * Math.PI * TONE_HZ * at) / TONE_RATE) * (1 - at / samples);
    wav[WAV_HEADER_BYTES + at] = Math.round(128 + 100 * level);
  }
  return wav;
}

/** Ask as the game's agents do; a refusal is the fixture's own mistake. */
async function ask(core: StudioCore, project: string, threadId: string, args: Record<string, unknown>, worker = "") {
  const answer = await callQuestionTool(core, QuestionTool.Ask, args, {
    project,
    threadId,
    asker: worker ? QuestionAsker.Worker : QuestionAsker.Chat,
    ...(worker ? { worker } : {}),
    folder: core.games.dirFor(project),
  });
  if (typeof answer !== "string") throw new Error(answer.text);
}

/** The questions that wait, and the two closed before them. */
export async function seedQuestions(
  core: StudioCore,
  project: { name: string; dir: string },
  threadId: string,
): Promise<void> {
  if ((await core.questions.all()).length) return;
  await mkdir(path.join(project.dir, LOOKS), { recursive: true });
  for (const [file, source] of Object.entries(MEDIA))
    await copyFile(path.join(APP_MEDIA, source), path.join(project.dir, LOOKS, file));
  await writeFile(path.join(project.dir, LOOKS, "hit.wav"), tone());
  const asks = (args: Record<string, unknown>, worker?: string) => ask(core, project.name, threadId, args, worker);

  await asks({ title: "Keep the old save format?", task: "#12 SAVE-1 Saves", options: "Keep it\nStart fresh" });
  await asks({ title: "How long should a round last?", task: "#15 ROUND-2 Round timer" });
  const [timer, saves] = await core.questions.open(project.name).then((open) => [open[1], open[0]]);
  await core.questions.answer(saves?.id, { options: ["1"], text: "", marks: [], decide: false });
  await core.questions.answer(timer?.id, { options: [], text: "", marks: [], decide: true });

  await asks({
    title: "Which mood fits the main menu?",
    question: "The menu is the first thing a player sees. All three are ready to use, and the buttons sit on the left.",
    task: "#42 MENU-7 Main menu",
    options: [
      `Campfire | Warm and quiet, the hero rests | ${LOOKS}/campfire.jpg`,
      `Above the clouds | Bright, promises a long road | ${LOOKS}/clouds.jpg`,
      `Night city | Neon, faster music | ${LOOKS}/city.jpg`,
    ].join("\n"),
  });
  await asks({
    title: "What goes into the first update?",
    task: "#57 UPD-1 First update",
    options: "A second level | About two days\nController support\nNew enemy | Needs a model and three animations",
    multiple: "yes",
  });
  await asks(
    {
      title: "Does this intro work?",
      question: "Mark what should change. The hit sound plays when the logo lands.",
      task: "#61 INTRO-3 Intro",
      media: `${LOOKS}/intro.mp4 | Intro clip\n${LOOKS}/campfire.jpg | Last frame\n${LOOKS}/hit.wav | Hit sound`,
    },
    "Intro animation",
  );
}

/** One more question, asked while the window is up. */
export async function questionArrives(core: StudioCore, project: string, threadId: string): Promise<void> {
  await ask(core, project, threadId, {
    title: "Should enemies drop coins?",
    task: "#64 LOOT-1 Loot",
    options: "Yes, every time\nOnly bosses\nNo coins at all",
  });
}
