import type * as maplibregl from 'maplibre-gl';

type Pt = { x: number; y: number };
type ScreenPoint = maplibregl.Point;

/**
 * How far one pixel of finger may move the ground, compared with a map seen from straight above. On a tilted
 * map the ground under a finger gets further away the higher the finger is, so without a limit the same swipe
 * moves the map ten times as far near the horizon as at the bottom of the screen.
 */
const MAX_STRETCH = 4;
/** Turning starts after the fingertips have travelled this far around each other (MapLibre waits for 25). */
const TWIST_START_PX = 14;
/** Holding a tower's label this long picks it up. A swipe that merely starts on a label moves the map. */
const HOLD_MS = 330;
const HOLD_SLOP_PX = 9;
/**
 * While the page is busy it hears of a finger's moves late, so a swipe can look like a hold. The hold is
 * checked in short steps, and counts only once a couple of them in a row have come on time.
 */
const STEP_MS = 55;
const STEP_LATE_MS = 110;
const STEPS_ON_TIME = 2;
/** On a device that is always this slow, a hold has to work all the same. */
const HOLD_AT_MOST_MS = 1500;
/** A tower being moved stands this far above the fingertip, which would hide it otherwise. */
const LIFT_PX = 54;
/** How long it takes to rise there. After that it follows the finger exactly. */
const LIFT_MS = 150;
/** A finger that moved less than this in its last moments was at rest, and rolled as it let go. */
const SETTLE_MS = 90;
const ROLL_PX = 14;

const rad = (deg: number) => (deg * Math.PI) / 180;
/** Distance from the eye to the screen, in pixels. */
const focalPx = (heightPx: number, fovDeg: number) => heightPx / 2 / Math.tan(rad(fovDeg) / 2);

/** The horizon's distance from the top of the screen, in pixels. Negative when it is out of sight. */
export function horizonRow(pitchDeg: number, fovDeg: number, heightPx: number): number {
  const tan = Math.tan(rad(pitchDeg));
  return tan < 1e-3 ? -Infinity : heightPx / 2 - focalPx(heightPx, fovDeg) / tan;
}

/** Fingers above this row move the map as if they were on it. Below it the ground sticks to the finger. */
export function steadyRow(pitchDeg: number, fovDeg: number, heightPx: number): number {
  const tan = Math.tan(rad(pitchDeg));
  if (tan < 1e-3) return -Infinity;
  const up = (1 - 1 / Math.sqrt(MAX_STRETCH * Math.cos(rad(pitchDeg)))) / tan;
  return Math.min(heightPx * 0.85, heightPx / 2 - up * focalPx(heightPx, fovDeg));
}

/**
 * Whether two fingers are tilting the map: both going up or both going down, by about the same amount,
 * however the hand is held. Undefined while it is too early to tell.
 */
export function readsAsTilt(a: Pt, b: Pt): boolean | undefined {
  const far = Math.max(Math.hypot(a.x, a.y), Math.hypot(b.x, b.y));
  const near = Math.min(Math.hypot(a.x, a.y), Math.hypot(b.x, b.y));
  if (far < 6) return undefined;
  // The second finger often starts a moment later
  if (near < 3 && far < 14) return undefined;
  const upright = (v: Pt) => Math.abs(v.y) > Math.abs(v.x) * 1.2;
  return upright(a) && upright(b) && a.y > 0 === b.y > 0 && near / far > 0.4;
}

/** The parts of MapLibre's touch handlers adjusted here. They are private to it, so each is checked before use. */
interface TouchHandlers {
  dragPan: { _touchPan?: { touchmove?: (...args: unknown[]) => { around?: ScreenPoint } | void } };
  touchPitch: {
    _start?: (points: [ScreenPoint, ScreenPoint]) => void;
    _lastPoints?: [ScreenPoint, ScreenPoint];
    gestureBeginsVertically?: (a: ScreenPoint, b: ScreenPoint) => boolean | undefined;
    _valid?: boolean;
  };
  touchZoomRotate: {
    _touchZoom?: { _move?: (...args: unknown[]) => { pinchAround?: ScreenPoint | null } | void };
    _touchRotate?: {
      _move?: (...args: unknown[]) => { pinchAround?: ScreenPoint | null } | void;
      _isBelowThreshold?: (v: ScreenPoint) => boolean;
      _minDiameter?: number;
      _startVector?: ScreenPoint;
    };
  };
}

/** Make MapLibre's finger gestures suit a steeply tilted 3D map. The mouse is not affected. */
export function tuneTouchGestures(map: maplibregl.Map): void {
  const { dragPan, touchPitch, touchZoomRotate } = map as unknown as TouchHandlers;

  const steady = <P extends ScreenPoint | null | undefined>(p: P): P => {
    if (!p) return p;
    const row = steadyRow(map.getPitch(), map.getVerticalFieldOfView(), map.getCanvas().clientHeight);
    if (p.y >= row) return p;
    const q = p.clone();
    q.y = row;
    return q as P;
  };

  const pan = dragPan._touchPan;
  if (pan?.touchmove) {
    const move = pan.touchmove.bind(pan);
    pan.touchmove = (...args) => {
      const result = move(...args);
      if (result) result.around = steady(result.around);
      return result;
    };
  }
  for (const pinch of [touchZoomRotate._touchZoom, touchZoomRotate._touchRotate]) {
    if (!pinch?._move) continue;
    const move = pinch._move.bind(pinch);
    pinch._move = (...args) => {
      const result = move(...args);
      if (result) result.pinchAround = steady(result.pinchAround);
      return result;
    };
  }

  const turn = touchZoomRotate._touchRotate;
  if (turn?._isBelowThreshold) {
    turn._isBelowThreshold = (v) => {
      const start = turn._startVector;
      if (!start) return true;
      turn._minDiameter = Math.min(turn._minDiameter ?? Infinity, v.mag());
      return Math.abs(v.angleWith(start)) < (2 * TWIST_START_PX) / Math.max(1, turn._minDiameter);
    };
  }

  // MapLibre only tilts when the two fingers lie side by side, which a thumb and a finger rarely do
  if (touchPitch._start && touchPitch.gestureBeginsVertically) {
    touchPitch._start = (points) => {
      touchPitch._lastPoints = points;
    };
    touchPitch.gestureBeginsVertically = (a, b) => touchPitch._valid ?? readsAsTilt(a, b);
  }

  map.touchZoomRotate.setZoomThreshold(0.05);
  setGlide(map);
}

/** A flick glides on for a moment, as in other phone maps. */
function setGlide(map: maplibregl.Map): void {
  if (window.matchMedia('(pointer: coarse)').matches) map.dragPan.enable({ deceleration: 1500, maxSpeed: 1900 });
  else map.dragPan.enable();
}

/**
 * For setting something down under a cross in the middle of the screen: nothing but a slide may change what
 * is under it. Returns a function that puts the usual gestures back.
 */
export function keepMiddleSteady(map: maplibregl.Map): () => void {
  map.touchZoomRotate.enable({ around: 'center' });
  map.scrollZoom.enable({ around: 'center' });
  map.touchPitch.disable();
  map.doubleClickZoom.disable();
  map.dragPan.enable({ maxSpeed: 0 });
  return () => {
    map.touchZoomRotate.enable();
    map.scrollZoom.enable();
    map.touchPitch.enable();
    map.doubleClickZoom.enable();
    setGlide(map);
  };
}

export interface TouchSample extends Pt {
  t: number;
}

/**
 * Where a finger meant to let go. A fingertip rolls a few pixels as it leaves the glass, so when it had
 * come to rest shortly before, that place counts and not the last one reported.
 */
export function restingPoint(samples: TouchSample[], endT: number): Pt {
  const last = samples[samples.length - 1];
  let before = samples[0];
  for (const s of samples) if (s.t <= endT - SETTLE_MS) before = s;
  const rolled = samples.every((s) => s.t < before.t || Math.hypot(s.x - before.x, s.y - before.y) < ROLL_PX);
  return rolled ? before : last;
}

export interface HoldToMoveHooks {
  onPickUp: () => void;
  onMove: () => void;
  /** Not moved when it was only held, or put back by a second finger. */
  onDrop: (moved: boolean) => void;
  /** Held and let go without going anywhere. */
  onSlowTap: () => void;
}

/**
 * Lets a finger move a marker after holding it for a moment. The marker has to be draggable already;
 * that keeps working for the mouse.
 */
export function attachHoldToMove(map: maplibregl.Map, marker: maplibregl.Marker, hooks: HoldToMoveHooks): void {
  const el = marker.getElement();
  let timer: number | null = null;
  let startStamp = 0;
  let held = false;
  let start: Pt = { x: 0, y: 0 };
  let grab: Pt = { x: 0, y: 0 };
  let samples: TouchSample[] = [];
  let liftedAt = 0;
  /** Whether the finger has gone anywhere since it picked the tower up */
  let wandered = false;
  let rising: number | null = null;
  let home = marker.getLngLat();

  const at = (t: Touch): Pt => {
    const box = map.getCanvas().getBoundingClientRect();
    return { x: t.clientX - box.left, y: t.clientY - box.top };
  };
  const stopWaiting = () => {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
  };
  const letGo = (backHome = false) => {
    stopWaiting();
    window.removeEventListener('touchstart', onAnotherFinger, true);
    if (!held) return;
    held = false;
    if (rising !== null) cancelAnimationFrame(rising);
    rising = null;
    delete el.dataset.held;
    if (backHome) marker.setLngLat(home);
    hooks.onDrop(!backHome);
  };
  /** Stand the tower above the finger. */
  const standAt = (finger: Pt) => {
    const lift = Math.min(1, (performance.now() - liftedAt) / LIFT_MS);
    const horizon = horizonRow(map.getPitch(), map.getVerticalFieldOfView(), map.getCanvas().clientHeight);
    marker.setLngLat(
      map.unproject([
        finger.x + grab.x * (1 - lift),
        Math.max(horizon + 14, finger.y + grab.y * (1 - lift) - LIFT_PX * lift),
      ])
    );
    hooks.onMove();
    return lift;
  };
  const rise = () => {
    rising = null;
    if (standAt(samples[samples.length - 1]) < 1) rising = requestAnimationFrame(rise);
  };
  const pickUp = () => {
    timer = null;
    held = true;
    wandered = false;
    home = marker.getLngLat();
    const foot = map.project(home);
    grab = { x: foot.x - start.x, y: foot.y - start.y };
    // The same finger has been moving the map until now
    map.stop();
    el.dataset.held = 'true';
    navigator.vibrate?.(12);
    hooks.onPickUp();
    liftedAt = performance.now();
    rising = requestAnimationFrame(rise);
  };
  // Two fingers mean the map is being pinched, wherever the second one lands
  const onAnotherFinger = (e: TouchEvent) => {
    if (e.touches.length > 1) letGo(true);
  };

  // MapLibre picks up a draggable marker at the first touch, so a finger must find it not draggable
  el.addEventListener(
    'pointerdown',
    (e) => {
      const forMouse = e.pointerType !== 'touch';
      if (marker.isDraggable() !== forMouse) marker.setDraggable(forMouse);
    },
    true
  );

  el.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length !== 1) return;
      start = at(e.touches[0]);
      samples = [{ ...start, t: e.timeStamp }];
      stopWaiting();
      window.addEventListener('touchstart', onAnotherFinger, { capture: true, passive: true });
      startStamp = e.timeStamp;
      const startedAt = performance.now();
      let lastStep = startedAt;
      let onTime = 0;
      const step = () => {
        const now = performance.now();
        onTime = now - lastStep > STEP_MS + STEP_LATE_MS ? 0 : onTime + 1;
        lastStep = now;
        const waited = now - startedAt;
        if ((waited >= HOLD_MS && onTime >= STEPS_ON_TIME) || waited > HOLD_AT_MOST_MS) pickUp();
        else timer = window.setTimeout(step, STEP_MS);
      };
      timer = window.setTimeout(step, STEP_MS);
    },
    { passive: true }
  );

  el.addEventListener(
    'touchmove',
    (e) => {
      const p = at(e.touches[0]);
      const travelled = Math.hypot(p.x - start.x, p.y - start.y);
      samples.push({ ...p, t: e.timeStamp });
      if (samples.length > 40) samples.shift();
      if (!held) {
        if (travelled > HOLD_SLOP_PX) stopWaiting();
        return;
      }
      if (e.timeStamp - startStamp < HOLD_MS && travelled > HOLD_SLOP_PX) {
        // Heard of only now, but the finger set off before the hold was over
        letGo(true);
        return;
      }
      e.preventDefault();
      if (travelled > HOLD_SLOP_PX) wandered = true;
      if (rising === null) standAt(p);
    },
    { passive: false }
  );

  el.addEventListener('touchend', (e) => {
    // Keeps the tap that would follow from opening the tower's settings
    if (held && e.cancelable) e.preventDefault();
    if (held) {
      if (!wandered) {
        letGo(true);
        hooks.onSlowTap();
        return;
      }
      liftedAt = -Infinity;
      standAt(restingPoint(samples, e.timeStamp));
    }
    letGo();
  });
  el.addEventListener('touchcancel', () => letGo(true));
  el.addEventListener('contextmenu', (e) => {
    if (held || timer !== null) e.preventDefault();
  });
}
