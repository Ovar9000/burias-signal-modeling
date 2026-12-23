import { useSimStore } from '../store/useSimStore';
import { SIGNAL_LEVELS } from '../ui/signalLevels';

/** Static color key for the four signal tiers. */
export function SignalLegend() {
  const hidden = useSimStore((s) => s.backhaulOpen);
  if (hidden) return null;

  return (
    <aside
      aria-label="Map color key"
      className="no-print fixed left-4 bottom-4 max-[1260px]:bottom-[76px] z-25 instrument-surface px-4 py-2.5 text-[12px] phone:hidden short:hidden"
    >
      <div className="flex items-center gap-4">
        {SIGNAL_LEVELS.map((l) => (
          <span key={l.id} className="inline-flex items-center gap-1.5 whitespace-nowrap" title={l.description}>
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: l.color }} />
            {l.label}
          </span>
        ))}
      </div>
    </aside>
  );
}
