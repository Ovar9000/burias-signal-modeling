import { useSimStore } from '../store/useSimStore';
import { levelForRsrp, SIGNAL_LEVELS } from '../ui/signalLevels';

const levelFor = (rsrp: number) => SIGNAL_LEVELS.find((l) => l.id === levelForRsrp(rsrp))!;

/** Color key, and what the signal is at the spot under the pointer. */
export function SignalLegend() {
  const cursor = useSimStore((s) => s.cursorTelemetry);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const hidden = useSimStore((s) => s.backhaulOpen);
  const presenting = useSimStore((s) => s.appMode === 'lgu');
  if (hidden) return null;

  const today = cursor && levelFor(cursor.beforeRsrpDbm);
  const withNew = cursor && levelFor(cursor.rsrpDbm);

  return (
    <aside
      aria-label="Map color key"
      className={`no-print fixed left-4 bottom-4 z-25 w-[312px] instrument-surface px-4 py-3 text-[12px] max-md:hidden ${
        presenting ? 'max-[980px]:hidden' : 'max-[1240px]:bottom-[76px]'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        {SIGNAL_LEVELS.map((l) => (
          <span key={l.id} className="inline-flex items-center gap-1.5 whitespace-nowrap" title={l.description}>
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: l.color }} />
            {l.label}
          </span>
        ))}
      </div>
      <div className="mt-2 text-[var(--ink-secondary)] whitespace-nowrap overflow-hidden text-ellipsis">
        {!cursor || !today || !withNew ? (
          <span className="text-[var(--ink-muted)]">Point at the map to check a spot</span>
        ) : (
          <>
            {comparisonMode === 'before' || today.id === withNew.id ? (
              <span className="text-[var(--ink-primary)] font-medium">{today.label}</span>
            ) : (
              <>
                {today.label} today,{' '}
                <span className="text-[var(--ink-primary)] font-medium">{withNew.label} with new towers</span>
              </>
            )}
            <span className="text-[var(--ink-muted)]">
              {cursor.elevationM > 1 ? `, ${cursor.elevationM} m high` : ', open sea'}
            </span>
          </>
        )}
      </div>
    </aside>
  );
}
