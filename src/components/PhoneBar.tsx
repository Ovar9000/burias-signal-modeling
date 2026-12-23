import { useEffect, useRef, useState } from 'react';
import { Eye, Map as MapIcon, Plus, RadioTower, SlidersHorizontal, Waypoints, X } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { VIEWS } from '../ui/views';
import { SegmentedControl } from './ui/Controls';

/** The main actions on a phone: one labelled bar within reach of the thumb. */
export function PhoneBar() {
  const inspectorPanel = useSimStore((s) => s.inspectorPanel);
  const placementMode = useSimStore((s) => s.placementMode);
  const backhaulOpen = useSimStore((s) => s.backhaulOpen);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const activeCameraPresetId = useSimStore((s) => s.activeCameraPresetId);
  const setInspectorPanel = useSimStore((s) => s.setInspectorPanel);
  const setPlacementMode = useSimStore((s) => s.setPlacementMode);
  const setBackhaulOpen = useSimStore((s) => s.setBackhaulOpen);
  const setComparisonMode = useSimStore((s) => s.setComparisonMode);
  const flyToPreset = useSimStore((s) => s.flyToPreset);
  const flyToNextEyeLevel = useSimStore((s) => s.flyToNextEyeLevel);

  const [viewsOpen, setViewsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!viewsOpen) return;
    const onElsewhere = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setViewsOpen(false);
    };
    document.addEventListener('pointerdown', onElsewhere, true);
    return () => document.removeEventListener('pointerdown', onElsewhere, true);
  }, [viewsOpen]);

  const sheetOpen = inspectorPanel !== 'none' || backhaulOpen;
  /** Opening one thing puts the others away: there is only room for one. */
  const only = (open: () => void) => () => {
    setViewsOpen(false);
    if (placementMode) setPlacementMode(false);
    open();
  };

  return (
    <div
      ref={rootRef}
      className="no-print phone-bar pointer-events-none fixed z-30 hidden phone:flex short:flex flex-col short:flex-row short:items-end gap-2"
    >
      {viewsOpen && (
        <div
          role="group"
          aria-label="Move the view"
          className="pointer-events-auto instrument-surface-strong panel-enter p-1.5 grid grid-cols-2 gap-1 short:absolute short:right-0 short:bottom-[calc(100%+8px)] short:w-[320px]"
          style={{ '--enter-y': '10px' } as React.CSSProperties}
        >
          {VIEWS.map((v) => {
            const active =
              v.id === 'eye-level' ? activeCameraPresetId.startsWith('eye-level') : activeCameraPresetId === v.id;
            return (
              <button
                key={v.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (v.id === 'eye-level') flyToNextEyeLevel();
                  else flyToPreset(v.id);
                  setViewsOpen(false);
                }}
                className={`h-12 px-3 rounded-[8px] text-[14px] font-medium inline-flex items-center justify-center gap-2 spatial-transition active:bg-[var(--glass-surface-hover)] ${
                  active
                    ? 'bg-[var(--seg-active-bg)] text-[var(--ink-primary)]'
                    : 'bg-[var(--glass-surface)] text-[var(--ink-secondary)]'
                }`}
              >
                {v.id === 'eye-level' && <Eye aria-hidden="true" className="w-4 h-4 text-[var(--accent-brass)]" />}
                {v.label}
              </button>
            );
          })}
        </div>
      )}

      {!viewsOpen && !sheetOpen && (
        <div className="pointer-events-auto instrument-surface p-[3px] self-start shrink-0">
          <SegmentedControl
            ariaLabel="Show today's signal or with the new towers"
            value={comparisonMode}
            onChange={setComparisonMode}
            options={[
              { value: 'before', label: 'Today' },
              { value: 'after', label: 'With new towers' },
            ]}
          />
        </div>
      )}

      <nav
        aria-label="Main actions"
        className="pointer-events-auto instrument-surface p-1 flex items-stretch gap-0.5 short:flex-1 short:max-w-[440px] short:ml-auto"
      >
        <BarButton
          icon={<RadioTower />}
          label="Towers"
          active={inspectorPanel === 'tower'}
          onClick={only(() => setInspectorPanel(inspectorPanel === 'tower' ? 'none' : 'tower'))}
        />
        <BarButton
          icon={<Waypoints />}
          label="Source"
          name="Signal source"
          active={backhaulOpen}
          onClick={only(() => setBackhaulOpen(!backhaulOpen))}
        />
        <BarButton
          icon={placementMode ? <X /> : <Plus />}
          label={placementMode ? 'Cancel' : 'Add tower'}
          active={placementMode}
          primary
          onClick={() => {
            setViewsOpen(false);
            setPlacementMode(!placementMode);
          }}
        />
        <BarButton
          icon={<MapIcon />}
          label="Views"
          name="Views: move the map to a place"
          active={viewsOpen}
          onClick={() => {
            const open = !viewsOpen;
            if (open) {
              if (backhaulOpen) setBackhaulOpen(false);
              if (inspectorPanel !== 'none') setInspectorPanel('none');
              if (placementMode) setPlacementMode(false);
            }
            setViewsOpen(open);
          }}
        />
        <BarButton
          icon={<SlidersHorizontal />}
          label="Settings"
          name="Map settings"
          active={inspectorPanel === 'layers'}
          onClick={only(() => setInspectorPanel(inspectorPanel === 'layers' ? 'none' : 'layers'))}
        />
      </nav>
    </div>
  );
}

function BarButton(props: {
  icon: React.ReactNode;
  label: string;
  /** Said by screen readers when the label is too short to stand alone; it has to contain the label. */
  name?: string;
  active: boolean;
  primary?: boolean;
  onClick: () => void;
}) {
  const { icon, label, name, active, primary, onClick } = props;
  const look =
    primary && !active
      ? 'bg-[var(--active-bg)] text-[var(--active-fg)]'
      : active
      ? 'bg-[var(--seg-active-bg)] text-[var(--ink-primary)]'
      : 'text-[var(--ink-secondary)] active:bg-[var(--glass-surface-hover)]';
  return (
    <button
      type="button"
      aria-label={name}
      aria-pressed={active}
      onClick={onClick}
      className={`flex-1 min-w-0 h-[52px] rounded-[9px] flex flex-col items-center justify-center gap-1 text-[11px] font-medium leading-none whitespace-nowrap active:scale-[0.97] spatial-transition [&_svg]:w-5 [&_svg]:h-5 ${look}`}
    >
      {icon}
      {label}
    </button>
  );
}
