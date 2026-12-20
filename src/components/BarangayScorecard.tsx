import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { coverageSummary } from '../ui/coverageSummary';
import { formatPeople } from '../ui/servedText';
import { colorForCoveragePct } from '../ui/signalLevels';
import type { PopulationServed } from '../types/rf';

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

/** How many people have usable signal, overall, per tower and per barangay. */
export function BarangayScorecard() {
  const served = useSimStore((s) => s.populationServed);
  return served ? <Scorecard served={served} /> : null;
}

function Scorecard({ served }: { served: PopulationServed }) {
  const [expanded, setExpanded] = useState(false);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const flyToCoords = useSimStore((s) => s.flyToCoords);
  const highlightedBarangayId = useSimStore((s) => s.highlightedBarangayId);
  const setHighlightedBarangayId = useSimStore((s) => s.setHighlightedBarangayId);
  const headlineOnly = useSimStore((s) => s.backhaulOpen);

  const showToday = comparisonMode === 'before';
  const sum = coverageSummary(served);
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
          <ServedByTower served={served} showToday={showToday} />
          <div className="px-5 py-2 flex items-center justify-between text-[11.5px] text-[var(--ink-muted)] border-t border-[var(--glass-border)] shrink-0">
            <span>{showToday ? 'Weakest first' : sum.improved > 0 ? 'Most improved first' : 'By barangay'}</span>
            <span>{showToday ? 'Today' : 'Today, then new'}</span>
          </div>
          <div className="overflow-y-auto rf-scroll pb-1">
            {visibleRows.map(({ barangay, before, after, gain: g }) => {
              const isHighlighted = highlightedBarangayId === barangay.id;
              return (
                <button
                  key={barangay.id}
                  type="button"
                  title={`Show ${barangay.name} on the map`}
                  onMouseEnter={() => setHighlightedBarangayId(barangay.id)}
                  onMouseLeave={() =>
                    setHighlightedBarangayId(
                      useSimStore.getState().highlightedBarangayId === barangay.id ? null : useSimStore.getState().highlightedBarangayId
                    )
                  }
                  onClick={() => {
                    setHighlightedBarangayId(barangay.id);
                    flyToCoords(barangay.lng, barangay.lat, 13.4, 68);
                  }}
                  className={`w-full px-5 py-[7px] flex items-center gap-2.5 text-left cursor-pointer spatial-transition ${
                    isHighlighted ? 'bg-[var(--glass-surface-hover)]' : 'hover:bg-[var(--glass-surface-hover)]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: colorForCoveragePct(showToday ? before : after) }}
                  />
                  <span className="flex-1 text-[13px] text-[var(--ink-primary)] truncate">
                    {barangay.name}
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
              );
            })}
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

/** People whose best signal comes from each tower. Nobody is counted twice, so the rows add up. */
function ServedByTower({ served, showToday }: { served: PopulationServed; showToday: boolean }) {
  const towers = useSimStore((s) => s.proposedTowers);
  const feeds = useSimStore((s) => s.feedNetwork?.feeds);
  const selectTower = useSimStore((s) => s.selectTower);
  const flyToCoords = useSimStore((s) => s.flyToCoords);
  const sites = served.sites.filter((s) => s.existing || !showToday);

  return (
    <section aria-label="People served by each tower" className="border-t border-[var(--glass-border)] py-2 shrink-0">
      <div className="px-5 pb-1 flex items-center justify-between text-[11.5px] text-[var(--ink-muted)]">
        <span>Best signal comes from</span>
        <span>People</span>
      </div>
      <div className="max-h-[176px] overflow-y-auto rf-scroll">
        {sites.map((site) => {
          const tower = towers.find((t) => t.id === site.siteId);
          const people = showToday ? site.servesToday : site.serves;
          const note = site.existing
            ? null
            : feeds?.[site.siteId]?.status === 'blocked'
              ? 'Needs a working connection first'
              : site.newlyServed > 0
                ? `${site.newlyServed === site.serves ? 'All' : formatPeople(site.newlyServed)} without usable signal today`
                : null;
          const row = (
            <>
              <span className="flex-1 min-w-0">
                <span className="block text-[13px] text-[var(--ink-primary)] truncate">{site.name}</span>
                {note && <span className="block text-[11.5px] text-[var(--ink-secondary)]">{note}</span>}
              </span>
              <span className="text-[13px] font-medium tabular-nums text-[var(--ink-primary)]">
                {formatPeople(people)}
              </span>
            </>
          );
          return tower ? (
            <button
              key={site.siteId}
              type="button"
              title={`Show ${site.name} on the map`}
              onClick={() => {
                selectTower(tower.id);
                flyToCoords(tower.lng, tower.lat, 13.2, 56);
              }}
              className="w-full px-5 py-[5px] flex items-baseline gap-2.5 hover:bg-[var(--glass-surface-hover)] text-left cursor-pointer spatial-transition"
            >
              {row}
            </button>
          ) : (
            <div key={site.siteId} className="px-5 py-[5px] flex items-baseline gap-2.5">
              {row}
            </div>
          );
        })}
      </div>
    </section>
  );
}
