import {
  CircleHelp,
  Download,
  Moon,
  Plus,
  RadioTower,
  SlidersHorizontal,
  Sun,
  Waypoints,
} from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { SegmentedControl } from './ui/Controls';

/**
 * Precision Cartographic Command Bar & Bottom Atlas Console.
 * Uses plain everyday labels while giving the simulator distinctive instrument craft.
 */
export function FloatingHud() {
  const appMode = useSimStore((s) => s.appMode);
  const uiTheme = useSimStore((s) => s.uiTheme);
  const inspectorPanel = useSimStore((s) => s.inspectorPanel);
  const placementMode = useSimStore((s) => s.placementMode);
  const backhaulOpen = useSimStore((s) => s.backhaulOpen);
  const helpOpen = useSimStore((s) => s.helpOpen);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const activeCameraPresetId = useSimStore((s) => s.activeCameraPresetId);
  const towerCount = useSimStore((s) => s.proposedTowers.length);

  const setAppMode = useSimStore((s) => s.setAppMode);
  const toggleUiTheme = useSimStore((s) => s.toggleUiTheme);
  const setInspectorPanel = useSimStore((s) => s.setInspectorPanel);
  const setPlacementMode = useSimStore((s) => s.setPlacementMode);
  const setBackhaulOpen = useSimStore((s) => s.setBackhaulOpen);
  const setHelpOpen = useSimStore((s) => s.setHelpOpen);
  const setComparisonMode = useSimStore((s) => s.setComparisonMode);
  const flyToPreset = useSimStore((s) => s.flyToPreset);
  const setExportOpen = useSimStore((s) => s.setExportOpen);

  const isPresent = appMode === 'lgu';

  return (
    <>
      {/* TOP INSTRUMENT BAR */}
      <header className="no-print pointer-events-none fixed top-3.5 left-4 right-4 z-30 flex items-center justify-between gap-3">
        <div className="pointer-events-auto instrument-surface px-3 py-1.5 flex items-center gap-3 shrink-0">
          <div className="flex items-center gap-2.5">
            <SpireMark />
            <div className="flex items-baseline gap-2">
              <span className="text-[15.5px] font-bold tracking-[-0.03em] text-[var(--ink-primary)] whitespace-nowrap">
                Burias RF
              </span>
              <span className="hidden sm:inline text-[12px] text-[var(--ink-muted)] whitespace-nowrap">
                Signal Atlas
              </span>
            </div>
          </div>

          <div className="h-4 w-px bg-[var(--glass-border-strong)]" />

          <SegmentedControl
            ariaLabel="Edit or present"
            size="xs"
            value={isPresent ? 'present' : 'plan'}
            onChange={(v) => setAppMode(v === 'present' ? 'lgu' : 'engineer')}
            options={[
              { value: 'plan', label: 'Edit' },
              { value: 'present', label: 'Present' },
            ]}
          />

          <button
            type="button"
            onClick={toggleUiTheme}
            title={uiTheme === 'dark' ? 'Switch to light chart (good for projectors)' : 'Switch to dark chart'}
            aria-label="Switch light or dark theme"
            className="p-1.5 rounded-[2px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition"
          >
            {uiTheme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>

        <nav aria-label="Main actions" className="pointer-events-auto shrink-0">
          <div className="instrument-surface p-1 flex items-center gap-1">
            {!isPresent && (
              <>
                <CommandButton
                  icon={<RadioTower className="w-3.5 h-3.5" />}
                  label={`Towers (${towerCount})`}
                  title="Open tower settings to edit height, design, band, and antennas"
                  active={inspectorPanel === 'tower'}
                  onClick={() => setInspectorPanel(inspectorPanel === 'tower' ? 'none' : 'tower')}
                />
                <CommandButton
                  icon={<Plus className="w-3.5 h-3.5" />}
                  label="Add tower"
                  title="Add a new tower, then click on the map to place it (shortcut: 1)"
                  active={placementMode}
                  primary
                  onClick={() => setPlacementMode(!placementMode)}
                />
                <CommandButton
                  icon={<Waypoints className="w-3.5 h-3.5" />}
                  label="Internet link"
                  title="Check how a tower connects back to the mainland network (shortcut: 2)"
                  active={backhaulOpen}
                  onClick={() => setBackhaulOpen(!backhaulOpen)}
                />
                <CommandButton
                  icon={<SlidersHorizontal className="w-3.5 h-3.5" />}
                  label="Map settings"
                  title="Weather, map style, contours and existing towers"
                  active={inspectorPanel === 'layers'}
                  onClick={() => setInspectorPanel(inspectorPanel === 'layers' ? 'none' : 'layers')}
                />
                <div className="h-4 w-px bg-[var(--glass-border-strong)] mx-0.5" />
              </>
            )}
            <CommandButton
              icon={<CircleHelp className="w-3.5 h-3.5" />}
              label="Help"
              title="What am I looking at?"
              active={helpOpen}
              onClick={() => setHelpOpen(!helpOpen)}
            />
            <button
              type="button"
              onClick={() => setExportOpen(true)}
              title="Save a picture or a summary report"
              aria-label="Export picture or report"
              className="p-1.5 rounded-[2px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer spatial-transition"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
          </div>
        </nav>
      </header>

      {/* BOTTOM CONSOLE DOCK: what to show + where to look */}
      <div className="no-print fixed bottom-4 left-1/2 -translate-x-1/2 z-30 max-w-[calc(100vw-32px)]">
        <div className="instrument-surface px-2.5 py-1.5 flex items-center gap-2.5 flex-wrap justify-center">
          <span className="text-[12px] text-[var(--ink-muted)] hidden md:inline">Show</span>
          <SegmentedControl
            ariaLabel="Show today's signal or with the new towers"
            size="xs"
            value={comparisonMode}
            onChange={(v) => setComparisonMode(v)}
            options={[
              { value: 'before', label: 'Today' },
              { value: 'after', label: 'With new towers' },
              { value: 'split', label: 'Side by side' },
            ]}
          />

          {!isPresent && (
            <>
              <div className="h-4 w-px bg-[var(--glass-border-strong)]" />
              <span className="text-[12px] text-[var(--ink-muted)] hidden md:inline">Go to</span>
              <SegmentedControl
                ariaLabel="Jump the camera to an area"
                size="xs"
                value={
                  activeCameraPresetId === 'burias-claveria' || activeCameraPresetId === 'regional-300km'
                    ? activeCameraPresetId
                    : 'san-pascual'
                }
                onChange={(id) => flyToPreset(id)}
                options={[
                  { value: 'san-pascual', label: 'San Pascual' },
                  { value: 'burias-claveria', label: 'Whole island' },
                  { value: 'regional-300km', label: 'Region' },
                ]}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function SpireMark() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M10 2.5L13.5 17.5H6.5L10 2.5Z"
        stroke="var(--tower-accent)"
        strokeWidth="1.5"
        strokeLinejoin="miter"
      />
      <path d="M8.1 11.5H11.9" stroke="var(--accent-brass)" strokeWidth="1.4" />
      <circle cx="10" cy="3" r="1.6" fill="var(--accent-brass)" />
      <path
        d="M5.5 5.8C4.3 7.1 4.3 9.1 5.5 10.4M14.5 5.8C15.7 7.1 15.7 9.1 14.5 10.4"
        stroke="var(--tower-accent)"
        strokeWidth="1.2"
        strokeLinecap="square"
        opacity="0.72"
      />
    </svg>
  );
}

function CommandButton(props: {
  icon: React.ReactNode;
  label: string;
  title: string;
  active: boolean;
  primary?: boolean;
  onClick: () => void;
}) {
  const { icon, label, title, active, primary, onClick } = props;
  const base =
    'px-2.5 py-1.5 rounded-[2px] text-[12px] font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer spatial-transition';
  const look = active
    ? 'bg-[var(--active-bg)] text-[var(--active-fg)]'
    : primary
    ? 'border border-[var(--accent-brass)] bg-[var(--accent-brass-soft)] text-[var(--ink-primary)] hover:bg-[var(--active-bg)] hover:text-[var(--active-fg)]'
    : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)]';
  return (
    <button type="button" aria-pressed={active} title={title} onClick={onClick} className={`${base} ${look}`}>
      {icon}
      <span>{label}</span>
    </button>
  );
}
