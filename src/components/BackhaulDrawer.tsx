import { useEffect, useRef, useState } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import { AlertTriangle, CheckCircle2, Compass, X, XCircle } from 'lucide-react';
import { DONOR_SITE_PRESETS } from '../data/presets';
import { BACKHAUL_TRADEOFF_MATRIX } from '../rf/backhaul';
import { useSimStore, type UiTheme } from '../store/useSimStore';
import type { BackhaulLinkAnalysis, BackhaulMode, RainConditionId } from '../types/rf';
import { GlassSelect, HairlineSlider, SegmentedControl } from './ui/Controls';

/**
 * Theme-aware uPlot 2D Elevation Cross-Section Chart
 * Plots Distance (km) vs. Terrain AMSL, Terrain + Earth Bulge, Direct LOS Ray,
 * First Fresnel Zone (F1) Envelope, and 60% F1 Clearance Envelope.
 */
function ElevationProfileChart({
  analysis,
  theme,
}: {
  analysis: BackhaulLinkAnalysis | null;
  theme: UiTheme;
}) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<uPlot | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || !analysis || analysis.samples.length < 3) return;

    const s = analysis.samples;
    const xDist = s.map((p) => p.distanceKm);
    const yTerrain = s.map((p) => p.terrainAmslM);
    const yEffTerrain = s.map((p) => p.effectiveTerrainM);
    const yLos = s.map((p) => p.losHeightM);
    const yF1Low = s.map((p) => p.fresnelLowerM);
    const yF60Low = s.map((p) => p.fresnel60LowerM);
    const yF1High = s.map((p) => p.fresnelUpperM);

    const statusColor =
      analysis.status === 'clear'
        ? '#2ec476'
        : analysis.status === 'marginal'
        ? '#ecc23a'
        : '#c63a42';

    const isLight = theme === 'light';
    const axisColor = isLight ? '#41586a' : '#7896aa';
    const gridColor = isLight ? 'rgba(16,32,46,0.09)' : 'rgba(132,190,218,0.10)';
    const terrainStroke = isLight ? '#41586a' : '#658094';
    const terrainFill = isLight ? 'rgba(65,88,106,0.22)' : 'rgba(56,120,152,0.24)';
    const bulgeStroke = isLight ? '#10202e' : '#b8d0e0';
    const f60Stroke = isLight ? 'rgba(180,83,9,0.72)' : 'rgba(236,192,88,0.72)';
    const f1Stroke = isLight ? 'rgba(16,32,46,0.28)' : 'rgba(56,217,245,0.34)';

    const width = Math.max(360, el.clientWidth);
    const height = 176;

    const opts: uPlot.Options = {
      width,
      height,
      padding: [10, 14, 14, 6],
      cursor: { show: true },
      legend: { show: false },
      scales: {
        x: { time: false },
        y: { auto: true },
      },
      axes: [
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { stroke: gridColor },
          font: '10px "IBM Plex Mono", monospace',
          values: (_u, vals) => vals.map((v) => `${v.toFixed(0)} km`),
        },
        {
          stroke: axisColor,
          grid: { stroke: gridColor, width: 1 },
          ticks: { stroke: gridColor },
          font: '10px "IBM Plex Mono", monospace',
          size: 46,
          values: (_u, vals) => vals.map((v) => `${v.toFixed(0)}m`),
        },
      ],
      series: [
        {},
        {
          label: 'Ground',
          stroke: terrainStroke,
          fill: terrainFill,
          width: 1.4,
        },
        {
          label: "Ground incl. Earth's curve",
          stroke: bulgeStroke,
          width: 1.2,
          dash: [4, 3],
        },
        {
          label: 'Straight line between dishes',
          stroke: statusColor,
          width: 2.2,
        },
        {
          label: 'Space the beam needs',
          stroke: f60Stroke,
          width: 1.1,
          dash: [3, 3],
        },
        {
          label: 'Full beam (lower edge)',
          stroke: f1Stroke,
          width: 1,
        },
        {
          label: 'Full beam (upper edge)',
          stroke: f1Stroke,
          width: 1,
        },
      ],
    };

    if (plotRef.current) {
      plotRef.current.destroy();
      plotRef.current = null;
    }

    const data: uPlot.AlignedData = [
      xDist,
      yTerrain,
      yEffTerrain,
      yLos,
      yF60Low,
      yF1Low,
      yF1High,
    ];
    plotRef.current = new uPlot(opts, data, el);

    const obs = new ResizeObserver(() => {
      if (plotRef.current && el.clientWidth > 200) {
        plotRef.current.setSize({ width: el.clientWidth, height });
      }
    });
    obs.observe(el);

    return () => {
      obs.disconnect();
      plotRef.current?.destroy();
      plotRef.current = null;
    };
  }, [analysis, theme]);

  return (
    <div className="space-y-1.5">
      <div
        ref={wrapRef}
        className="w-full min-h-[180px] rounded-[2px] bg-[var(--glass-surface)] border border-[var(--glass-border)] overflow-hidden pb-1"
      />
      <div className="flex flex-wrap items-center gap-3.5 text-[10px] text-[var(--ink-muted)] px-1">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-[var(--rf-strong)]" /> Straight line between dishes
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-[var(--ink-primary)] opacity-65" /> Space the beam needs (must stay above ground)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-[var(--ink-primary)] opacity-25" /> Full beam width
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-3 h-0.5 bg-[var(--ink-secondary)]" /> Ground, incl. Earth's curve
        </span>
      </div>
    </div>
  );
}

export function BackhaulDrawer() {
  const [selectedHop, setSelectedHop] = useState<'hop1' | 'hop2'>('hop1');

  const appMode = useSimStore((s) => s.appMode);
  const uiTheme = useSimStore((s) => s.uiTheme);
  const open = useSimStore((s) => s.backhaulOpen);
  const backhaul = useSimStore((s) => s.backhaul);
  const primary = useSimStore((s) => s.backhaulAnalysisPrimary);
  const hop2 = useSimStore((s) => s.backhaulAnalysisHop2);
  const proposedTowers = useSimStore((s) => s.proposedTowers);

  const setBackhaulOpen = useSimStore((s) => s.setBackhaulOpen);
  const setBackhaul = useSimStore((s) => s.setBackhaul);
  const selectDonorPreset = useSimStore((s) => s.selectDonorPreset);
  const flyToPreset = useSimStore((s) => s.flyToPreset);

  if (appMode === 'lgu' || !open) return null;

  const isMultiHop = backhaul.mode === 'multi-hop' && !!hop2;
  const activeLink = isMultiHop && selectedHop === 'hop2' ? hop2 : primary;

  const statusMeta = (status: BackhaulLinkAnalysis['status']) => {
    if (status === 'clear')
      return {
        label: 'Link works: clear view between the dishes',
        cls: 'text-[var(--rf-strong)] bg-[var(--glass-surface)] border-[var(--glass-border-strong)]',
        Icon: CheckCircle2,
      };
    if (status === 'marginal')
      return {
        label: 'Link may drop: the ground comes close to the beam',
        cls: 'text-[var(--rf-usable)] bg-[var(--glass-surface)] border-[var(--glass-border-strong)]',
        Icon: AlertTriangle,
      };
    return {
      label: 'Link blocked: a hill is in the way',
      cls: 'text-[var(--rf-dead)] bg-[var(--glass-surface)] border-[var(--glass-border-strong)]',
      Icon: XCircle,
    };
  };

  return (
    <section
      aria-label="Internet link to the mainland"
      className="no-print fixed bottom-[68px] left-1/2 -translate-x-1/2 z-25 w-[min(880px,calc(100vw-32px))] max-h-[54vh] instrument-surface-strong instrument-panel overflow-hidden flex flex-col spatial-transition"
    >
      {/* Header */}
      <div className="px-4 py-2.5 border-b border-[var(--glass-border)] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5">
          <h2 className="text-[12.5px] font-semibold text-[var(--ink-primary)]">
            Internet link to the mainland
          </h2>
          <button
            type="button"
            onClick={() => flyToPreset('burias-pass')}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)] cursor-pointer spatial-transition"
          >
            <Compass className="w-3 h-3" />
            <span>Show on map</span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <SegmentedControl<BackhaulMode>
            ariaLabel="Backhaul mode"
            size="xs"
            value={backhaul.mode}
            onChange={(m) => setBackhaul({ mode: m, useRepeater: m === 'multi-hop' })}
            options={[
              { value: 'ptp-microwave', label: 'Direct dish link' },
              { value: 'multi-hop', label: 'Via a relay' },
              { value: 'leo-fiber-compare', label: 'Compare options' },
            ]}
          />
          <button
            type="button"
            onClick={() => setBackhaulOpen(false)}
            aria-label="Close internet link panel"
            className="p-1 rounded-md text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="p-4 overflow-y-auto rf-scroll text-xs">
        <p className="mb-3 text-[11.5px] text-[var(--ink-secondary)] leading-relaxed">
          {backhaul.mode === 'leo-fiber-compare'
            ? 'Ways to connect the new towers to the internet, with rough costs.'
            : 'Each new tower needs its own connection back to the network. Here a microwave dish on a mainland hilltop beams to a dish on the tower. The beam needs a clear view: no hills in the way.'}
        </p>
        {backhaul.mode === 'leo-fiber-compare' ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead>
                <tr className="border-b border-[var(--glass-border)] text-[var(--ink-muted)]">
                  <th className="py-1.5 pr-3 font-medium">Option</th>
                  <th className="py-1.5 pr-3 font-medium">Latency</th>
                  <th className="py-1.5 pr-3 font-medium">Throughput</th>
                  <th className="py-1.5 pr-3 font-medium">Est. CAPEX</th>
                  <th className="py-1.5 pr-3 font-medium">OPEX / mo</th>
                  <th className="py-1.5 font-medium">Resilience</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-border)] text-[var(--ink-secondary)]">
                {BACKHAUL_TRADEOFF_MATRIX.map((row) => (
                  <tr key={row.option}>
                    <td className="py-2 pr-3 font-medium text-[var(--ink-primary)]">{row.option}</td>
                    <td className="py-2 pr-3 font-mono-num">{row.latencyMs}</td>
                    <td className="py-2 pr-3 font-mono-num">{row.throughput}</td>
                    <td className="py-2 pr-3 font-mono-num">{row.capexPhp}</td>
                    <td className="py-2 pr-3 font-mono-num">{row.opexPhpMonth}</td>
                    <td className="py-2">{row.typhoonResilience}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
            {/* Controls Column */}
            <div className="md:col-span-4 space-y-3">
              <GlassSelect
                label="Mainland hilltop"
                value={backhaul.donor.id}
                onChange={(id) => selectDonorPreset(id)}
                options={DONOR_SITE_PRESETS.map((d) => ({
                  value: d.id,
                  label: d.name,
                  meta: `~${d.approxDistanceFromSanPascualKm} km · ${d.region}`,
                }))}
              />

              <GlassSelect
                label="Tower on Burias"
                value={backhaul.targetTowerId ?? ''}
                onChange={(id) => setBackhaul({ targetTowerId: id })}
                options={proposedTowers.map((t) => ({
                  value: t.id,
                  label: t.name.split('—')[0].trim(),
                  meta: `ground ${t.groundElevationM} m above sea`,
                }))}
              />

              <div className="space-y-1">
                <div className="text-[11px] text-[var(--ink-secondary)]">Radio band</div>
                <SegmentedControl
                  ariaLabel="Backhaul microwave frequency"
                  size="xs"
                  fullWidth
                  value={String(backhaul.frequencyGHz)}
                  onChange={(v) => setBackhaul({ frequencyGHz: Number(v) })}
                  options={[
                    { value: '5.8', label: '5.8 GHz' },
                    { value: '6', label: '6 GHz' },
                    { value: '11', label: '11 GHz' },
                    { value: '18', label: '18 GHz' },
                  ]}
                />
              </div>

              <div className="space-y-1">
                <div className="text-[11px] text-[var(--ink-secondary)]">Weather</div>
                <SegmentedControl<RainConditionId>
                  ariaLabel="Backhaul rain fade condition"
                  size="xs"
                  fullWidth
                  value={backhaul.rainCondition}
                  onChange={(r) => setBackhaul({ rainCondition: r })}
                  options={[
                    { value: 'clear', label: 'Clear' },
                    { value: 'shower', label: 'Rain' },
                    { value: 'monsoon', label: 'Monsoon' },
                    { value: 'typhoon', label: 'Typhoon' },
                  ]}
                />
              </div>

              <HairlineSlider
                label="Mainland dish height"
                value={backhaul.donor.dishHeightAglM}
                min={15}
                max={85}
                unit="m"
                onChange={(v) =>
                  setBackhaul({ donor: { ...backhaul.donor, dishHeightAglM: v } })
                }
              />
              <HairlineSlider
                label={isMultiHop && selectedHop === 'hop1' ? 'Relay dish height' : 'Tower dish height'}
                value={
                  isMultiHop && selectedHop === 'hop1'
                    ? backhaul.repeater.dishHeightAglM
                    : backhaul.receiver.dishHeightAglM
                }
                min={15}
                max={85}
                unit="m"
                onChange={(v) => {
                  if (isMultiHop && selectedHop === 'hop1') {
                    setBackhaul({ repeater: { ...backhaul.repeater, dishHeightAglM: v } });
                  } else {
                    setBackhaul({ receiver: { ...backhaul.receiver, dishHeightAglM: v } });
                  }
                }}
              />
              <HairlineSlider
                label="Air bending (k-factor)"
                value={backhaul.kFactor}
                min={0.67}
                max={2.2}
                step={0.05}
                decimals={2}
                onChange={(v) => setBackhaul({ kFactor: v })}
              />

              {activeLink && (
                <div className="pt-2 border-t border-[var(--glass-border)] space-y-2 text-[11px]">
                  <div className="flex items-center justify-between text-[var(--ink-secondary)]">
                    <span>Lowest dish heights that work</span>
                    <span className="font-mono-num text-[var(--ink-primary)] font-medium">
                      {activeLink.recommendedDonorAglM} m / {activeLink.recommendedReceiverAglM} m
                    </span>
                  </div>
                  {activeLink.status !== 'clear' && (
                    <button
                      type="button"
                      onClick={() => {
                        if (isMultiHop && selectedHop === 'hop1') {
                          setBackhaul({
                            donor: { ...backhaul.donor, dishHeightAglM: activeLink.recommendedDonorAglM },
                            repeater: { ...backhaul.repeater, dishHeightAglM: activeLink.recommendedReceiverAglM },
                          });
                        } else if (isMultiHop && selectedHop === 'hop2') {
                          setBackhaul({
                            repeater: { ...backhaul.repeater, dishHeightAglM: activeLink.recommendedDonorAglM },
                            receiver: { ...backhaul.receiver, dishHeightAglM: activeLink.recommendedReceiverAglM },
                          });
                        } else {
                          setBackhaul({
                            donor: { ...backhaul.donor, dishHeightAglM: activeLink.recommendedDonorAglM },
                            receiver: { ...backhaul.receiver, dishHeightAglM: activeLink.recommendedReceiverAglM },
                          });
                        }
                      }}
                      className="w-full py-1.5 rounded-lg bg-[var(--active-bg)] text-[var(--active-fg)] font-medium cursor-pointer spatial-transition hover:opacity-90"
                    >
                      Use these heights
                    </button>
                  )}
                  {activeLink.needsHilltopCpe && (
                    <p className="text-[10.5px] text-[var(--rf-usable)] leading-snug">
                      A ridge shades this spot. A small relay on a nearby hilltop could pass the signal down.
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Chart & Telemetry Column */}
            <div className="md:col-span-8 space-y-3">
              {activeLink && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {(() => {
                        const m = statusMeta(activeLink.status);
                        const Icon = m.Icon;
                        return (
                          <span
                            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-medium ${m.cls}`}
                          >
                            <Icon className="w-3.5 h-3.5" />
                            <span>{m.label}</span>
                          </span>
                        );
                      })()}

                      {isMultiHop && (
                        <SegmentedControl
                          ariaLabel="Select multi-hop segment"
                          size="xs"
                          value={selectedHop}
                          onChange={(v) => setSelectedHop(v as 'hop1' | 'hop2')}
                          options={[
                            { value: 'hop1', label: 'Mainland → relay' },
                            { value: 'hop2', label: 'Relay → tower' },
                          ]}
                        />
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--ink-secondary)]">
                      <span>
                        <strong className="text-[var(--ink-primary)] font-mono-num">{activeLink.distanceKm.toFixed(1)} km</strong> long
                      </span>
                      <span>
                        about{' '}
                        <strong className="text-[var(--ink-primary)] font-mono-num">
                          {activeLink.estimatedThroughputMbps[0]}–{activeLink.estimatedThroughputMbps[1]} Mbps
                        </strong>
                      </span>
                    </div>
                  </div>

                  <ElevationProfileChart analysis={activeLink} theme={uiTheme} />

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-0.5 font-mono-num text-[10.5px]">
                    <StatCell
                      label="Safety margin"
                      value={`${activeLink.fadeMarginDb.toFixed(1)} dB`}
                      note={
                        activeLink.fadeMarginDb >= 20
                          ? 'Plenty: survives heavy rain'
                          : activeLink.fadeMarginDb >= 10
                          ? 'Some: may drop in storms'
                          : 'Too little: unreliable'
                      }
                    />
                    <StatCell
                      label="Signal received"
                      value={`${activeLink.receivedSignalDbm.toFixed(1)} dBm`}
                      note={`Path loss ${activeLink.fsplDb.toFixed(1)} dB`}
                    />
                    <StatCell
                      label="Earth's curve"
                      value={`${activeLink.maxBulgeM.toFixed(1)} m`}
                      note="Raises the ground midway"
                    />
                    <StatCell
                      label="Lost to rain / hills"
                      value={`${activeLink.rainFadeDb.toFixed(1)} / ${activeLink.diffractionLossDb.toFixed(1)} dB`}
                      note={`Beam width ${activeLink.midFresnelM.toFixed(1)} m`}
                    />
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function StatCell({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="px-2.5 py-2 rounded-[2px] bg-[var(--glass-surface)] border border-[var(--glass-border)]">
      <div className="font-sans text-[10.5px] text-[var(--ink-muted)]">{label}</div>
      <div className="text-[var(--ink-primary)] font-medium">{value}</div>
      {note && <div className="font-sans text-[10.5px] text-[var(--ink-muted)]">{note}</div>}
    </div>
  );
}
