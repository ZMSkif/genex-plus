/** The Questions page: the agents' questions, the person's answer, and the media a question shows. */
import path from "node:path";
import { QUESTION_MEDIA_TYPES } from "../../shared/questions.ts";
import { fileResponse } from "../file-range.ts";
import { HttpStatus, textResponse } from "../page-serve.ts";
import type { StudioCore } from "../studio-core.ts";
import type { IpcHandle } from "./registrar.ts";

/** A media file opened as a document runs nothing and loads nothing. */
const MEDIA_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/** Register the questions' list and the person's answer. */
export function registerQuestionsIpc(handle: IpcHandle, { core }: { core: Pick<StudioCore, "questions" | "games"> }) {
  handle("studio:questions", async () => {
    // A game taken off the list keeps its questions for when it is added again; they are not shown meanwhile.
    const games = new Set((await core.games.list()).map(({ name }) => name));
    return (await core.questions.all()).filter(({ project }) => games.has(project));
  });
  handle("studio:question.answer", async (payload) => core.questions.answer(payload?.id, payload?.answer));
}

/**
 * A question's picture, video or sound for the window: only Genex's own copy kept under a question,
 * as the type its extension says, and the part of it a seeking video asks for.
 */
export async function serveQuestionMedia(core: Pick<StudioCore, "questions">, request: Request): Promise<Response> {
  try {
    const url = new URL(request.url);
    const media = decodeURIComponent(url.pathname.slice(1));
    const file = await core.questions.mediaFile(url.hostname, media);
    const type = QUESTION_MEDIA_TYPES[path.extname(media)]?.type;
    if (!file || !type) return textResponse(HttpStatus.NotFound);
    return await fileResponse(file, request.headers.get("range"), {
      "Content-Type": type,
      "Content-Security-Policy": MEDIA_CSP,
      "X-Content-Type-Options": "nosniff",
    });
  } catch {
    return textResponse(HttpStatus.NotFound);
  }
}
