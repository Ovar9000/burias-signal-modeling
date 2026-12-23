import type * as maplibregl from 'maplibre-gl';
import { useSimStore } from '../store/useSimStore';
import { tuneTouchGestures } from './touchControls';

export interface CameraControlHandle {
  /** Remembered 3D pitch used when toggling 2D -> 3D */
  getPreferred3dPitch: () => number;
  stopCoast: () => void;
  toggle2d3d: () => void;
  resetNorth: () => void;
  zoomBy: (delta: number) => void;
  startContinuousZoom: (dir: 1 | -1) => () => void;
  dispose: () => void;
}

const MIN_ZOOM = 7.4;
const MAX_ZOOM = 17.6;
const MAX_PITCH = 85;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function isTypingTarget(el: EventTarget | null): boolean {
  const t = el as HTMLElement | null;
  if (!t) return false;
  return (
    t.tagName === 'INPUT' ||
    t.tagName === 'TEXTAREA' ||
    t.tagName === 'SELECT' ||
    t.isContentEditable
  );
}

/**
 * Ergonomic 3D camera controller for MapLibre GL:
 *  - Left-drag: native terrain-anchored pan at normal angles, and horizon-safe ground-plane pan
 *    at steep eye-level pitches (pitch >= 70°) so dragging near the sky never flings the camera.
 *  - Right-drag, Middle-drag, Shift+Left-drag, or Alt+Left-drag: smooth 360° orbit + pitch tilt
 *    with zero sticky bearing snap and gentle inertial coast on release.
 *  - Shift+Wheel or Alt+Wheel: smooth pitch tilt up/down.
 *  - Continuous 60 FPS keyboard drone glide (WASD / Arrow keys, Shift boost, Q/Z orbit, R/F tilt,
 *    +/- zoom, T 2D/3D toggle, N align North keeping 3D tilt). Runs rAF ONLY while a key or coast
 *    is active (zero idle overhead).
 *  - Fingers: MapLibre's own gestures, adjusted in touchControls.ts.
 */
export function attachEnhancedMapControls(
  map: maplibregl.Map,
  onCameraSync?: (bearingDeg: number, pitchDeg: number) => void
): CameraControlHandle {
  const canvas = map.getCanvas();
  const container = map.getCanvasContainer();

  // Tune MapLibre's built-in wheel & drag handlers for predictable, responsive 3D navigation
  map.scrollZoom.setWheelZoomRate(1 / 300);
  map.scrollZoom.setZoomRate(1 / 110);
  map.dragRotate.enable();
  map.touchPitch.enable();
  tuneTouchGestures(map);

  let last3dPitch = clamp(map.getPitch() >= 18 ? map.getPitch() : 62, 35, 84);

  const notifySync = () => {
    const p = map.getPitch();
    if (p >= 18) last3dPitch = p;
    onCameraSync?.(map.getBearing(), p);
  };
  map.on('rotate', notifySync);
  map.on('pitch', notifySync);
  notifySync();

  const markFreeCamera = () => {
    const st = useSimStore.getState();
    if (st.activeCameraPresetId !== 'free') {
      useSimStore.setState({ activeCameraPresetId: 'free' });
    }
  };

  // --- Shared inertial coast / continuous zoom / keyboard flight loop (zero cost when idle!) ---
  let rafId: number | null = null;
  let lastTs = 0;

  // Inertial coast velocities (orbit deg/s, pitch deg/s, ground pan m/s east/north)
  let coastYaw = 0;
  let coastPitch = 0;
  let coastEastM = 0;
  let coastNorthM = 0;

  // Held navigation keys
  const heldKeys = new Set<string>();
  let keyVelForward = 0;
  let keyVelRight = 0;
  let keyVelYaw = 0;
  let keyVelPitch = 0;
  let keyVelZoom = 0;

  // Hold-to-zoom button state (-1, 0, +1)
  let holdZoomDir = 0;

  const stopCoast = () => {
    coastYaw = 0;
    coastPitch = 0;
    coastEastM = 0;
    coastNorthM = 0;
    keyVelForward = 0;
    keyVelRight = 0;
    keyVelYaw = 0;
    keyVelPitch = 0;
    keyVelZoom = 0;
    if (rafId !== null && heldKeys.size === 0 && holdZoomDir === 0) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  };

  const ensureLoop = () => {
    if (rafId !== null) return;
    lastTs = performance.now();
    rafId = window.requestAnimationFrame(stepLoop);
  };

  const metersToLngLatDelta = (eastM: number, northM: number, latDeg: number): [number, number] => {
    const cosLat = Math.max(0.2, Math.cos((latDeg * Math.PI) / 180));
    return [eastM / (111_320 * cosLat), northM / 110_540];
  };

  const stepLoop = (now: number) => {
    const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
    lastTs = now;

    // 1. Keyboard flight & continuous zoom target velocities
    const st = useSimStore.getState();
    const modalOpen = st.helpOpen || st.methodologyOpen || st.exportOpen;
    let tFwd = 0;
    let tRight = 0;
    let tYaw = 0;
    let tPitch = 0;
    let tZoom = holdZoomDir * 1.9;

    if (!modalOpen && heldKeys.size > 0) {
      const shift = heldKeys.has('shift');
      const speedMult = shift ? 2.2 : 1.0;

      if (heldKeys.has('w') || (!shift && heldKeys.has('arrowup'))) tFwd += 1;
      if (heldKeys.has('s') || (!shift && heldKeys.has('arrowdown'))) tFwd -= 1;
      if (heldKeys.has('d') || (!shift && heldKeys.has('arrowright'))) tRight += 1;
      if (heldKeys.has('a') || (!shift && heldKeys.has('arrowleft'))) tRight -= 1;

      if (heldKeys.has('q') || (shift && heldKeys.has('arrowleft'))) tYaw -= 1;
      if (heldKeys.has('z') || (shift && heldKeys.has('arrowright'))) tYaw += 1;
      if (heldKeys.has('r') || (shift && heldKeys.has('arrowup'))) tPitch += 1;
      if (heldKeys.has('f') || (shift && heldKeys.has('arrowdown'))) tPitch -= 1;

      if (heldKeys.has('=') || heldKeys.has('+')) tZoom += 1.8 * speedMult;
      if (heldKeys.has('-') || heldKeys.has('_')) tZoom -= 1.8 * speedMult;

      // Altitude-adaptive ground speed: crisp gentle glide at eye-level (z16), swift at island/region
      const z = map.getZoom();
      const baseSpeedMps = 420 * Math.pow(2, 13.0 - z) * speedMult;
      tFwd *= baseSpeedMps;
      tRight *= baseSpeedMps;
      tYaw *= 62 * (shift ? 1.5 : 1);
      tPitch *= 44 * (shift ? 1.5 : 1);
    }

    const smooth = 1 - Math.exp(-dt * 14);
    keyVelForward += (tFwd - keyVelForward) * smooth;
    keyVelRight += (tRight - keyVelRight) * smooth;
    keyVelYaw += (tYaw - keyVelYaw) * smooth;
    keyVelPitch += (tPitch - keyVelPitch) * smooth;
    keyVelZoom += (tZoom - keyVelZoom) * smooth;

    // 2. Crisp exponential decay for release coast (settles cleanly in ~250ms, never stalls easeTo)
    const decay = Math.exp(-dt * 11.5);
    coastYaw *= decay;
    coastPitch *= decay;
    coastEastM *= decay;
    coastNorthM *= decay;
    if (Math.abs(coastYaw) < 1.5) coastYaw = 0;
    if (Math.abs(coastPitch) < 1.0) coastPitch = 0;
    if (Math.hypot(coastEastM, coastNorthM) < 12) {
      coastEastM = 0;
      coastNorthM = 0;
    }

    const totalYaw = (keyVelYaw + coastYaw) * dt;
    const totalPitch = (keyVelPitch + coastPitch) * dt;
    const totalZoom = keyVelZoom * dt;

    // Convert camera-relative forward/right velocity into geographic East/North meters
    const bearingRad = (map.getBearing() * Math.PI) / 180;
    const sinB = Math.sin(bearingRad);
    const cosB = Math.cos(bearingRad);
    const moveEastM = (keyVelForward * sinB + keyVelRight * cosB + coastEastM) * dt;
    const moveNorthM = (keyVelForward * cosB - keyVelRight * sinB + coastNorthM) * dt;

    const hasMotion =
      Math.abs(totalYaw) > 1e-4 ||
      Math.abs(totalPitch) > 1e-4 ||
      Math.abs(totalZoom) > 1e-4 ||
      Math.hypot(moveEastM, moveNorthM) > 0.05;

    if (hasMotion) {
      const c = map.getCenter();
      const [dLng, dLat] = metersToLngLatDelta(moveEastM, moveNorthM, c.lat);
      const nextLng = clamp(c.lng + dLng, 121.4, 124.8);
      const nextLat = clamp(c.lat + dLat, 11.6, 14.7);
      const nextZoom = clamp(map.getZoom() + totalZoom, MIN_ZOOM, MAX_ZOOM);
      const nextBearing = map.getBearing() + totalYaw;
      const nextPitch = clamp(map.getPitch() + totalPitch, 0, MAX_PITCH);

      map.jumpTo({
        center: [nextLng, nextLat],
        zoom: nextZoom,
        bearing: nextBearing,
        pitch: nextPitch,
      });
      markFreeCamera();
    }

    const stillActive =
      heldKeys.size > 0 ||
      holdZoomDir !== 0 ||
      Math.abs(keyVelForward) > 1 ||
      Math.abs(keyVelRight) > 1 ||
      Math.abs(keyVelYaw) > 0.25 ||
      Math.abs(keyVelPitch) > 0.2 ||
      Math.abs(keyVelZoom) > 0.01 ||
      coastYaw !== 0 ||
      coastPitch !== 0 ||
      coastEastM !== 0 ||
      coastNorthM !== 0;

    if (stillActive) {
      rafId = window.requestAnimationFrame(stepLoop);
    } else {
      keyVelForward = keyVelRight = keyVelYaw = keyVelPitch = keyVelZoom = 0;
      rafId = null;
    }
  };

  // --- Pointer gestures: custom Orbit/Tilt (Middle / Shift+Left / Alt+Left) + Eye-Level Safe Pan ---
  type DragMode = 'none' | 'orbit' | 'eye-pan';
  let dragMode: DragMode = 'none';
  let activePointerId = -1;
  let lastX = 0;
  let lastY = 0;
  let lastMoveTs = 0;
  let velYawInst = 0;
  let velPitchInst = 0;
  let velEastInst = 0;
  let velNorthInst = 0;

  const setCanvasCursor = (cur: string) => {
    if (useSimStore.getState().placementMode) {
      canvas.style.cursor = 'crosshair';
    } else {
      canvas.style.cursor = cur;
    }
  };
  setCanvasCursor('grab');

  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return;
    // Never hijack clicks/drags on tower pins or HTML markers
    if (e.target !== canvas) return;

    const st = useSimStore.getState();
    const wantOrbit =
      e.button === 1 || // Middle-click drag -> universal 3D orbit/tilt
      (e.button === 0 && (e.shiftKey || e.altKey)); // Shift+Drag or Alt+Drag -> orbit/tilt

    // At eye-level pitches (>= 70°), intercept normal left-drag with smooth horizon-safe ground panning
    const wantEyePan =
      !wantOrbit &&
      !st.placementMode &&
      e.button === 0 &&
      !e.ctrlKey &&
      !e.metaKey &&
      map.getPitch() >= 70;

    if (!wantOrbit && !wantEyePan) {
      if (e.button === 0 && !st.placementMode) setCanvasCursor('grabbing');
      if (e.button === 2) setCanvasCursor('move');
      return;
    }

    e.preventDefault();
    e.stopImmediatePropagation();
    map.stop();

    dragMode = wantOrbit ? 'orbit' : 'eye-pan';
    activePointerId = e.pointerId;
    lastX = e.clientX;
    lastY = e.clientY;
    lastMoveTs = performance.now();
    coastYaw = coastPitch = coastEastM = coastNorthM = 0;
    velYawInst = velPitchInst = velEastInst = velNorthInst = 0;
    setCanvasCursor(wantOrbit ? 'move' : 'grabbing');
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore if synthetic pointer event
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (dragMode === 'none' || e.pointerId !== activePointerId) return;
    const now = performance.now();
    const dt = Math.max(0.004, (now - lastMoveTs) / 1000);
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    lastMoveTs = now;
    if (dx === 0 && dy === 0) return;

    if (dragMode === 'orbit') {
      const dYaw = dx * 0.36;
      const dPitch = -dy * 0.28;
      velYawInst = velYawInst * 0.45 + (dYaw / dt) * 0.55;
      velPitchInst = velPitchInst * 0.45 + (dPitch / dt) * 0.55;
      map.jumpTo({
        bearing: map.getBearing() + dYaw,
        pitch: clamp(map.getPitch() + dPitch, 0, MAX_PITCH),
      });
      markFreeCamera();
    } else if (dragMode === 'eye-pan') {
      // Predictable screen-space ground-plane drag that NEVER explodes near the horizon!
      const c = map.getCenter();
      const cosLat = Math.max(0.2, Math.cos((c.lat * Math.PI) / 180));
      const mPerPx = (156_543.03 * cosLat) / Math.pow(2, map.getZoom());
      const scale = mPerPx * 1.15;
      const rightM = -dx * scale;
      const forwardM = dy * scale * 1.35; // forward/back feels balanced at steep low-angle views

      const bRad = (map.getBearing() * Math.PI) / 180;
      const eastM = forwardM * Math.sin(bRad) + rightM * Math.cos(bRad);
      const northM = forwardM * Math.cos(bRad) - rightM * Math.sin(bRad);

      velEastInst = velEastInst * 0.45 + (eastM / dt) * 0.55;
      velNorthInst = velNorthInst * 0.45 + (northM / dt) * 0.55;

      const [dLng, dLat] = metersToLngLatDelta(eastM, northM, c.lat);
      map.jumpTo({
        center: [clamp(c.lng + dLng, 121.4, 124.8), clamp(c.lat + dLat, 11.6, 14.7)],
      });
      markFreeCamera();
    }
  };

  const endPointerDrag = (e: PointerEvent) => {
    if (dragMode === 'none') {
      setCanvasCursor('grab');
      return;
    }
    if (e.pointerId !== activePointerId) return;
    const recent = performance.now() - lastMoveTs < 65;
    if (recent) {
      if (dragMode === 'orbit') {
        coastYaw = clamp(velYawInst * 0.55, -180, 180);
        coastPitch = clamp(velPitchInst * 0.5, -110, 110);
        if (Math.abs(coastYaw) > 2 || Math.abs(coastPitch) > 2) ensureLoop();
      } else if (dragMode === 'eye-pan') {
        coastEastM = clamp(velEastInst * 0.45, -12_000, 12_000);
        coastNorthM = clamp(velNorthInst * 0.45, -12_000, 12_000);
        if (Math.hypot(coastEastM, coastNorthM) > 15) ensureLoop();
      }
    }
    try {
      canvas.releasePointerCapture(activePointerId);
    } catch {
      // ignore
    }
    dragMode = 'none';
    activePointerId = -1;
    setCanvasCursor('grab');
  };

  // Suppress browser autoscroll circle on middle-click over map
  const onAuxClick = (e: MouseEvent) => {
    if (e.button === 1) e.preventDefault();
  };

  // Shift+Wheel or Alt+Wheel smoothly tilts pitch up/down
  const onWheel = (e: WheelEvent) => {
    if (!e.shiftKey && !e.altKey) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const dir = Math.sign(e.deltaY);
    if (!dir) return;
    const nextPitch = clamp(map.getPitch() - dir * 5.5, 0, MAX_PITCH);
    map.easeTo({ pitch: nextPitch, duration: 140, essential: true });
    markFreeCamera();
  };

  // --- Camera Actions (shared by keyboard shortcuts and CameraControlDock) ---
  const toggle2d3d = () => {
    stopCoast();
    const cur = map.getPitch();
    if (cur >= 14) {
      last3dPitch = clamp(cur, 35, 84);
      map.easeTo({ pitch: 0, duration: 460, essential: true });
    } else {
      map.easeTo({ pitch: last3dPitch || 62, duration: 520, essential: true });
    }
    markFreeCamera();
  };

  const resetNorth = () => {
    stopCoast();
    // Preserve current 3D tilt (never violently flatten to 2D like MapLibre's stock compass!)
    map.easeTo({ bearing: 0, duration: 440, essential: true });
    markFreeCamera();
  };

  const zoomBy = (delta: number) => {
    stopCoast();
    const next = clamp(map.getZoom() + delta, MIN_ZOOM, MAX_ZOOM);
    map.easeTo({ zoom: next, duration: 220, essential: true });
    markFreeCamera();
  };

  const startContinuousZoom = (dir: 1 | -1) => {
    holdZoomDir = dir;
    ensureLoop();
    return () => {
      if (holdZoomDir === dir) holdZoomDir = 0;
    };
  };

  // --- Keyboard flight & instant view shortcuts ---
  const NAV_KEYS = new Set([
    'w', 'a', 's', 'd', 'q', 'z', 'r', 'f',
    'arrowup', 'arrowdown', 'arrowleft', 'arrowright',
    '=', '+', '-', '_', 'shift',
  ]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const st = useSimStore.getState();
    if (st.helpOpen || st.methodologyOpen || st.exportOpen) return;

    const k = e.key.toLowerCase();
    if (k === 't' && !e.repeat) {
      e.preventDefault();
      toggle2d3d();
      return;
    }
    if (k === 'n' && !e.repeat) {
      e.preventDefault();
      resetNorth();
      return;
    }

    if (NAV_KEYS.has(k)) {
      if (k.startsWith('arrow')) e.preventDefault();
      heldKeys.add(k);
      if (e.shiftKey) heldKeys.add('shift');
      ensureLoop();
    }
  };

  const onKeyUp = (e: KeyboardEvent) => {
    const k = e.key.toLowerCase();
    heldKeys.delete(k);
    if (!e.shiftKey) heldKeys.delete('shift');
  };

  const onWindowBlur = () => {
    heldKeys.clear();
    holdZoomDir = 0;
  };

  // Capture-phase listeners so Shift+Drag / Middle-Drag / Eye-Pan cleanly override MapLibre defaults
  container.addEventListener('pointerdown', onPointerDown, true);
  container.addEventListener('auxclick', onAuxClick, true);
  container.addEventListener('wheel', onWheel, { capture: true, passive: false });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', endPointerDrag);
  window.addEventListener('pointercancel', endPointerDrag);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onWindowBlur);

  return {
    getPreferred3dPitch: () => last3dPitch,
    stopCoast,
    toggle2d3d,
    resetNorth,
    zoomBy,
    startContinuousZoom,
    dispose: () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      map.off('rotate', notifySync);
      map.off('pitch', notifySync);
      container.removeEventListener('pointerdown', onPointerDown, true);
      container.removeEventListener('auxclick', onAuxClick, true);
      container.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', endPointerDrag);
      window.removeEventListener('pointercancel', endPointerDrag);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      canvas.style.cursor = '';
    },
  };
}
