import { useEffect } from 'react';
import { barangayNameAt, formatDistance, metersBetween } from '../data/barangayAt';
import { useSimStore } from '../store/useSimStore';

/**
 * Setting a tower down exactly: the map slides under a cross that stays in the middle of the screen, so no
 * fingertip hides the spot. The map side of this is in MapViewport ("9b").
 */
export function PrecisePlacement() {
  const tower = useSimStore((s) => s.proposedTowers.find((t) => t.id === s.preciseTowerId));
  const spot = useSimStore((s) => s.preciseSpot);
  const finish = useSimStore((s) => s.finishPreciseMove);
  if (!tower) return null;

  const moved = spot ? metersBetween(tower, spot) : 0;
  const place = spot && (barangayNameAt(spot.lng, spot.lat) ?? (spot.groundElevationM > 0.75 ? 'Outside Burias' : 'At sea'));

  return (
    <>
      <svg
        aria-hidden="true"
        viewBox="-40 -40 80 80"
        className="no-print pointer-events-none fixed left-1/2 top-1/2 z-30 w-20 h-20 -translate-x-1/2 -translate-y-1/2"
      >
        {['rgba(5,12,18,0.75)', 'var(--accent-brass)'].map((color, i) => (
          <g key={color} stroke={color} strokeWidth={i === 0 ? 5 : 2} strokeLinecap="round" fill="none">
            <circle r="14" />
            <path d="M0-34V-8M0 8V34M-34 0H-8M8 0H34" />
          </g>
        ))}
        <circle r="2" fill="#fff" />
      </svg>

      <div className="no-print pointer-events-none precise-top fixed inset-x-4 top-3.5 z-30 flex justify-center">
        <p className="instrument-surface-strong px-4 py-2.5 text-[13px] font-medium text-center">
          Slide the map until the cross is on the spot. Pinch to zoom in closer.
        </p>
      </div>

      <div className="no-print pointer-events-none precise-bottom fixed inset-x-4 bottom-4 z-30 flex justify-center">
        <div
          role="group"
          aria-label={`New place for ${tower.name}`}
          className="pointer-events-auto instrument-surface-strong w-full max-w-[420px] p-3 space-y-2.5"
        >
          <div className="px-1 flex items-baseline justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-[var(--ink-primary)] truncate">{place ?? '…'}</div>
              <div className="font-mono-num text-[12px] text-[var(--ink-muted)]">
                {spot ? `${spot.lat.toFixed(5)}°N, ${spot.lng.toFixed(5)}°E` : ' '}
              </div>
            </div>
            <div className="text-right shrink-0 text-[12.5px] text-[var(--ink-secondary)]">
              <div>{spot ? `${Math.round(spot.groundElevationM)} m high` : ' '}</div>
              <div className="text-[var(--ink-muted)]">{moved >= 1 ? `${formatDistance(moved)} away` : 'Where it was'}</div>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => finish(false)}
              className="h-12 rounded-[9px] bg-[var(--glass-surface-hover)] text-[14px] font-medium text-[var(--ink-primary)] active:scale-[0.98] spatial-transition"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => finish(true)}
              className="h-12 rounded-[9px] bg-[var(--active-bg)] text-[var(--active-fg)] text-[14px] font-semibold active:scale-[0.98] spatial-transition"
            >
              Place here
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/** After a tower was moved with a finger: how far it went, with a way back and a way to set it down exactly. */
export function MoveNotice() {
  const move = useSimStore((s) => s.lastMove);
  const tower = useSimStore((s) => s.proposedTowers.find((t) => t.id === s.lastMove?.towerId));
  const hidden = useSimStore((s) => s.preciseTowerId !== null || s.placementMode);
  const dismiss = useSimStore((s) => s.dismissLastMove);

  useEffect(() => {
    if (!move) return;
    const id = window.setTimeout(dismiss, 10_000);
    return () => window.clearTimeout(id);
  }, [move, dismiss]);

  if (!move || !tower || hidden) return null;
  const place = barangayNameAt(tower.lng, tower.lat);
  const button = 'px-3 rounded-[8px] bg-[var(--glass-surface-hover)] font-semibold whitespace-nowrap';
  return (
    <div role="status" className="no-print pointer-events-none below-title fixed top-[74px] inset-x-4 z-30 flex justify-center">
      <div className="pointer-events-auto instrument-surface-strong pl-4 pr-2 py-2 text-[13px] font-medium flex items-center gap-2">
        <span>
          Moved {formatDistance(metersBetween(move.from, tower))}
          {place ? `, now in ${place}` : ''}
        </span>
        <button type="button" className={button} onClick={() => useSimStore.getState().undoLastMove()}>
          Undo
        </button>
        {!move.precise && (
          <button type="button" className={button} onClick={() => useSimStore.getState().startPreciseMove(tower.id)}>
            Fine-tune
          </button>
        )}
      </div>
    </div>
  );
}
