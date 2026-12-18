import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { coverageSummary } from '../ui/coverageSummary';
import { colorForCoveragePct } from '../ui/signalLevels';

/** Count from the previous figure to the new one, so a change is seen and not just swapped in. */
function useCountTo(target: number): number {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  useEffect(() => {
    const from = shownRef.current;
    if (from === target) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      shownRef.current = target;
      setShown(target);
      return;
    }
    const start = performance.now();
    let raf = requestAnimationFrame(function tick(now) {
      const t = Math.max(0, Math.min(1, (now - start) / 450));
      const v = Math.round(from + (target - from) * (1 - (1 - t) ** 3));
      shownRef.current = v;
      setShown(v);
      if (t < 1) raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [target]);
  return shown;
}

/** How many people have usable signal, overall and per barangay. */
export function BarangayScorecard() {
  const ready = useSimStore((s) => s.barangayScoresAfter.length > 0);
  return ready ? <Scorecard /> : null;
}

function Scorecard() {
  const [expanded, setExpanded] = useState(false);
  const scoresAfter = useSimStore((s) => s.barangayScoresAfter);
  const scoresBefore = useSimStore((s) => s.barangayScoresBefore);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const flyToCoords = useSimStore((s) => s.flyToCoords);
  const headlineOnly = useSimStore((s) => s.backhaulOpen);

  const showToday = comparisonMode === 'before';
  const sum = coverageSummary(scoresAfter, scoresBefore);
  const shownPct = useCountTo(showToday ? sum.before : sum.after);

  const rows = [...sum.rows].sort((x, y) =>
    showToday ? x.before - y.before : y.gain - x.gain || x.after - y.after
  );
  const visibleRows = expanded ? rows : rows.slice(0, 5);
  const gain = sum.after - sum.before;

  return (
    <aside
      aria-label="Signal coverage summary"
      className="panel-enter no-print fixed top-[70px] right-4 z-24 w-[284px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-280px)] instrument-surface flex flex-col overflow-hidden max-md:hidden"
      style={{ '--enter-x': '14px' } as React.CSSProperties}
    >
      <div className="px-5 pt-5 pb-4 shrink-0">
        <div className="flex items-end gap-3">
          <span className="chart-title text-[46px] font-semibold leading-[0.78] tabular-nums">{shownPct}%</span>
          <span className="text-[12.5px] leading-snug text-[var(--ink-secondary)]">
            of people in San Pascual have usable signal
          </span>
        </div>

        <div className="mt-4 h-2 w-full bg-[var(--track-bg)] rounded-full overflow-hidden relative">
          <div
            className="absolute inset-y-0 left-0 bg-[var(--rf-strong)] transition-[width] duration-500"
            style={{ width: `${showToday ? 0 : sum.after}%` }}
          />
          <div
            className="absolute inset-y-0 left-0 bg-[var(--ink-secondary)] transition-[width] duration-500"
            style={{ width: `${sum.before}%` }}
          />
        </div>
        <div className="mt-2 text-[12.5px] text-[var(--ink-secondary)]">
          {showToday ? (
            `Rises to ${sum.after}% with the new towers`
          ) : gain > 0 ? (
            <>
              {sum.before}% today,{' '}
              <span className="text-[var(--gain-ink)] font-medium">{gain} points more</span> with new towers
            </>
          ) : (
            `Same as today (${sum.before}%)`
          )}
        </div>
      </div>

      {!headlineOnly && (
        <>
          <div className="px-5 py-2 flex items-center justify-between text-[11.5px] text-[var(--ink-muted)] border-t border-[var(--glass-border)] shrink-0">
            <span>{showToday ? 'Weakest first' : sum.improved > 0 ? 'Most improved first' : 'By barangay'}</span>
            <span>{showToday ? 'Today' : 'Today, then new'}</span>
          </div>
          <div className="overflow-y-auto rf-scroll pb-1">
            {visibleRows.map(({ barangay, before, after, gain: g }) => (
              <button
                key={barangay.id}
                type="button"
                title={`Show ${barangay.name} on the map`}
                onClick={() => flyToCoords(barangay.lng, barangay.lat, 13.2, 56)}
                className="w-full px-5 py-[7px] flex items-center gap-2.5 hover:bg-[var(--glass-surface-hover)] text-left cursor-pointer spatial-transition"
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ backgroundColor: colorForCoveragePct(showToday ? before : after) }}
                />
                <span className="flex-1 text-[13px] text-[var(--ink-primary)] truncate">
                  {barangay.name.replace(' (Poblacion)', '')}
                </span>
                {!showToday && g > 0 && <span className="text-[12px] text-[var(--ink-muted)]">{before}%</span>}
                <span
                  className={`w-[38px] text-right text-[13px] font-medium ${
                    !showToday && g > 0 ? 'text-[var(--gain-ink)]' : 'text-[var(--ink-primary)]'
                  }`}
                >
                  {showToday ? before : after}%
                </span>
              </button>
            ))}
          </div>
          {rows.length > 5 && (
            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              className="px-5 py-2.5 border-t border-[var(--glass-border)] flex items-center justify-between text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition shrink-0"
            >
              <span>{expanded ? 'Show fewer' : `Show all ${rows.length} places`}</span>
              <ChevronDown className={`w-3.5 h-3.5 spatial-transition ${expanded ? 'rotate-180' : ''}`} />
            </button>
          )}
        </>
      )}
    </aside>
  );
}
