import { useRef } from 'react';
import { Minus, Plus } from 'lucide-react';
import type * as maplibregl from 'maplibre-gl';
import type { CameraControlHandle } from '../map/mapControls';
import { useSimStore } from '../store/useSimStore';

interface CameraControlDockProps {
  mapRef: React.RefObject<maplibregl.Map | null>;
  controlsRef: React.RefObject<CameraControlHandle | null>;
  compassNeedleRef: React.RefObject<SVGSVGElement | null>;
  tiltBadgeRef: React.RefObject<HTMLSpanElement | null>;
}

/**
 * Custom glass 3D navigation dock (replaces MapLibre's clunky stock NavigationControl):
 *  - Interactive Compass Dial: click to align North (keeps 3D tilt!), or drag directly to orbit & tilt.
 *  - 2D / 3D Tilt Scrub: click to toggle 2D top-down <-> 3D vista, or drag up/down to scrub pitch 0°..85°.
 *  - Smooth Zoom +/- with click step and press-and-hold continuous zoom.
 *
 * Updates needle angle & 2D/3D label via direct DOM refs (zero React re-renders, zero idle layout cost).
 */
export function CameraControlDock({
  mapRef,
  controlsRef,
  compassNeedleRef,
  tiltBadgeRef,
}: CameraControlDockProps) {
  const stopHoldRef = useRef<(() => void) | null>(null);
  const holdTimerRef = useRef<number | null>(null);
  // On a phone the open sheet leaves no room for these; two fingers do the same
  const sheetOpen = useSimStore((s) => s.inspectorPanel !== 'none' || s.backhaulOpen);

  // Turning and tilting would move the ground under the cross
  const placing = useSimStore((s) => s.preciseTowerId !== null);

  // Interactive drag-to-orbit directly on the Compass rose
  const onCompassPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    const map = mapRef.current;
    if (!map) return;

    const startX = e.clientX;
    const startY = e.clientY;
    let lastX = startX;
    let lastY = startY;
    let dragged = false;

    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - lastX;
      const dy = ev.clientY - lastY;
      if (!dragged && Math.hypot(ev.clientX - startX, ev.clientY - startY) > 4) {
        dragged = true;
      }
      if (!dragged) return;
      lastX = ev.clientX;
      lastY = ev.clientY;
      map.jumpTo({
        bearing: map.getBearing() + dx * 0.65,
        pitch: Math.max(0, Math.min(85, map.getPitch() - dy * 0.45)),
      });
      useSimStore.setState({ activeCameraPresetId: 'free' });
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      if (!dragged) {
        controlsRef.current?.resetNorth();
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // Interactive click (toggle 2D/3D) OR vertical drag (scrub pitch 0°..85°) on the 3D button
  const onTiltPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    const map = mapRef.current;
    if (!map) return;

    const startY = e.clientY;
    let lastY = startY;
    let dragged = false;

    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const dy = ev.clientY - lastY;
      if (!dragged && Math.abs(ev.clientY - startY) > 4) dragged = true;
      if (!dragged) return;
      lastY = ev.clientY;
      map.jumpTo({
        pitch: Math.max(0, Math.min(85, map.getPitch() - dy * 0.6)),
      });
      useSimStore.setState({ activeCameraPresetId: 'free' });
    };

    const onUp = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(ev.pointerId);
      } catch {
        // ignore
      }
      if (!dragged) {
        controlsRef.current?.toggle2d3d();
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const makeZoomHandlers = (dir: 1 | -1) => ({
    onPointerDown: (e: React.PointerEvent<HTMLButtonElement>) => {
      if (e.button !== 0) return;
      let held = false;
      holdTimerRef.current = window.setTimeout(() => {
        held = true;
        stopHoldRef.current = controlsRef.current?.startContinuousZoom(dir) ?? null;
      }, 210);

      const finish = () => {
        if (holdTimerRef.current !== null) {
          window.clearTimeout(holdTimerRef.current);
          holdTimerRef.current = null;
        }
        stopHoldRef.current?.();
        stopHoldRef.current = null;
        if (!held) {
          controlsRef.current?.zoomBy(dir * 0.85);
        }
        window.removeEventListener('pointerup', finish);
        window.removeEventListener('pointercancel', finish);
      };
      window.addEventListener('pointerup', finish);
      window.addEventListener('pointercancel', finish);
    },
    onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        controlsRef.current?.zoomBy(dir * 0.85);
      }
    },
  });

  const btnBase =
    'w-9 h-8 short:h-11 phone:h-11 flex items-center justify-center text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] active:scale-95 spatial-transition select-none';

  return (
    <div
      aria-label="3D map camera controls"
      className={`camera-dock no-print fixed right-4 bottom-[54px] z-25 instrument-surface ${sheetOpen ? 'phone:hidden ' : ''}${placing ? 'short:hidden ' : ''}flex flex-col overflow-hidden divide-y divide-[var(--glass-border)]`}
    >
      {/* Interactive Compass: click to align North (keeps 3D tilt), drag to orbit & tilt */}
      <button
        type="button"
        aria-label="Compass: click to face North, drag to orbit and tilt"
        title="Click to face North (keeps 3D tilt). Drag to orbit & tilt (shortcut: N)"
        onPointerDown={onCompassPointerDown}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            controlsRef.current?.resetNorth();
          }
        }}
        className={`${btnBase} h-9 cursor-grab active:cursor-grabbing ${placing ? 'hidden' : ''}`}
      >
        <svg
          ref={compassNeedleRef}
          className="w-5 h-5 pointer-coarse:w-6 pointer-coarse:h-6"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          style={{ willChange: 'transform' }}
        >
          <circle
            cx="12"
            cy="12"
            r="9.25"
            stroke="currentColor"
            strokeOpacity="0.28"
            strokeWidth="1.2"
          />
          {/* North pointer (warm brass / accent) */}
          <path d="M12 4.2L14.5 12H9.5L12 4.2Z" fill="var(--accent-brass)" />
          {/* South counterweight */}
          <path d="M12 19.8L14.5 12H9.5L12 19.8Z" fill="currentColor" fillOpacity="0.45" />
          <circle cx="12" cy="12" r="1.4" fill="var(--glass-bg-strong)" />
        </svg>
      </button>

      {/* 2D / 3D Tilt toggle & vertical pitch scrub */}
      <button
        type="button"
        aria-label="Toggle 2D or 3D tilt, or drag up and down to adjust tilt"
        title="Click for 2D / 3D tilt. Drag up or down to tilt smoothly (shortcut: T)"
        onPointerDown={onTiltPointerDown}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            controlsRef.current?.toggle2d3d();
          }
        }}
        className={`${btnBase} cursor-ns-resize ${placing ? 'hidden' : ''}`}
      >
        <span
          ref={tiltBadgeRef}
          className="text-[11px] pointer-coarse:text-[13px] font-semibold tracking-tight text-[var(--ink-primary)]"
        >
          3D
        </span>
      </button>

      {/* Smooth Zoom In */}
      <button
        type="button"
        aria-label="Zoom in"
        title="Zoom in (click or hold, shortcut: +)"
        {...makeZoomHandlers(1)}
        className={`${btnBase} cursor-pointer short:hidden`}
      >
        <Plus className="w-3.5 h-3.5 pointer-coarse:w-5 pointer-coarse:h-5" />
      </button>

      {/* Smooth Zoom Out */}
      <button
        type="button"
        aria-label="Zoom out"
        title="Zoom out (click or hold, shortcut: -)"
        {...makeZoomHandlers(-1)}
        className={`${btnBase} cursor-pointer short:hidden`}
      >
        <Minus className="w-3.5 h-3.5 pointer-coarse:w-5 pointer-coarse:h-5" />
      </button>
    </div>
  );
}
