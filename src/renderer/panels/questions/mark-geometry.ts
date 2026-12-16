/** Areas on a picture as shares of it, from the pointer's places in the window. */
import { type QuestionArea, readArea } from "../../../shared/questions.ts";

/** A point of the window. */
export interface Point {
  x: number;
  y: number;
}

/** A picture's box in the window. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** How near in time a video's mark shows over it, in seconds. */
const MOMENT_NEAR_S = 0.4;

const share = (value: number, start: number, length: number): number =>
  length > 0 ? Math.min(1, Math.max(0, (value - start) / length)) : 0;

/** The area a drag drew, whichever way it went; null while it is too small to be meant. */
export function areaBetween(from: Point, to: Point, box: Box): QuestionArea | null {
  const [left, right] = [share(from.x, box.left, box.width), share(to.x, box.left, box.width)];
  const [top, bottom] = [share(from.y, box.top, box.height), share(to.y, box.top, box.height)];
  return readArea({
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    width: Math.abs(right - left),
    height: Math.abs(bottom - top),
  });
}

/** The area as the style that lays it over its picture. */
export const areaStyle = ({ x, y, width, height }: QuestionArea) => ({
  left: `${x * 100}%`,
  top: `${y * 100}%`,
  width: `${width * 100}%`,
  height: `${height * 100}%`,
});

/** Whether a mark shows now: always on a picture, near its moment on a video. */
export const showsAt = (at: number | undefined, now: number): boolean =>
  at === undefined || Math.abs(at - now) <= MOMENT_NEAR_S;
