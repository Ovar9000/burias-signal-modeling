import { X } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { isTouch } from '../ui/phoneLayout';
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
  const touch = isTouch();

  return (
    <div
      className="no-print fixed inset-0 z-40 flex items-center justify-center p-4 bg-black/45 backdrop-blur-[3px]"
      onClick={close}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="help-title"
        onClick={(e) => e.stopPropagation()}
        className="panel-enter instrument-surface-strong w-[500px] max-w-full max-h-[calc(100dvh-32px)] overflow-y-auto rf-scroll p-6 text-[13px] leading-relaxed text-[var(--ink-secondary)]"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="help-title" className="chart-title text-[20px] font-semibold text-[var(--ink-primary)]">
            What you're looking at
          </h2>
          <button
            type="button"
            onClick={close}
            aria-label="Close help"
            className="p-1 rounded-[7px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <p className="mt-2.5">
          This 3D map predicts <strong className="text-[var(--ink-primary)]">mobile phone signal</strong>{' '}
          across Burias Island (San Pascual and Claveria, Masbate) from the shape of the land and the place of each cell tower.
        </p>

        <ol className="mt-4 space-y-3.5">
          <Step n={1} title="The colors show signal strength">
            <div className="mt-1.5 space-y-1">
              {SIGNAL_LEVELS.map((l) => (
                <div key={l.id} className="flex items-center gap-2.5">
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: l.color }} />
                  <span className="text-[var(--ink-primary)] font-medium w-[66px] shrink-0">{l.label}</span>
                  <span className="text-[var(--ink-muted)] text-[12px]">{l.description}</span>
                </div>
              ))}
            </div>
          </Step>
          <Step n={2} title="The tall towers are proposed, not built">
            {touch ? (
              <>
                Tap a tower's label to change its height or radio band. To move it, hold the label until it
                lifts, then drag. For an exact spot, tap the tower and choose <em>Move it to an exact spot</em>. Use{' '}
                <em>Add tower</em> to test another ridge.
              </>
            ) : (
              <>
                Drag any labelled pin to move a tower and watch coverage update live. Click a pin to change
                its height or radio band. Use <em>Add tower</em> at the top to test another ridge.
              </>
            )}
          </Step>
          <Step n={3} title="Moving light shows where the signal comes from">
            Every tower needs a dish beam that traces back to the mainland, with no hill in the way. Open{' '}
            <em>Signal source</em> to follow a tower's path. Dotted beams are likely routes, not confirmed ones.
          </Step>
          <Step n={4} title="Compare before and after">
            Switch between <em>Today</em> and <em>With new towers</em> along the
            bottom bar. The panel on the right shows how many people each tower serves, and the share of
            people in each barangay with usable signal.
          </Step>
          <Step n={5} title="Move smoothly in 3D">
            {touch ? (
              <>
                One finger moves the map. Pinch to zoom, twist two fingers to turn, and slide two fingers up
                or down to tilt. With one thumb: drag the compass to turn and tilt, or tap it to face North.
              </>
            ) : (
              <>
                Drag to pan, or hold <em>Right-click</em>, <em>Middle-click</em>, or <em>Shift+drag</em> to
                orbit and tilt. Scroll to zoom (<em>Shift+scroll</em> tilts), or use the compass &amp;{' '}
                <em>3D</em> controls at the bottom-right. Keyboard: <em>W/A/S/D</em> or arrow keys glide,{' '}
                <em>Q/Z</em> orbit, <em>R/F</em> tilt, <em>T</em> toggles 2D/3D, <em>N</em> faces North, and{' '}
                <em>E</em> jumps to eye level.
              </>
            )}
          </Step>
          <Step n={6} title="See it in bad weather">
            Under <em>Map settings</em>, set <em>Weather</em> to Rain, Monsoon or Typhoon. The rain, clouds and waves
            on the map are an illustration, not a forecast.
          </Step>
        </ol>

        <p className="mt-4 text-[12px] text-[var(--ink-muted)]">
          These are predictions. Check the real signal on site before you build.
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
            className="px-4 py-1.5 rounded-[7px] bg-[var(--active-bg)] text-[var(--active-fg)] text-[12.5px] font-semibold cursor-pointer spatial-transition hover:opacity-90"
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
      <span className="w-6 h-6 rounded-full bg-[var(--glass-surface-hover)] text-[var(--ink-primary)] text-[12px] font-semibold flex items-center justify-center shrink-0 mt-0.5">
        {props.n}
      </span>
      <div className="min-w-0">
        <div className="font-semibold text-[var(--ink-primary)]">{props.title}</div>
        <div>{props.children}</div>
      </div>
    </li>
  );
}
