import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { colorForCoveragePct } from '../ui/signalLevels';

/**
 * Right-hand coverage readout instrument:
 * Shows population-weighted share of San Pascual with usable signal (OK or Strong),
 * with a clean visual progress gauge and per-barangay comparison rows.
 */
export function BarangayScorecard() {
  const [expanded, setExpanded] = useState(false);

  const scoresAfter = useSimStore((s) => s.barangayScoresAfter);
  const scoresBefore = useSimStore((s) => s.barangayScoresBefore);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const flyToCoords = useSimStore((s) => s.flyToCoords);

  const beforeMap = new Map(scoresBefore.map((s) => [s.barangay.id, s]));
  const showToday = comparisonMode === 'before';

  const sanPascualAfter = scoresAfter.filter((s) => s.barangay.municipality === 'San Pascual');
  let popTotal = 0;
  let popCoveredAfter = 0;
  let popCoveredBefore = 0;

  for (const s of sanPascualAfter) {
    const pop = s.barangay.populationEst;
    popTotal += pop;
    popCoveredAfter += pop * ((s.strongPct + s.usablePct) / 100);
    const bef = beforeMap.get(s.barangay.id);
    if (bef) popCoveredBefore += pop * ((bef.strongPct + bef.usablePct) / 100);
  }

  const pctAfter = popTotal > 0 ? Math.round((popCoveredAfter / popTotal) * 100) : 0;
  const pctBefore = popTotal > 0 ? Math.round((popCoveredBefore / popTotal) * 100) : 0;
  const pctGain = pctAfter - pctBefore;
  const heroPct = showToday ? pctBefore : pctAfter;

  const rows = scoresAfter
    .map((a) => {
      const after = a.strongPct + a.usablePct;
      const bef = beforeMap.get(a.barangay.id);
      const before = bef ? bef.strongPct + bef.usablePct : 0;
      return { item: a, before, after, gain: after - before };
    })
    .sort((x, y) => (showToday ? x.before - y.before : y.gain - x.gain || x.after - y.after));

  const visibleRows = expanded ? rows : rows.slice(0, 5);
  const improvedCount = rows.filter((r) => r.gain > 0).length;

  if (scoresAfter.length === 0) return null;

  return (
    <aside
      aria-label="Signal coverage summary"
      className="no-print fixed top-[64px] right-4 z-25 w-[276px] max-w-[calc(100vw-32px)] max-h-[calc(100vh-146px)] instrument-surface instrument-panel flex flex-col overflow-hidden spatial-transition"
    >
      <div className="px-4 pt-3.5 pb-3.5 border-b border-[var(--glass-border)] shrink-0">
        <div className="text-[12px] text-[var(--ink-secondary)]">
          People in San Pascual with usable signal
        </div>

        <div className="mt-1.5 flex items-baseline gap-2.5">
          <span className="text-[36px] font-bold tracking-[-0.04em] leading-none text-[var(--ink-primary)] tabular-nums">
            {heroPct}%
          </span>
          <span className="text-[12px] text-[var(--ink-secondary)]">
            {showToday ? 'today' : 'with new towers'}
          </span>
        </div>

        {/* Precision horizontal gauge showing today baseline vs proposed reach */}
        <div className="mt-2.5 h-1.5 w-full bg-[var(--track-bg)] rounded-[1px] overflow-hidden relative">
          {!showToday && pctAfter > 0 && (
            <div
              className="absolute inset-y-0 left-0 bg-[var(--rf-strong)] spatial-transition"
              style={{ width: `${Math.min(100, pctAfter)}%` }}
            />
          )}
          {pctBefore > 0 && (
            <div
              className="absolute inset-y-0 left-0 bg-[var(--accent-brass)] spatial-transition"
              style={{ width: `${Math.min(100, pctBefore)}%` }}
            />
          )}
        </div>

        <div className="mt-2 text-[11.5px] text-[var(--ink-muted)] leading-snug">
          {showToday ? (
            <>Rises to {pctAfter}% with the proposed towers.</>
          ) : pctGain > 0 ? (
            <>
              Up from {pctBefore}% today{' '}
              <span className="text-[var(--rf-strong)] font-medium">(+{pctGain} points)</span>
            </>
          ) : (
            <>Same as today ({pctBefore}%).</>
          )}
        </div>
      </div>

      <div className="px-4 pt-2.5 pb-1.5 flex items-center justify-between text-[11px] text-[var(--ink-muted)] shrink-0">
        <span>
          {showToday
            ? 'Barangays, weakest first'
            : improvedCount > 0
            ? `${improvedCount} barangay${improvedCount === 1 ? '' : 's'} improve`
            : 'By barangay'}
        </span>
        <span>{showToday ? 'Today' : 'Today → New'}</span>
      </div>

      <div className="overflow-y-auto rf-scroll divide-y divide-[var(--glass-border)]">
        {visibleRows.map(({ item, before, after, gain }) => {
          const shown = showToday ? before : after;
          return (
            <button
              key={item.barangay.id}
              type="button"
              title={`Show ${item.barangay.name} on the map`}
              onClick={() => flyToCoords(item.barangay.lng, item.barangay.lat, 13.2, 56)}
              className="w-full px-4 py-2 flex items-center justify-between gap-2 hover:bg-[var(--glass-surface-hover)] text-left cursor-pointer spatial-transition"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className="w-2 h-2 rounded-[1px] shrink-0"
                  style={{ backgroundColor: colorForCoveragePct(shown) }}
                />
                <span className="text-[12.5px] text-[var(--ink-primary)] truncate">
                  {item.barangay.name.replace(' (Poblacion)', '')}
                </span>
              </div>

              <div className="flex items-center gap-1 font-mono-num text-[11.5px] shrink-0">
                {showToday ? (
                  <span className="text-[var(--ink-primary)] font-medium">{before}%</span>
                ) : (
                  <>
                    <span className="text-[var(--ink-muted)]">{before}%</span>
                    <span className="text-[var(--ink-muted)]">→</span>
                    <span
                      className={`font-medium ${
                        gain > 0 ? 'text-[var(--rf-strong)]' : 'text-[var(--ink-primary)]'
                      }`}
                    >
                      {after}%
                    </span>
                  </>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {rows.length > 5 && (
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          className="px-4 py-2 border-t border-[var(--glass-border)] flex items-center justify-between text-[11.5px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition shrink-0"
        >
          <span>{expanded ? 'Show fewer' : `Show all ${rows.length} barangays`}</span>
          <ChevronDown className={`w-3.5 h-3.5 spatial-transition ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}

      <div className="px-4 py-2 border-t border-[var(--glass-border)] text-[10.5px] text-[var(--ink-muted)] leading-snug shrink-0">
        Usable means OK or Strong signal: calls, texts and browsing work.
      </div>
    </aside>
  );
}
