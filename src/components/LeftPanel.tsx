import { useRef, useState } from 'react';
import {
  Compass,
  Copy,
  Crosshair,
  Eye,
  EyeOff,
  Plus,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { RF_BAND_PRESETS } from '../data/presets';
import { parseTowerImportFile } from '../map/towerImporter';
import { getSignalResolutionProfile } from '../rf/gpuSolver';
import type { QualityChoice } from '../perf/quality';
import { useQualityStore } from '../perf/useQualityStore';
import { useSimStore, type BasemapStyle } from '../store/useSimStore';
import type {
  CarrierName,
  FoliagePresetId,
  PropagationModelId,
  ProposedTower,
  RadioTech,
  RainConditionId,
  SectorPresetType,
  SignalResolutionPreset,
  TowerStructureType,
} from '../types/rf';
import { describeFeed, FEED_STATUS, shortTowerName } from '../ui/feedText';
import { isTouch } from '../ui/phoneLayout';
import { describeBusyHour, describeService } from '../ui/servedText';
import {
  AccordionSection,
  GlassSelect,
  HairlineSlider,
  SegmentedControl,
  ToggleRow,
} from './ui/Controls';
import { useSheet } from './ui/Sheet';

const fieldLabel = 'text-[12.5px] font-medium text-[var(--ink-primary)]';
const hintText = 'text-[11px] text-[var(--ink-muted)] leading-snug';

const PICTURE_QUALITY_HINTS: Record<QualityChoice, string> = {
  auto: 'Picked to suit this device. It lowers itself if the map starts to stutter.',
  smooth: 'A simpler picture that moves more easily and saves battery.',
  sharp: 'The finest picture. Older computers and phones may stutter.',
};

function PictureQualityControl() {
  const choice = useQualityStore((s) => s.choice);
  const setChoice = useQualityStore((s) => s.setChoice);
  return (
    <div className="space-y-1.5">
      <div className={fieldLabel}>Picture quality</div>
      <SegmentedControl<QualityChoice>
        ariaLabel="Picture quality"
        size="xs"
        fullWidth
        value={choice}
        onChange={setChoice}
        options={[
          { value: 'auto', label: 'Auto' },
          { value: 'smooth', label: 'Smooth' },
          { value: 'sharp', label: 'Sharp' },
        ]}
      />
      <p className={hintText}>
        {PICTURE_QUALITY_HINTS[choice]} The signal results are the same either way.
      </p>
    </div>
  );
}

/**
 * Left instrument drawer:
 *  - "tower": edit the selected futuristic spire (design, height, signal type, antennas; engineering collapsed)
 *  - "layers": map settings (weather, tree cover, relief style, elevation contours, existing towers)
 */
export function LeftPanel() {
  const [importStatus, setImportStatus] = useState<string | null>(null);
  const showFeedLinks = useSimStore((s) => s.showFeedLinks);
  const setShowFeedLinks = useSimStore((s) => s.setShowFeedLinks);
  const showWeather = useSimStore((s) => s.showWeather);
  const setShowWeather = useSimStore((s) => s.setShowWeather);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const inspectorPanel = useSimStore((s) => s.inspectorPanel);
  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const selectedTowerId = useSimStore((s) => s.selectedTowerId);
  const rfEnv = useSimStore((s) => s.rfEnv);
  const existingTowers = useSimStore((s) => s.existingTowers);
  const importedTowers = useSimStore((s) => s.importedTowers);
  const existingFilters = useSimStore((s) => s.existingFilters);
  const towerDatasetMeta = useSimStore((s) => s.towerDatasetMeta);
  const onBurias = existingTowers.filter((t) => t.id.startsWith('burias-')).length;

  const selectTower = useSimStore((s) => s.selectTower);
  const startPreciseMove = useSimStore((s) => s.startPreciseMove);
  const updateTower = useSimStore((s) => s.updateTower);
  const duplicateTower = useSimStore((s) => s.duplicateTower);
  const deleteTower = useSimStore((s) => s.deleteTower);
  const applyBandPreset = useSimStore((s) => s.applyBandPreset);
  const applySectorPreset = useSimStore((s) => s.applySectorPreset);
  const addSector = useSimStore((s) => s.addSector);
  const updateSector = useSimStore((s) => s.updateSector);
  const removeSector = useSimStore((s) => s.removeSector);
  const setPlacementMode = useSimStore((s) => s.setPlacementMode);
  const setRfEnv = useSimStore((s) => s.setRfEnv);
  const setExistingFilters = useSimStore((s) => s.setExistingFilters);
  const toggleCarrierFilter = useSimStore((s) => s.toggleCarrierFilter);
  const toggleRadioFilter = useSimStore((s) => s.toggleRadioFilter);
  const toggleVerificationFilter = useSimStore((s) => s.toggleVerificationFilter);
  const addImportedTowers = useSimStore((s) => s.addImportedTowers);
  const clearImportedTowers = useSimStore((s) => s.clearImportedTowers);
  const flyToCoords = useSimStore((s) => s.flyToCoords);
  const flyToEyeLevelTower = useSimStore((s) => s.flyToEyeLevelTower);
  const basemapStyle = useSimStore((s) => s.basemapStyle);
  const setBasemapStyle = useSimStore((s) => s.setBasemapStyle);

  const { sheet, handle } = useSheet<HTMLElement>(() => selectTower(null));

  if (inspectorPanel === 'none') return null;

  const selectedTower =
    proposedTowers.find((t) => t.id === selectedTowerId) ?? proposedTowers[0] ?? null;

  const txWatts = selectedTower
    ? Math.pow(10, (selectedTower.txPowerDbm - 30) / 10)
    : 0;

  const currentSectorPreset: SectorPresetType | '' = (() => {
    if (!selectedTower) return '';
    const n = selectedTower.sectors.length;
    if (n === 1 && selectedTower.sectors[0].horizontalBeamwidthDeg >= 350) return 'omni';
    if (n === 3) return 'macro-3x120';
    if (n === 4) return 'highcap-4x90';
    if (n === 1 && selectedTower.sectors[0].horizontalBeamwidthDeg <= 65) return 'narrow-60';
    return '';
  })();

  const handleImportFile = async (file: File) => {
    try {
      const text = await file.text();
      const parsed = parseTowerImportFile(file.name, text);
      if (parsed.length === 0) {
        setImportStatus(`No valid coordinates found in ${file.name}.`);
        return;
      }
      addImportedTowers(parsed);
      setImportStatus(`Added ${parsed.length} tower(s) from ${file.name}.`);
      flyToCoords(parsed[0].lng, parsed[0].lat, 11.5, 45);
    } catch (err) {
      setImportStatus(`Import error: ${err instanceof Error ? err.message : 'Invalid file'}`);
    }
  };

  const bandHint: Record<string, string> = {
    'lte-b28-700': 'Reaches farthest and through trees. Best for rural areas.',
    'lte-b3-1800': 'Same equipment as the towers already in San Pascual (default).',
    'nr-n78-3500': 'Fastest data, but short reach. Best in town centres.',
  };

  const layoutHint: Record<string, string> = {
    omni: 'One antenna covering every direction equally.',
    'macro-3x120': 'Three directional blades, each covering a third of the circle.',
    'highcap-4x90': 'Four directional blades for busier areas.',
    'narrow-60': 'One focused blade aimed in a single direction.',
  };

  const rainOptions = [
    { value: 'clear' as RainConditionId, label: 'Clear' },
    { value: 'shower' as RainConditionId, label: 'Rain' },
    { value: 'monsoon' as RainConditionId, label: 'Monsoon' },
    { value: 'typhoon' as RainConditionId, label: 'Typhoon' },
  ];
  const setRain = (cond: RainConditionId) => {
    const rate = cond === 'clear' ? 0 : cond === 'shower' ? 25 : cond === 'monsoon' ? 65 : 120;
    setRfEnv({ rainCondition: cond, customRainRateMmHr: rate });
  };


  return (
    <aside
      {...sheet}
      aria-label={inspectorPanel === 'tower' ? 'Tower settings' : 'Map settings'}
      className="panel-enter panel-sheet no-print fixed top-[70px] left-4 z-25 w-[312px] max-w-[calc(100vw-32px)] max-h-[calc(100dvh-176px)] max-[1330px]:max-h-[calc(100dvh-236px)] min-h-[200px] instrument-surface flex flex-col overflow-hidden"
      style={{ '--enter-x': '-14px' } as React.CSSProperties}
    >
      {/* Header */}
      <div
        {...handle}
        className="sheet-handle px-4 py-2.5 border-b border-[var(--glass-border)] flex items-center justify-between gap-2 shrink-0"
      >
        <span className="text-[13.5px] font-semibold tracking-tight text-[var(--ink-primary)]">
          {inspectorPanel === 'tower' ? 'Tower settings' : 'Map settings'}
        </span>
        <button
          type="button"
          onClick={() => selectTower(null)}
          title="Close (Esc)"
          aria-label="Close panel"
          className="p-1 rounded-[7px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer shrink-0 spatial-transition"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      <div className="overflow-y-auto rf-scroll p-4 space-y-4 text-[12.5px]">
        {inspectorPanel === 'tower' && selectedTower && (
          <>
            {/* Tower picker */}
            {proposedTowers.length > 1 && (
              <div className="flex items-center gap-1 flex-wrap">
                {proposedTowers.map((t) => {
                  const active = selectedTower.id === t.id;
                  return (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => {
                        selectTower(t.id);
                        flyToCoords(t.lng, t.lat, 12.6, 72);
                      }}
                      className={`px-3 py-1 rounded-full text-[12px] font-medium whitespace-nowrap cursor-pointer spatial-transition ${
                        active
                          ? 'border border-[var(--accent-brass)] text-[var(--ink-primary)]'
                          : 'border border-[var(--glass-border)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)]'
                      }`}
                    >
                      {t.name.split('—')[0].trim()}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Name + where it stands */}
            <div className="space-y-1">
              <input
                type="text"
                aria-label="Tower name"
                value={selectedTower.name}
                onChange={(e) => updateTower(selectedTower.id, { name: e.target.value })}
                className="w-full bg-transparent text-[14px] font-semibold text-[var(--ink-primary)] border-b border-[var(--glass-border)] hover:border-[var(--glass-border-strong)] focus:border-[var(--accent-brass)] focus:outline-none pb-1"
              />
              <p className={hintText}>
                Ground elevation{' '}
                <span className="font-mono-num text-[var(--ink-secondary)]">
                  {selectedTower.groundElevationM} m
                </span>{' '}
                above sea level.{' '}
                {isTouch() ? 'To move it, hold its label on the map, then drag.' : 'Drag its pin on the map to relocate.'}
              </p>
              {isTouch() && (
                <button
                  type="button"
                  onClick={() => startPreciseMove(selectedTower.id)}
                  className="mt-1 w-full py-1.5 px-2.5 rounded-[7px] border border-[var(--glass-border-strong)] bg-[var(--glass-surface)] text-[12px] font-medium text-[var(--ink-primary)] inline-flex items-center justify-center gap-1.5 spatial-transition"
                >
                  <Crosshair className="w-3.5 h-3.5 text-[var(--accent-brass)]" />
                  Move it to an exact spot
                </button>
              )}
              <button
                type="button"
                onClick={() => flyToEyeLevelTower(selectedTower.id)}
                className="mt-1 w-full py-1.5 px-2.5 rounded-[7px] border border-[var(--glass-border-strong)] bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] hover:border-[var(--accent-brass)] text-[12px] font-medium text-[var(--ink-primary)] inline-flex items-center justify-center gap-1.5 cursor-pointer spatial-transition"
              >
                <Compass className="w-3.5 h-3.5 text-[var(--accent-brass)]" />
                See this tower at eye level
              </button>
            </div>

            <FeedSummary towerId={selectedTower.id} name={selectedTower.name} />
            <ServiceSummary tower={selectedTower} />

            {/* Tower design */}
            <div className="space-y-1.5">
              <div className={fieldLabel}>Tower design</div>
              <SegmentedControl<TowerStructureType>
                ariaLabel="Tower design"
                size="xs"
                fullWidth
                value={selectedTower.structureType}
                onChange={(v) => updateTower(selectedTower.id, { structureType: v })}
                options={[
                  { value: 'lattice', label: 'Lattice' },
                  { value: 'monopole', label: 'Monopole' },
                  { value: 'guyed', label: 'Guyed mast' },
                ]}
              />
            </div>

            {/* Height */}
            <div className="space-y-1">
              <HairlineSlider
                label="Tower height"
                value={selectedTower.heightAglM}
                min={15}
                max={80}
                step={1}
                unit="m"
                onChange={(v) => updateTower(selectedTower.id, { heightAglM: v })}
              />
              <p className={hintText}>Taller towers see over more ridges and reach farther.</p>
            </div>

            {/* Band */}
            <div className="space-y-1.5">
              <div className={fieldLabel}>Signal type</div>
              <SegmentedControl
                ariaLabel="Signal type"
                size="xs"
                fullWidth
                value={
                  selectedTower.bandId === 'lte-b28-700' ||
                  selectedTower.bandId === 'lte-b3-1800' ||
                  selectedTower.bandId === 'nr-n78-3500'
                    ? selectedTower.bandId
                    : 'other'
                }
                onChange={(v) => {
                  if (v !== 'other') applyBandPreset(selectedTower.id, v);
                }}
                options={[
                  { value: 'lte-b28-700', label: 'Long range' },
                  { value: 'lte-b3-1800', label: 'Balanced' },
                  { value: 'nr-n78-3500', label: 'Fast 5G' },
                ]}
              />
              <p className={hintText}>
                <span className="font-mono-num">{selectedTower.frequencyMHz} MHz</span> ·{' '}
                {bandHint[selectedTower.bandId] ?? 'Custom band (see engineering details).'}
              </p>
            </div>

            {/* Antenna layout */}
            <div className="space-y-1.5">
              <div className={fieldLabel}>Antennas</div>
              <SegmentedControl<SectorPresetType>
                ariaLabel="Antenna layout"
                size="xs"
                fullWidth
                value={(currentSectorPreset || 'macro-3x120') as SectorPresetType}
                onChange={(p) => applySectorPreset(selectedTower.id, p)}
                options={[
                  { value: 'omni', label: 'All round' },
                  { value: 'macro-3x120', label: '3 ways' },
                  { value: 'highcap-4x90', label: '4 ways' },
                  { value: 'narrow-60', label: '1 way' },
                ]}
              />
              <p className={hintText}>{layoutHint[currentSectorPreset || 'macro-3x120']}</p>
            </div>

            <ToggleRow
              label="Show antenna reach in 3D"
              hint="A shape showing where each antenna points"
              checked={selectedTower.show3DLobes}
              onChange={(v) => updateTower(selectedTower.id, { show3DLobes: v })}
            />

            {/* Actions */}
            <div className="grid grid-cols-3 gap-1.5 pt-1">
              <ActionButton
                onClick={() => updateTower(selectedTower.id, { enabled: !selectedTower.enabled })}
                icon={selectedTower.enabled ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                label={selectedTower.enabled ? 'Switch off' : 'Switch on'}
              />
              <ActionButton
                onClick={() => duplicateTower(selectedTower.id)}
                icon={<Copy className="w-3.5 h-3.5" />}
                label="Copy"
              />
              <ActionButton
                onClick={() => deleteTower(selectedTower.id)}
                icon={<Trash2 className="w-3.5 h-3.5" />}
                label="Remove"
                danger
                disabled={proposedTowers.length <= 1}
              />
            </div>
            <button
              type="button"
              onClick={() => setPlacementMode(true)}
              className="w-full py-2 rounded-[7px] border border-dashed border-[var(--glass-border-strong)] text-[12px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--accent-brass)] hover:bg-[var(--glass-surface-hover)] inline-flex items-center justify-center gap-1.5 cursor-pointer spatial-transition"
            >
              <Plus className="w-3.5 h-3.5" /> Add another tower
            </button>

            {/* Engineering detail, collapsed */}
            <AccordionSection title="Engineering details" meta={`${selectedTower.txPowerDbm} dBm`}>
              <div className="font-mono-num text-[11px] text-[var(--ink-muted)]">
                {selectedTower.lat.toFixed(4)}°N, {selectedTower.lng.toFixed(4)}°E · tip{' '}
                {selectedTower.groundElevationM + selectedTower.heightAglM} m AMSL
              </div>

              <GlassSelect
                label="Exact band"
                value={selectedTower.bandId}
                onChange={(id) => applyBandPreset(selectedTower.id, id)}
                options={RF_BAND_PRESETS.map((b) => ({
                  value: b.id,
                  label: b.label,
                  meta: `${b.frequencyMHz} MHz · ${b.defaultTxPowerDbm} dBm`,
                }))}
              />

              <HairlineSlider
                label="Transmit power"
                value={selectedTower.txPowerDbm}
                min={20}
                max={52}
                unit="dBm"
                secondaryValue={txWatts >= 1 ? `${txWatts.toFixed(0)}W` : `${(txWatts * 1000).toFixed(0)}mW`}
                onChange={(v) => updateTower(selectedTower.id, { txPowerDbm: v })}
              />
              <HairlineSlider
                label="Feeder loss"
                value={selectedTower.feederLossDb}
                min={0}
                max={6}
                step={0.5}
                decimals={1}
                unit="dB"
                onChange={(v) => updateTower(selectedTower.id, { feederLossDb: v })}
              />
              <HairlineSlider
                label="Shadow & body margin"
                value={selectedTower.fadeMarginDb}
                min={0}
                max={18}
                step={1}
                unit="dB"
                onChange={(v) => updateTower(selectedTower.id, { fadeMarginDb: v })}
              />
              <HairlineSlider
                label="Receiver threshold"
                value={selectedTower.rxSensitivityDbm}
                min={-122}
                max={-85}
                unit="dBm"
                onChange={(v) => updateTower(selectedTower.id, { rxSensitivityDbm: v })}
              />

              <div className="flex items-center justify-between pt-1">
                <span className="text-[12px] font-medium text-[var(--ink-primary)]">
                  Antenna directions ({selectedTower.sectors.length})
                </span>
                <button
                  type="button"
                  onClick={() => addSector(selectedTower.id)}
                  className="text-[11.5px] text-[var(--accent-brass)] hover:underline cursor-pointer"
                >
                  + Add antenna
                </button>
              </div>
              <div className="divide-y divide-[var(--glass-border)] border-t border-[var(--glass-border)]">
                {selectedTower.sectors.map((sec, idx) => (
                  <div key={sec.id} className="py-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[12px] font-medium text-[var(--ink-primary)] truncate">
                        {idx + 1}. {sec.label}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <span className="font-mono-num text-[10.5px] text-[var(--ink-muted)]">
                          {sec.gainDbi.toFixed(0)} dBi
                        </span>
                        {selectedTower.sectors.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeSector(selectedTower.id, sec.id)}
                            aria-label={`Remove antenna ${idx + 1}`}
                            className="text-[var(--ink-muted)] hover:text-rose-400 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>
                    <HairlineSlider
                      label="Points toward (compass)"
                      value={sec.azimuthDeg}
                      min={0}
                      max={359}
                      unit="°"
                      onChange={(v) => updateSector(selectedTower.id, sec.id, { azimuthDeg: v })}
                    />
                    <HairlineSlider
                      label="Tilt down"
                      value={sec.mechanicalTiltDeg + sec.electricalTiltDeg}
                      min={0}
                      max={18}
                      step={0.5}
                      decimals={1}
                      unit="°"
                      onChange={(v) =>
                        updateSector(selectedTower.id, sec.id, {
                          mechanicalTiltDeg: Math.min(4, v * 0.4),
                          electricalTiltDeg: Math.max(0, v - Math.min(4, v * 0.4)),
                        })
                      }
                    />
                  </div>
                ))}
              </div>

              {selectedTower.typhoonExposureNote && (
                <p className={hintText}>Typhoon note: {selectedTower.typhoonExposureNote}</p>
              )}
            </AccordionSection>
          </>
        )}

        {inspectorPanel === 'layers' && (
          <>
            <div className="space-y-1.5">
              <div className={fieldLabel}>Weather</div>
              <SegmentedControl<RainConditionId>
                ariaLabel="Weather"
                size="xs"
                fullWidth
                value={rfEnv.rainCondition}
                onChange={setRain}
                options={rainOptions}
              />
              <p className={hintText}>Heavy rain weakens signal a little, mostly on fast 5G.</p>
            </div>
            <ToggleRow
              label="Show weather on the map"
              hint="Moving rain, clouds and waves. Turning this off does not change the signal numbers."
              checked={showWeather}
              onChange={setShowWeather}
            />

            <div className="space-y-1.5">
              <div className={fieldLabel}>Tree cover</div>
              <SegmentedControl<FoliagePresetId>
                ariaLabel="Tree cover"
                size="xs"
                fullWidth
                value={rfEnv.foliagePreset}
                onChange={(f) => setRfEnv({ foliagePreset: f })}
                options={[
                  { value: 'open-shore', label: 'Open' },
                  { value: 'mixed-island', label: 'Some trees' },
                  { value: 'dense-coconut', label: 'Dense coconut' },
                ]}
              />
              <p className={hintText}>Coconut groves and forest absorb some of the signal.</p>
            </div>

            <div className="space-y-1.5">
              <div className={fieldLabel}>Map style</div>
              <SegmentedControl<BasemapStyle>
                ariaLabel="Map style"
                size="xs"
                fullWidth
                value={basemapStyle}
                onChange={(v) => setBasemapStyle(v)}
                options={[
                  { value: 'relief', label: 'Terrain' },
                  { value: 'dark-topo', label: 'Night chart' },
                  { value: 'satellite', label: 'Satellite' },
                ]}
              />
            </div>

            <PictureQualityControl />

            <div className="space-y-1.5">
              <div className={fieldLabel}>Signal map detail</div>
              <SegmentedControl<SignalResolutionPreset>
                ariaLabel="Signal map detail"
                size="xs"
                fullWidth
                value={rfEnv.signalResolution ?? 'high'}
                onChange={(res) => setRfEnv({ signalResolution: res })}
                options={[
                  { value: 'standard', label: 'Standard' },
                  { value: 'high', label: 'High' },
                  { value: 'ultra', label: 'Ultra' },
                ]}
              />
              <p className={hintText}>
                Signal is worked out about every{' '}
                {getSignalResolutionProfile(rfEnv.signalResolution).approxCellM} m. Finer detail catches narrow
                ridges but takes longer, and can move the people counts a little.
              </p>
            </div>

            <HairlineSlider
              label="Signal color strength"
              value={Math.round(rfEnv.heatmapOpacity * 100)}
              min={15}
              max={95}
              step={5}
              unit="%"
              onChange={(v) => setRfEnv({ heatmapOpacity: v / 100 })}
            />
            <HairlineSlider
              label="Exaggerate hills"
              value={rfEnv.terrainExaggeration}
              min={1.0}
              max={3.5}
              step={0.1}
              decimals={1}
              unit="×"
              onChange={(v) => setRfEnv({ terrainExaggeration: v })}
            />

            <ToggleRow
              label="Dramatic relief"
              hint="Low sun, long ridge shadows and bare-rock steep slopes, to show how rugged the land is"
              checked={rfEnv.dramaticRelief}
              onChange={(v) => setRfEnv({ dramaticRelief: v })}
            />
            <ToggleRow
              label="Barangay boundaries"
              hint="Clear borders for all 44 barangays and the San Pascual / Claveria line"
              checked={rfEnv.showBarangayBoundaries ?? true}
              onChange={(v) => setRfEnv({ showBarangayBoundaries: v })}
            />
            <ToggleRow
              label="Roads & tracks"
              hint="Island highways, town streets and rural paths (OpenStreetMap)"
              checked={rfEnv.showRoads ?? true}
              onChange={(v) => setRfEnv({ showRoads: v })}
            />
            <ToggleRow
              label="Topographic contour lines"
              hint="25 m ridges and 100 m index elevation lines"
              checked={rfEnv.showContours}
              onChange={(v) => setRfEnv({ showContours: v })}
            />
            <ToggleRow
              label="Show signal sources"
              hint="Beams from the mainland to each tower"
              checked={showFeedLinks}
              onChange={setShowFeedLinks}
            />
            <ToggleRow
              label="Show existing towers"
              hint={`${existingTowers.length + importedTowers.length} known towers within 300 km. Many are missing.`}
              checked={existingFilters.showLayer}
              onChange={(v) => setExistingFilters({ showLayer: v })}
            />
            <ToggleRow
              label="Distance circles"
              hint="25, 50, 100 and 300 km from San Pascual"
              checked={existingFilters.showDistanceRings}
              onChange={(v) => setExistingFilters({ showDistanceRings: v })}
            />

            <AccordionSection title="Existing tower data" meta={`${existingTowers.length + importedTowers.length} towers`}>
              <p className={hintText}>
                {onBurias} on Burias, which the signal prediction uses. The other {existingTowers.length - onBurias} were
                mapped by OpenStreetMap volunteers (as of {towerDatasetMeta?.snapshotDate ?? '…'}) and are only shown.
                Many towers have not been mapped yet and some of these may be other masts, so this is not a full count. If
                you have a better list, add it below.
              </p>
              <div className="flex flex-wrap gap-1">
                {(['Globe', 'Smart', 'DITO', 'Custom'] as CarrierName[]).map((c) => (
                  <FilterChip
                    key={c}
                    active={existingFilters.carriers[c]}
                    onClick={() => toggleCarrierFilter(c)}
                    label={c === 'Custom' ? 'Operator not known' : c}
                  />
                ))}
              </div>
              <div className="flex flex-wrap gap-1">
                {importedTowers.length > 0 &&
                  (['2G', '3G', '4G LTE', '5G NR'] as RadioTech[]).map((r) => (
                    <FilterChip key={r} active={existingFilters.radios[r]} onClick={() => toggleRadioFilter(r)} label={r} />
                  ))}
                <FilterChip
                  active={existingFilters.verification.estimated}
                  onClick={() => toggleVerificationFilter('estimated')}
                  label="Mapped by volunteers"
                />
                <FilterChip
                  active={existingFilters.verification.verified}
                  onClick={() => toggleVerificationFilter('verified')}
                  label="Confirmed or added"
                />
              </div>

              <div
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const f = e.dataTransfer.files[0];
                  if (f) handleImportFile(f);
                }}
                onClick={() => fileInputRef.current?.click()}
                className="p-2.5 rounded-[7px] border border-dashed border-[var(--glass-border-strong)] bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] hover:border-[var(--accent-brass)] text-center cursor-pointer spatial-transition"
              >
                <Upload className="w-3.5 h-3.5 text-[var(--ink-secondary)] mx-auto mb-1" />
                <div className="text-[12px] font-medium text-[var(--ink-primary)]">Add a tower list</div>
                <div className={hintText}>CSV, KML or GeoJSON file</div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".csv,.kml,.geojson,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleImportFile(f);
                  }}
                />
              </div>
              {importStatus && <div className="text-[11px] text-[var(--ink-secondary)]">{importStatus}</div>}
              {importedTowers.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    clearImportedTowers();
                    setImportStatus('Removed the added towers.');
                  }}
                  className="text-[11px] text-rose-400 hover:underline cursor-pointer"
                >
                  Remove {importedTowers.length} added tower(s)
                </button>
              )}
            </AccordionSection>

            <AccordionSection title="Prediction model (technical)">
              <GlassSelect<PropagationModelId>
                label="Path loss model"
                value={rfEnv.model}
                onChange={(m) => setRfEnv({ model: m })}
                options={[
                  { value: 'terrain-empirical', label: 'Terrain-aware (Hata + hills)', meta: 'Recommended: field-calibrated loss plus terrain blocking' },
                  { value: 'fspl', label: 'FSPL + Diffraction', meta: 'Free-space baseline' },
                  { value: 'hata-rural', label: 'Okumura-Hata Rural', meta: '150–1500 MHz open island' },
                  { value: 'cost231-hata', label: 'COST-231 Hata', meta: 'Mid-band rural extension' },
                ]}
              />
              <ToggleRow
                label="Hills block signal"
                hint="Knife-edge diffraction (ITU-R P.526)"
                checked={rfEnv.diffractionEnabled}
                onChange={(v) => setRfEnv({ diffractionEnabled: v })}
              />
              <ToggleRow
                label="Signal carries well over water"
                hint="Burias Pass / Ragay Gulf"
                checked={rfEnv.overWaterBonus}
                onChange={(v) => setRfEnv({ overWaterBonus: v })}
              />
              <ToggleRow
                label="Add up overlapping towers"
                hint={rfEnv.combineMode === 'sum-mw' ? 'Linear mW power sum' : 'Off: strongest tower only'}
                checked={rfEnv.combineMode === 'sum-mw'}
                onChange={(v) => setRfEnv({ combineMode: v ? 'sum-mw' : 'max-rsrp' })}
              />
              <HairlineSlider
                label="Refraction k-factor"
                value={rfEnv.earthKFactor}
                min={0.67}
                max={2.2}
                step={0.05}
                decimals={2}
                onChange={(v) => setRfEnv({ earthKFactor: v })}
              />
            </AccordionSection>
          </>
        )}
      </div>
    </aside>
  );
}

/** Who this tower serves, in a sentence or two */
function ServiceSummary({ tower }: { tower: ProposedTower }) {
  const site = useSimStore((s) => s.populationServed?.sites.find((x) => x.siteId === tower.id));
  const feed = useSimStore((s) => s.feedNetwork?.feeds[tower.id]);
  if (!site) return null;
  const busyHour = describeBusyHour(site, tower, feed);
  return (
    <div className="rounded-[9px] bg-[var(--glass-surface)] px-3 py-2.5 space-y-1.5 text-[12px] leading-snug text-[var(--ink-secondary)]">
      <p>{describeService(site, shortTowerName(tower.name))}</p>
      {busyHour && <p>{busyHour}</p>}
    </div>
  );
}

/** Where this tower gets its signal from, in a sentence */
function FeedSummary({ towerId, name }: { towerId: string; name: string }) {
  const feed = useSimStore((s) => s.feedNetwork?.feeds[towerId]);
  const setBackhaulOpen = useSimStore((s) => s.setBackhaulOpen);
  if (!feed) return null;
  const status = FEED_STATUS[feed.status];
  return (
    <div className="rounded-[9px] bg-[var(--glass-surface)] px-3 py-2.5">
      <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--ink-primary)]">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ background: status.color }} />
        {status.label}
      </div>
      <p className="mt-1 text-[12px] leading-snug text-[var(--ink-secondary)]">
        {describeFeed(feed, shortTowerName(name))}
      </p>
      <button
        type="button"
        onClick={() => setBackhaulOpen(true)}
        className="mt-1.5 text-[12px] font-medium text-[var(--tower-accent)] hover:underline underline-offset-2 cursor-pointer"
      >
        See the path
      </button>
    </div>
  );
}

function ActionButton(props: {
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
  danger?: boolean;
  disabled?: boolean;
}) {
  const { onClick, icon, label, danger, disabled } = props;
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? 'At least one proposed tower is needed' : undefined}
      className={`py-1.5 rounded-[7px] border border-[var(--glass-border)] bg-[var(--glass-surface)] text-[11.5px] inline-flex items-center justify-center gap-1.5 spatial-transition ${
        disabled
          ? 'opacity-40 cursor-not-allowed text-[var(--ink-muted)]'
          : `cursor-pointer hover:bg-[var(--glass-surface-hover)] ${
              danger
                ? 'text-[var(--ink-secondary)] hover:text-rose-400 hover:border-rose-400/50'
                : 'text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] hover:border-[var(--glass-border-strong)]'
            }`
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function FilterChip(props: { active: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      aria-pressed={props.active}
      className={`px-2 py-0.5 rounded-[7px] text-[11px] border cursor-pointer spatial-transition ${
        props.active
          ? 'bg-[var(--active-soft-bg)] border-[var(--accent-brass)] text-[var(--ink-primary)]'
          : 'border-[var(--glass-border)] text-[var(--ink-muted)]'
      }`}
    >
      {props.label}
    </button>
  );
}
