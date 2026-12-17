import { X } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { SIGNAL_LEVELS } from '../ui/signalLevels';

/**
 * Plain-language field orientation guide. Opens on the first visit and from the Help button.
 */
export function HelpGuide() {
  const helpOpen = useSimStore((s) => s.helpOpen);
  const setHelpOpen = useSimStore((s) => s.setHelpOpen);
  const setMethodologyOpen = useSimStore((s) => s.setMethodologyOpen);

  if (!helpOpen) return null;

  const close = () => setHelpOpen(false);

  return (
    <div
      className="no-print fixed inset-0 z-40 flex items-center justify-center p-4 bg-black/50"
      onClick={close}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        onClick={(e) => e.stopPropagation()}
        className="instrument-surface-strong instrument-panel w-[480px] max-w-full max-h-[calc(100vh-32px)] overflow-y-auto rf-scroll p-6 text-[13px] leading-relaxed text-[var(--ink-secondary)]"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="help-title" className="text-[18px] font-bold tracking-[-0.02em] text-[var(--ink-primary)]">
            What you're looking at
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close help"
            className="p-1 rounded-[2px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="mt-2.5">
          This 3D atlas predicts <strong className="text-[var(--ink-primary)]">mobile phone signal</strong>{' '}
          across Burias Island (San Pascual and Claveria, Masbate) using high-resolution terrain elevation
          and line-of-sight diffraction from each cell tower.
        </p>

        <ol className="mt-4 space-y-3.5">
          <Step n={1} title="The colors show signal strength">
            <div className="mt-1.5 space-y-1">
              {SIGNAL_LEVELS.map((l) => (
                <div key={l.id} className="flex items-center gap-2.5">
                  <span className="w-2.5 h-2.5 rounded-[1px] shrink-0" style={{ backgroundColor: l.color }} />
                  <span className="text-[var(--ink-primary)] font-medium w-[66px] shrink-0">{l.label}</span>
                  <span className="text-[var(--ink-muted)] text-[12px]">{l.description}</span>
                </div>
              ))}
            </div>
          </Step>
          <Step n={2} title="The tall 3D spires are proposed new towers">
            Drag any labelled pin to move a tower and watch coverage update live. Click a pin to change
            its spire design, height, or radio band. Use <em>Add tower</em> at the top to test another ridge.
          </Step>
          <Step n={3} title="Compare before and after">
            Switch between <em>Today</em>, <em>With new towers</em>, and <em>Side by side</em> along the
            bottom bar. The readout on the right tracks the share of people in each barangay with usable signal.
          </Step>
        </ol>

        <p className="mt-4 text-[12px] text-[var(--ink-muted)]">
          Predictions are computed from a terrain propagation model and should be confirmed with field walk-tests.
        </p>

        <div className="mt-5 pt-4 border-t border-[var(--glass-border)] flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              close();
              setMethodologyOpen(true);
            }}
            className="text-[12px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] underline underline-offset-2 cursor-pointer"
          >
            How the prediction works (technical)
          </button>
          <button
            type="button"
            onClick={close}
            className="px-4 py-1.5 rounded-[2px] bg-[var(--active-bg)] text-[var(--active-fg)] text-[12.5px] font-semibold cursor-pointer spatial-transition hover:opacity-90"
          >
            Start exploring
          </button>
        </div>
      </section>
    </div>
  );
}

function Step(props: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="flex gap-3">
      <span className="w-5 h-5 rounded-[2px] border border-[var(--accent-brass)] text-[var(--accent-brass)] font-mono-num text-[11px] font-semibold flex items-center justify-center shrink-0 mt-0.5">
        {props.n}
      </span>
      <div className="min-w-0">
        <div className="font-semibold text-[var(--ink-primary)]">{props.title}</div>
        <div>{props.children}</div>
      </div>
    </li>
  );
}
