/**
 * One picture or video of a question at full size, with the areas the person marked on it. While
 * the marking tool is on, a drag draws an area and asks what it is about; a video stops where the
 * drag starts and the mark keeps that moment.
 */
import {
  type CSSProperties,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type Question,
  type QuestionArea,
  type QuestionMark,
  type QuestionMedia,
  QuestionMediaKind,
  questionMediaUrl,
} from "../../../shared/questions.ts";
import { Button } from "../../ui/Button.tsx";
import { Textarea } from "../../ui/textarea.tsx";
import { areaBetween, areaStyle, type Point, showsAt } from "./mark-geometry.ts";
import { QUESTION_WORDS } from "./question-words.ts";

/** An area drawn and waiting for its comment. */
export interface PendingArea {
  media: string;
  area: QuestionArea;
  at?: number;
}

/** The marking tool as the viewer holds it: one area waits for its comment at a time. */
export interface Marking {
  /** A drag on the media draws an area. */
  on: boolean;
  pending: PendingArea | null;
  setPending(pending: PendingArea | null): void;
  add(mark: QuestionMark): void;
}

/** Past these shares of the picture the comment opens above the area, or to its left. */
const LOW_SHARE = 0.65;
const RIGHT_SHARE = 0.5;

/** The comment of the area just drawn, beside it. */
function MarkComment({ pending, marking }: { pending: PendingArea; marking: Marking }): JSX.Element {
  const [text, setText] = useState("");
  const { area } = pending;
  const add = () => {
    const said = text.trim();
    if (!said) return;
    marking.add({ ...pending, text: said });
    marking.setPending(null);
  };
  return (
    <form
      className="question-mark-comment"
      data-low={area.y + area.height > LOW_SHARE || undefined}
      data-right={area.x > RIGHT_SHARE || undefined}
      onSubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <Textarea
        autoFocus
        aria-label={QUESTION_WORDS.comment}
        placeholder={QUESTION_WORDS.comment}
        data-question-mark-text=""
        className="text-ink"
        value={text}
        onChange={(event) => setText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          add();
        }}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={() => marking.setPending(null)}>
          {QUESTION_WORDS.cancel}
        </Button>
        <Button type="submit" variant="default" disabled={!text.trim()} data-question-mark-add>
          {QUESTION_WORDS.add}
        </Button>
      </div>
    </form>
  );
}

/** The moment a video shows, followed as it plays; 0 for a picture. */
function useMoment(video: RefObject<HTMLVideoElement | null>): number {
  const [moment, setMoment] = useState(0);
  useEffect(() => {
    const shown = video.current;
    if (!shown) return;
    const read = () => setMoment(shown.currentTime);
    shown.addEventListener("timeupdate", read);
    shown.addEventListener("seeked", read);
    return () => {
      shown.removeEventListener("timeupdate", read);
      shown.removeEventListener("seeked", read);
    };
  }, [video]);
  return moment;
}

const pointOf = (event: ReactPointerEvent): Point => ({ x: event.clientX, y: event.clientY });
const boxOf = (event: ReactPointerEvent) => event.currentTarget.getBoundingClientRect();

/** Draws an area while the pointer drags over the media; its end asks for the comment. */
function useDrawing(media: QuestionMedia, marking: Marking | null, video: RefObject<HTMLVideoElement | null>) {
  const [from, setFrom] = useState<Point | null>(null);
  const [drawn, setDrawn] = useState<QuestionArea | null>(null);
  const stop = () => {
    setFrom(null);
    setDrawn(null);
  };
  const handlers = {
    onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || marking?.pending) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      video.current?.pause();
      setFrom(pointOf(event));
    },
    onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => {
      if (from) setDrawn(areaBetween(from, pointOf(event), boxOf(event)));
    },
    onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => {
      const area = from && areaBetween(from, pointOf(event), boxOf(event));
      stop();
      const at = video.current?.currentTime;
      if (area) marking?.setPending({ media: media.id, area, ...(at === undefined ? {} : { at }) });
    },
    onPointerCancel: stop,
  };
  return { drawn, handlers };
}

/** A picture's or video's own size, once it is known. */
interface MediaSize {
  width: number;
  height: number;
}

/** The picture or the video itself. A video hides its controls while the tool is on: they would take the drag. */
function Shown({
  src,
  media,
  video,
  controls,
  onSize,
}: {
  src: string;
  media: QuestionMedia;
  video: RefObject<HTMLVideoElement | null>;
  controls: boolean;
  onSize: (size: MediaSize) => void;
}): JSX.Element {
  if (media.kind !== QuestionMediaKind.Video)
    return (
      <img
        src={src}
        alt={media.label}
        draggable={false}
        className="question-full"
        onLoad={({ currentTarget: { naturalWidth: width, naturalHeight: height } }) => onSize({ width, height })}
      />
    );
  return (
    // biome-ignore lint/a11y/useMediaCaption: an agent's clip has no captions to show
    <video
      ref={video}
      src={src}
      controls={controls}
      controlsList="nodownload nofullscreen noremoteplayback"
      disablePictureInPicture
      loop
      playsInline
      className="question-full"
      onLoadedMetadata={({ currentTarget: { videoWidth: width, videoHeight: height } }) => onSize({ width, height })}
    />
  );
}

/** The frame takes the media's own shape, so it fills the stage and a mark's shares are shares of the picture. */
const frameStyle = (size: MediaSize | null): CSSProperties & { "--ratio"?: number } =>
  size?.width && size.height ? { "--ratio": size.width / size.height } : {};

/** One picture or video with its marks; `marking` is null where nothing can be marked any more. */
export function MarkedMedia({
  question,
  media,
  marks,
  marking,
  start,
}: {
  question: Question;
  media: QuestionMedia;
  /** Every mark of the answer: a mark's number is its place among them. */
  marks: readonly QuestionMark[];
  marking: Marking | null;
  /** The moment a video opens at. */
  start?: number;
}): JSX.Element {
  const video = useRef<HTMLVideoElement>(null);
  const moment = useMoment(video);
  const [size, setSize] = useState<MediaSize | null>(null);
  const { drawn, handlers } = useDrawing(media, marking, video);
  const on = marking?.on === true;
  const pending = marking?.pending?.media === media.id ? marking.pending : null;
  const outline = drawn ?? pending?.area;
  useEffect(() => {
    if (video.current && start !== undefined) video.current.currentTime = start;
  }, [start]);
  return (
    <div className="question-frame" data-question-media={media.id} style={frameStyle(size)}>
      <Shown
        src={questionMediaUrl(question.id, media.id)}
        media={media}
        video={video}
        controls={!on}
        onSize={setSize}
      />
      {marks.map((mark, index) =>
        mark.media === media.id && showsAt(mark.at, moment) ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: a mark is its number
          <span key={index} className="question-area" style={areaStyle(mark.area)} title={mark.text}>
            <span className="question-area-number">{index + 1}</span>
          </span>
        ) : null,
      )}
      {outline ? <span className="question-area" data-drawn="" style={areaStyle(outline)} /> : null}
      {on ? <div className="question-draw" data-question-draw={media.id} {...handlers} /> : null}
      {marking && pending ? (
        <div className="question-area-anchor" style={areaStyle(pending.area)}>
          <MarkComment pending={pending} marking={marking} />
        </div>
      ) : null}
    </div>
  );
}
