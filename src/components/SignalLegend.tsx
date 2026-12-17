import { useSimStore } from '../store/useSimStore';
import { levelForRsrp, SIGNAL_LEVELS } from '../ui/signalLevels';

/**
 * Always-visible cartographic signal key plus a live reading of the terrain spot under the cursor.
 */
export function SignalLegend() {
  const cursor = useSimStore((s) => s.cursorTelemetry);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const compact = useSimStore((s) => s.inspectorPanel !== 'none' && s.appMode !== 'lgu');

  const labelFor = (rsrp: number) => SIGNAL_LEVELS.find((l) => l.id === levelForRsrp(rsrp))!;

  return (
    <aside
      aria-label="Map color key"
      className={`no-print fixed left-4 bottom-12 z-25 instrument-surface instrument-panel-cyan text-[12px] ${
        compact ? 'w-[312px] px-3 py-2.5' : 'w-[248px] p-3.5'
      }`}
    >
      {compact ? (
        <div className="flex items-center justify-between gap-2">
          {SIGNAL_LEVELS.map((l) => (
            <span key={l.id} className="inline-flex items-center gap-1.5" title={l.description}>
              <span className="w-2.5 h-2.5 rounded-[1px] shrink-0" style={{ backgroundColor: l.color }} />
              <span className="text-[var(--ink-primary)] whitespace-nowrap text-[11.5px]">{l.label}</span>
            </span>
          ))}
        </div>
      ) : (
        <>
          <div className="font-semibold tracking-tight text-[var(--ink-primary)] mb-2.5">
            Signal strength
          </div>
          <ul className="space-y-1.5">
            {SIGNAL_LEVELS.map((l) => (
              <li key={l.id} className="flex items-center gap-2.5">
                <span
                  className="w-3 h-3 rounded-[1px] shrink-0"
                  style={{ backgroundColor: l.color }}
                />
                <span className="font-medium text-[var(--ink-primary)] w-[66px] shrink-0">
                  {l.label}
                </span>
                <span className="text-[var(--ink-secondary)] text-[11px] leading-tight">
                  {l.description}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}

      <div className="mt-2.5 pt-2 border-t border-[var(--glass-border)] text-[11.5px] text-[var(--ink-secondary)] min-h-[34px]">
        {cursor ? (
          <CursorReading
            today={labelFor(cursor.beforeRsrpDbm)}
            withTowers={labelFor(cursor.rsrpDbm)}
            elevationM={cursor.elevationM}
            mode={comparisonMode}
          />
        ) : (
          <span className="text-[var(--ink-muted)]">Point at the map to check a spot.</span>
        )}
      </div>
    </aside>
  );
}

function CursorReading(props: {
  today: (typeof SIGNAL_LEVELS)[number];
  withTowers: (typeof SIGNAL_LEVELS)[number];
  elevationM: number;
  mode: 'before' | 'after' | 'split';
}) {
  const { today, withTowers, elevationM, mode } = props;
  const Swatch = ({ color }: { color: string }) => (
    <span
      className="inline-block w-2 h-2 rounded-[1px] mr-1 align-middle"
      style={{ backgroundColor: color }}
    />
  );
  return (
    <div className="space-y-0.5">
      {mode === 'before' ? (
        <div>
          At this spot today: <Swatch color={today.color} />
          <strong className="text-[var(--ink-primary)] font-medium">{today.label}</strong>
        </div>
      ) : (
        <div>
          At this spot: <Swatch color={today.color} />
          <span>{today.label}</span>
          {today.id !== withTowers.id ? (
            <>
              {' → '}
              <Swatch color={withTowers.color} />
              <strong className="text-[var(--ink-primary)] font-medium">{withTowers.label}</strong>
            </>
          ) : (
            <span className="text-[var(--ink-muted)]"> (no change)</span>
          )}
        </div>
      )}
      <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">
        {elevationM > 1 ? `${elevationM} m above sea level` : 'Open sea'}
      </div>
    </div>
  );
}
