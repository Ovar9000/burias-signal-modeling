/**
 * The three shapes of the page. Keep these in step with the `phone` and `short` variants in index.css.
 *   phone  a phone held upright: buttons in a bar at the bottom, panels as sheets above it
 *   short  a phone on its side: the same bar, panels along the left edge
 *   otherwise the desktop layout
 */
const PHONE = '((width < 48rem) and (height >= 30rem)), (width < 35rem)';
const SHORT = '(width >= 35rem) and (height < 30rem)';

export const isPhone = () => window.matchMedia(PHONE).matches;
export const isShort = () => window.matchMedia(SHORT).matches;
/** Whether the main way to point at things here is a finger: decides between "tap" and "click". */
export const isTouch = () => window.matchMedia('(pointer: coarse)').matches;

export interface ClearView {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * The part of the map that buttons and an open panel leave in view, in pixels. Null in the desktop layout,
 * where panels only take a corner. The numbers follow the phone layouts in index.css.
 *
 * @param panelWidth how wide the open panel would like to be, or 0 when none is open
 */
export function clearView(width: number, height: number, panelWidth: number): ClearView | null {
  if (isPhone()) return { left: 0, top: 60, right: width, bottom: panelWidth > 0 ? height * 0.43 : height - 150 };
  if (isShort()) {
    const left = panelWidth > 0 ? Math.min(panelWidth, width / 2) + 8 : 0;
    return { left, top: 50, right: width - 60, bottom: height - 80 };
  }
  return null;
}

/**
 * How far from the middle of the screen to aim the camera, so that its target lands in the clear part.
 * At a steep tilt the horizon is close, and aiming beyond half the way to it would throw the camera far off.
 */
export function aimAt(view: ClearView, width: number, height: number, horizonPx: number): [number, number] {
  const up = (view.top + view.bottom) / 2 - height / 2;
  const highest = Math.min(0, (horizonPx - height / 2) / 2);
  return [Math.round((view.left + view.right) / 2 - width / 2), Math.round(Math.max(up, highest))];
}
