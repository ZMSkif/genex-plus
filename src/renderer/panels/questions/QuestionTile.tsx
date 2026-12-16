/** What a question shows on its page: a picture or video that opens full screen, and a sound that plays in place. */
import type { JSX } from "react";
import { type Question, type QuestionMedia, QuestionMediaKind, questionMediaUrl } from "../../../shared/questions.ts";
import { Icon } from "../../ui/icons.tsx";
import { QUESTION_WORDS } from "./question-words.ts";

/** A media's small picture, or a sound's player. */
export function QuestionTile({
  question,
  media,
  named = true,
  onOpen,
}: {
  question: Question;
  media: QuestionMedia;
  /** Whether its name shows under it; an option says its own. */
  named?: boolean;
  onOpen: (media: string) => void;
}): JSX.Element {
  const src = questionMediaUrl(question.id, media.id);
  const name = named ? <span className="truncate text-chat-sub text-ink-2">{media.label}</span> : null;
  if (media.kind === QuestionMediaKind.Audio)
    return (
      <div className="question-sound">
        {/* biome-ignore lint/a11y/useMediaCaption: an agent's sound has no captions to show */}
        <audio src={src} controls preload="metadata" aria-label={media.label} />
        {name}
      </div>
    );
  const video = media.kind === QuestionMediaKind.Video;
  return (
    <div className="question-tile">
      <button
        type="button"
        className="question-thumb"
        aria-label={QUESTION_WORDS.open(media.label)}
        data-question-open={media.id}
        onClick={() => onOpen(media.id)}
      >
        {video ? (
          <video src={src} preload="metadata" muted playsInline tabIndex={-1} />
        ) : (
          <img src={src} alt="" draggable={false} loading="lazy" />
        )}
        <span className="question-thumb-glyph">
          <Icon name={video ? "play" : "expand"} size={14} />
        </span>
      </button>
      {name}
    </div>
  );
}
