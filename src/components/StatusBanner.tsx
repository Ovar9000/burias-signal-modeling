import { Loader2, MousePointerClick } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';

/**
 * Plain-language instrument readout strip beneath the top bar showing what is active on screen.
 */
export function StatusBanner() {
  const placementMode = useSimStore((s) => s.placementMode);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const isSolving = useSimStore((s) => s.isSolving);
  const towerCount = useSimStore((s) => s.proposedTowers.filter((t) => t.enabled).length);

  const towersText = `${towerCount} new tower${towerCount === 1 ? '' : 's'}`;

  let text: string;
  if (placementMode) {
    text = 'Click on the island to place the new tower · Press Esc to cancel';
  } else if (comparisonMode === 'before') {
    text = 'Showing predicted signal today, from existing towers only';
  } else if (comparisonMode === 'split') {
    text = `Left of the line: today · Right of the line: with ${towersText}`;
  } else {
    text = `Showing predicted signal with ${towersText} added`;
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="no-print pointer-events-none fixed top-[64px] left-1/2 -translate-x-1/2 z-30 max-w-[calc(100vw-32px)]"
    >
      <div
        className={`instrument-surface-strong px-3.5 py-1.5 text-[12.5px] font-medium flex items-center gap-2 whitespace-nowrap border-l-2 ${
          placementMode ? 'border-l-[var(--accent-brass)]' : 'border-l-[var(--tower-accent)]'
        }`}
      >
        {placementMode ? (
          <MousePointerClick className="w-3.5 h-3.5 shrink-0 text-[var(--accent-brass)]" />
        ) : isSolving ? (
          <Loader2 className="w-3.5 h-3.5 shrink-0 animate-spin text-[var(--tower-accent)]" />
        ) : null}
        <span className="truncate">{text}</span>
        {isSolving && !placementMode && (
          <span className="font-mono-num text-[11px] text-[var(--ink-muted)] font-normal">
            updating
          </span>
        )}
      </div>
    </div>
  );
}
