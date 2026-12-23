import { MousePointerClick } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { isTouch } from '../ui/phoneLayout';

/**
 * Tells the viewer what to do while placing a tower. The rest of the time it only speaks to screen
 * readers: the buttons at the bottom already show which view is on.
 */
export function StatusBanner() {
  const placementMode = useSimStore((s) => s.placementMode);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const isSolving = useSimStore((s) => s.isSolving);
  const towerCount = useSimStore((s) => s.proposedTowers.filter((t) => t.enabled).length);

  const towers = `${towerCount} new tower${towerCount === 1 ? '' : 's'}`;
  const text = placementMode
    ? isTouch()
      ? 'Tap the island where the new tower should stand.'
      : 'Click on the island to place the new tower. Press Esc to cancel.'
    : comparisonMode === 'before'
    ? 'Showing predicted signal today, from existing towers only.'
    : `Showing predicted signal with ${towers} added.`;

  return (
    <div
      role="status"
      aria-live="polite"
      className={
        placementMode
          ? 'no-print pointer-events-none below-title fixed top-[74px] inset-x-4 z-30 flex justify-center'
          : 'sr-only'
      }
    >
      <div
        className={
          placementMode
            ? 'instrument-surface-strong px-4 py-2 text-[13px] font-medium flex items-center gap-2'
            : undefined
        }
      >
        {placementMode && <MousePointerClick className="w-4 h-4 shrink-0 text-[var(--accent-brass)]" />}
        <span>{text}</span>
        {placementMode && (
          <button
            type="button"
            onClick={() => useSimStore.getState().setPlacementMode(false)}
            className="hidden pointer-coarse:inline-flex items-center pointer-events-auto -mr-2 px-3 rounded-[8px] bg-[var(--glass-surface-hover)] font-semibold"
          >
            Cancel
          </button>
        )}
        {isSolving && !placementMode && <span> updating</span>}
      </div>
    </div>
  );
}
