/**
 * A question's pictures and videos over the whole window, or the whole screen: one at a time with
 * ← →, or up to four side by side to compare. With Mark an area on, a drag over any of them marks
 * a part and asks what about it.
 */
import { type JSX, useEffect, useRef, useState } from "react";
import type { Question, QuestionMark, QuestionMedia } from "../../../shared/questions.ts";
import { Icon, type IconName } from "../../ui/icons.tsx";
import { Lightbox } from "../../ui/Lightbox.tsx";
import { MarkedMedia, type Marking, type PendingArea } from "./MarkedMedia.tsx";
import { QUESTION_WORDS } from "./question-words.ts";

/** The most shown side by side: more would each be too small to judge. */
const COMPARED_MAX = 4;

/** Where the viewer opens: a picture or video, and a video's moment; or all of them to compare. */
export interface ViewerPlace {
  media: string;
  at?: number;
  compare?: boolean;
}

/** The whole screen for the viewer and back, as the window reports it. */
function useFullScreen() {
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  useEffect(() => {
    const changed = () => setFull(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", changed);
    return () => {
      document.removeEventListener("fullscreenchange", changed);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
    };
  }, []);
  const toggle = () => {
    // The dialog itself goes full screen, so its buttons come along.
    const dialog = root.current?.closest('[role="dialog"]');
    const done = document.fullscreenElement ? document.exitFullscreen() : dialog?.requestFullscreen();
    void done?.catch(() => {});
  };
  return { root, full, toggle };
}

/** Whether a key pressed at `target` moves something of its own: a video's time, or a cursor. */
const keepsArrows = (target: EventTarget | null): boolean =>
  target instanceof HTMLVideoElement || target instanceof HTMLTextAreaElement;

/** ← and → step through the media, one at a time. */
function useSteps(active: boolean, step: (by: number) => void): void {
  const now = useRef(step);
  now.current = step;
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent): void => {
      if (keepsArrows(event.target)) return;
      if (event.key === "ArrowLeft") now.current(-1);
      else if (event.key === "ArrowRight") now.current(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}

/** Which media show: one, or the compared ones in the question's order. */
function useShown(media: readonly QuestionMedia[], place: ViewerPlace) {
  const [comparing, setComparing] = useState(place.compare === true);
  const [one, setOne] = useState(place.media);
  const [compared, setCompared] = useState<readonly string[]>(media.slice(0, COMPARED_MAX).map(({ id }) => id));
  const press = (id: string): void => {
    if (!comparing) {
      setOne(id);
      return;
    }
    setCompared((now) => {
      if (now.includes(id)) return now.length > 1 ? now.filter((other) => other !== id) : now;
      return [...now.slice(now.length === COMPARED_MAX ? 1 : 0), id];
    });
  };
  const step = (by: number): void => {
    const at = media.findIndex(({ id }) => id === one);
    setOne(media[(at + by + media.length) % media.length]?.id ?? one);
  };
  const ids = comparing ? compared : [one];
  return { comparing, setComparing, shown: media.filter(({ id }) => ids.includes(id)), press, step };
}

function StepButton({ label, icon, onPress }: { label: string; icon: IconName; onPress: () => void }): JSX.Element {
  return (
    <button type="button" className="lightbox-chip" aria-label={label} title={label} onClick={onPress}>
      <Icon name={icon} size={16} />
    </button>
  );
}

/** The bar under the media: its names (the one on show, or those compared), the steps and Compare. */
function ViewerBar({
  media,
  view,
  onCompare,
}: {
  media: readonly QuestionMedia[];
  view: ReturnType<typeof useShown>;
  onCompare: () => void;
}): JSX.Element {
  const { comparing, shown, press, step } = view;
  return (
    <div className="lightbox-bar">
      {!comparing && <StepButton label={QUESTION_WORDS.previous} icon="chevron-left" onPress={() => step(-1)} />}
      {media.map((one) => (
        <button
          key={one.id}
          type="button"
          className="lightbox-chip question-chip"
          aria-pressed={shown.includes(one)}
          title={one.label}
          data-question-chip={one.id}
          onClick={() => press(one.id)}
        >
          {one.label}
        </button>
      ))}
      {!comparing && <StepButton label={QUESTION_WORDS.next} icon="chevron-right" onPress={() => step(1)} />}
      <span className="lightbox-rule" />
      <button type="button" className="lightbox-chip" data-question-compare="" onClick={onCompare}>
        {comparing ? QUESTION_WORDS.single : QUESTION_WORDS.compare}
      </button>
    </div>
  );
}

/** Mark an area, where the answer is still being made, and Full screen. */
function ViewerActions({
  marking,
  full,
  onMarking,
  onFull,
}: {
  marking: Marking | null;
  full: boolean;
  onMarking: () => void;
  onFull: () => void;
}): JSX.Element {
  const label = full ? QUESTION_WORDS.leaveFullScreen : QUESTION_WORDS.fullScreen;
  return (
    <>
      {marking && (
        <button
          type="button"
          className="lightbox-button question-mark-tool"
          aria-pressed={marking.on}
          data-question-mark=""
          onClick={onMarking}
        >
          <Icon name="rename" size={16} />
          {QUESTION_WORDS.mark}
        </button>
      )}
      <button
        type="button"
        className="lightbox-button"
        data-icon-only
        data-question-full=""
        aria-label={label}
        title={label}
        onClick={onFull}
      >
        <Icon name={full ? "compact" : "expand"} size={16} />
      </button>
    </>
  );
}

export function QuestionViewer({
  question,
  media,
  marks,
  place,
  onMark,
  onClose,
}: {
  question: Question;
  /** The question's pictures and videos; its sounds play on the page. */
  media: readonly QuestionMedia[];
  marks: readonly QuestionMark[];
  place: ViewerPlace;
  /** Null once the question is closed: there is nothing to add. */
  onMark: ((mark: QuestionMark) => void) | null;
  onClose: () => void;
}): JSX.Element {
  const { root, full, toggle } = useFullScreen();
  const view = useShown(media, place);
  const [on, setOn] = useState(false);
  const [pending, setPending] = useState<PendingArea | null>(null);
  const several = media.length > 1;
  useSteps(several && !view.comparing && !pending, view.step);
  const marking: Marking | null = onMark && { on, pending, setPending, add: onMark };
  /** Escape ends the comment, then the tool, then the viewer. */
  const onEscape = (): boolean => {
    if (pending) setPending(null);
    else setOn(false);
    return pending !== null || on;
  };
  const toggleMarking = () => {
    setPending(null);
    setOn(!on);
  };
  const compare = () => {
    setPending(null);
    view.setComparing(!view.comparing);
  };
  return (
    <Lightbox
      title={question.title}
      testId="question-viewer"
      actions={<ViewerActions marking={marking} full={full} onMarking={toggleMarking} onFull={toggle} />}
      onEscape={onEscape}
      onDismiss={onClose}
    >
      <div ref={root} className="question-stage" data-count={view.shown.length}>
        {view.shown.map((one) => (
          <figure key={one.id}>
            <MarkedMedia
              question={question}
              media={one}
              marks={marks}
              marking={marking}
              start={one.id === place.media ? place.at : undefined}
            />
            {view.comparing && <figcaption>{one.label}</figcaption>}
          </figure>
        ))}
      </div>
      {several && <ViewerBar media={media} view={view} onCompare={compare} />}
    </Lightbox>
  );
}
