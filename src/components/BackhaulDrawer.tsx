import { Fragment, useState } from 'react';
import { House, Mountain, RadioTower, Router, X } from 'lucide-react';
import { EXISTING_FEED_SITES, FEED_SOURCE_PRESETS } from '../data/presets';
import { BACKHAUL_TRADEOFF_MATRIX } from '../rf/backhaul';
import { useSimStore } from '../store/useSimStore';
import type { BackhaulLinkAnalysis, FeedNode, RainConditionId, TowerFeed } from '../types/rf';
import { describeFeed, FEED_STATUS, formatKm, formatSpeed, shortTowerName } from '../ui/feedText';
import { PathProfile } from './PathProfile';
import { AccordionSection, GlassSelect, HairlineSlider, SegmentedControl } from './ui/Controls';
import { useSheet } from './ui/Sheet';

const NODE_ICON = { source: Mountain, existing: House, relay: Router, tower: RadioTower } as const;

const NODE_ROLE = { source: 'Mainland', existing: 'On air today', tower: 'New tower' } as const;

/** "Signal source" drawer: the path that brings the network to each tower, and what is in its way. */
export function BackhaulDrawer() {
  const [view, setView] = useState<'path' | 'options'>('path');
  const open = useSimStore((s) => s.backhaulOpen);
  const network = useSimStore((s) => s.feedNetwork);
  const settings = useSimStore((s) => s.feedSettings);
  const towers = useSimStore((s) => s.proposedTowers);
  const selectedTowerId = useSimStore((s) => s.selectedTowerId);
  const selectedHopId = useSimStore((s) => s.selectedHopId);
  const setOpen = useSimStore((s) => s.setBackhaulOpen);
  const setFeedSettings = useSimStore((s) => s.setFeedSettings);
  const setTowerSource = useSimStore((s) => s.setTowerSource);
  const setSelectedHop = useSimStore((s) => s.setSelectedHop);
  const focusTower = useSimStore((s) => s.focusTower);
  const showFeedPath = useSimStore((s) => s.showFeedPath);
  const updateTower = useSimStore((s) => s.updateTower);

  const { sheet, handle } = useSheet<HTMLElement>(() => setOpen(false));

  if (!open) return null;

  const tower = towers.find((t) => t.id === selectedTowerId) ?? towers[0];
  const feed = tower ? network?.feeds[tower.id] : undefined;
  const hop = feed?.hops.find((h) => h.id === selectedHopId) ?? feed?.hops[feed.hops.length - 1];
  const name = tower ? shortTowerName(tower.name) : '';

  return (
    <section
      {...sheet}
      aria-label="Where the signal comes from"
      className="panel-enter panel-sheet no-print fixed top-[70px] left-4 z-25 w-[408px] max-h-[calc(100dvh-146px)] min-[1440px]:max-h-[calc(100dvh-86px)] instrument-surface-strong overflow-hidden flex flex-col"
      style={{ '--enter-x': '-14px' } as React.CSSProperties}
    >
      <header {...handle} className="sheet-handle px-5 pt-4 pb-3 space-y-3 shrink-0 border-b border-[var(--glass-border)]">
        <div className="flex items-center justify-between">
          <h2 className="chart-title text-[16px] font-semibold">Where the signal comes from</h2>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label="Close signal source panel"
            className="-mr-1.5 p-1.5 rounded-[7px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
        <SegmentedControl
          ariaLabel="Path or other options"
          size="xs"
          fullWidth
          value={view}
          onChange={setView}
          options={[
            { value: 'path', label: 'Path to each tower' },
            { value: 'options', label: 'Other ways to connect' },
          ]}
        />
        {view === 'path' && towers.length > 1 && (
          <div className="flex flex-wrap gap-1.5">
            {towers.map((t) => {
              const f = network?.feeds[t.id];
              const active = t.id === tower?.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    focusTower(t.id);
                    showFeedPath(t.id);
                  }}
                  className={`px-3 py-1 rounded-full text-[12px] font-medium inline-flex items-center gap-2 cursor-pointer spatial-transition border ${
                    active
                      ? 'border-[var(--accent-brass)] text-[var(--ink-primary)]'
                      : 'border-[var(--glass-border)] text-[var(--ink-secondary)] hover:text-[var(--ink-primary)]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ background: f ? FEED_STATUS[f.status].color : 'var(--ink-muted)' }}
                  />
                  {shortTowerName(t.name)}
                </button>
              );
            })}
          </div>
        )}
      </header>

      <div className="pl-5 pr-2.5 py-4 overflow-y-auto [scrollbar-gutter:stable] rf-scroll text-[12.5px]">
        {view === 'options' ? (
          <OptionsList />
        ) : !tower || !feed || !hop ? (
          <p className="py-6 text-[var(--ink-secondary)]">
            {tower && !tower.enabled
              ? `${name} is switched off. Switch it on to see where its signal comes from.`
              : 'Reading the terrain.'}
          </p>
        ) : (
          <>
            <p className="text-[13px] leading-relaxed text-[var(--ink-secondary)]">{describeFeed(feed, name)}</p>

            <PathStops feed={feed} activeHopId={hop.id} onPick={setSelectedHop} />

            <PathProfile hop={hop} />
            <dl className="mt-2 grid grid-cols-[0.8fr_1.1fr_1.2fr] gap-3 border-t border-[var(--glass-border)] pt-2.5">
              <Fact label="Beam length" value={`${hop.analysis.distanceKm.toFixed(1)} km`} />
              <Fact
                label="Speed it can carry"
                value={hop.analysis.status === 'blocked' ? 'None' : formatSpeed(hop.analysis.estimatedThroughputMbps)}
              />
              <Fact label="In this weather" value={weatherVerdict(hop.analysis)} />
            </dl>

            <div className="mt-4 space-y-4">
                {feed.overrideIgnored && (
                  <p className="text-[var(--beam-marginal)] leading-snug">
                    The source you chose cannot be used here, so this tower picked another one.
                  </p>
                )}
                {feed.directHeightM !== null && (
                  <div className="space-y-1.5">
                    <button
                      type="button"
                      onClick={() => updateTower(tower.id, { heightAglM: feed.directHeightM! })}
                      className="w-full py-2 rounded-[8px] bg-[var(--active-bg)] text-[var(--active-fg)] font-semibold cursor-pointer hover:opacity-90 spatial-transition"
                    >
                      Raise tower to {feed.directHeightM} m
                    </button>
                    <p className="text-[11.5px] text-[var(--ink-muted)] leading-snug">
                      {feed.relay ? 'High enough to do without the relay.' : 'High enough to see over the hill.'}
                    </p>
                  </div>
                )}
                <GlassSelect
                  label="Get signal from"
                  value={settings.sourceByTower[tower.id] ?? 'auto'}
                  onChange={(id) => setTowerSource(tower.id, id === 'auto' ? null : id)}
                  options={[
                    { value: 'auto', label: 'Best available', meta: 'Nearest clear path, with a relay if needed' },
                    ...[...EXISTING_FEED_SITES, ...FEED_SOURCE_PRESETS].map((n) => ({
                      value: n.id,
                      label: n.name,
                      meta: n.notes,
                    })),
                    ...towers
                      .filter((t) => t.id !== tower.id && t.enabled)
                      .map((t) => ({ value: t.id, label: shortTowerName(t.name), meta: 'New tower' })),
                  ]}
                />
                <div className="space-y-1">
                  <div className="text-[12px] text-[var(--ink-secondary)]">Weather along the beam</div>
                  <SegmentedControl<RainConditionId>
                    ariaLabel="Weather along the beam"
                    size="xs"
                    fullWidth
                    value={settings.rainCondition}
                    onChange={(r) => setFeedSettings({ rainCondition: r })}
                    options={[
                      { value: 'clear', label: 'Clear' },
                      { value: 'shower', label: 'Rain' },
                      { value: 'monsoon', label: 'Monsoon' },
                      { value: 'typhoon', label: 'Typhoon' },
                    ]}
                  />
                </div>
                <AccordionSection title="Engineering details">
                  <div className="space-y-1">
                    <div className="text-[12px] text-[var(--ink-secondary)]">Radio band (GHz)</div>
                    <SegmentedControl
                      ariaLabel="Dish link radio band"
                      size="xs"
                      fullWidth
                      value={String(settings.frequencyGHz)}
                      onChange={(v) => setFeedSettings({ frequencyGHz: Number(v) })}
                      options={[
                        { value: '5.8', label: '5.8' },
                        { value: '6', label: '6' },
                        { value: '11', label: '11' },
                        { value: '18', label: '18' },
                      ]}
                    />
                  </div>
                  <HairlineSlider
                    label="Mainland dish height"
                    value={settings.sourceDishHeightAglM}
                    min={15}
                    max={85}
                    unit="m"
                    onChange={(v) => setFeedSettings({ sourceDishHeightAglM: v })}
                  />
                  <HairlineSlider
                    label="Refraction k-factor"
                    value={settings.kFactor}
                    min={0.67}
                    max={2.2}
                    step={0.01}
                    decimals={2}
                    onChange={(v) => setFeedSettings({ kFactor: v })}
                  />
                  <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
                    <Fact label="Received signal" value={`${hop.analysis.receivedSignalDbm.toFixed(1)} dBm`} />
                    <Fact label="Fade margin" value={`${hop.analysis.fadeMarginDb.toFixed(1)} dB`} />
                    <Fact label="Free-space loss" value={`${hop.analysis.fsplDb.toFixed(1)} dB`} />
                    <Fact label="Terrain loss" value={`${hop.analysis.diffractionLossDb.toFixed(1)} dB`} />
                    <Fact label="Rain loss" value={`${hop.analysis.rainFadeDb.toFixed(1)} dB`} />
                    <Fact label="Least clearance" value={`${(hop.analysis.minClearanceRatio * 100).toFixed(0)}% of F1`} />
                    <Fact label="Earth bulge" value={`${hop.analysis.maxBulgeM.toFixed(1)} m`} />
                    <Fact label="Clear-air availability" value={`${(Math.floor(hop.analysis.availabilityPct * 1000) / 1000).toFixed(3)}%`} />
                    <Fact label="Modulation" value={hop.analysis.modulationSummary.split(' ')[0]} />
                  </dl>
                </AccordionSection>
            </div>

            <p className="mt-3 text-[11.5px] leading-snug text-[var(--ink-muted)]">
              Dotted beams are the likely route of towers already on air. Operators do not publish their real
              routes, and sharing a town tower needs their agreement.
            </p>
          </>
        )}
      </div>
    </section>
  );
}

/** The path as a list of stops, from the mainland down to the tower. Pick a beam to see its ground. */
function PathStops(props: { feed: TowerFeed; activeHopId: string; onPick: (id: string) => void }) {
  const { feed, activeHopId, onPick } = props;
  return (
    <div className="my-4">
      <Stop node={feed.hops[0].from} />
      {feed.hops.map((h) => {
        const active = h.id === activeHopId;
        const status = FEED_STATUS[h.analysis.status];
        return (
          <Fragment key={h.id}>
            <button
              type="button"
              onClick={() => onPick(h.id)}
              aria-pressed={active}
              title={`Show the ground between ${h.from.shortName} and ${h.to.shortName}`}
              className={`w-full h-[34px] pr-3 flex items-center text-left rounded-[8px] cursor-pointer spatial-transition ${
                active ? 'bg-[var(--glass-surface-hover)]' : 'hover:bg-[var(--glass-surface)]'
              }`}
            >
              <span className="w-[30px] h-full flex justify-center shrink-0">
                <span
                  className="h-full border-l-2"
                  style={{
                    borderColor: status.color,
                    borderStyle: h.assumed ? 'dotted' : h.analysis.status === 'blocked' ? 'dashed' : 'solid',
                  }}
                />
              </span>
              <span
                className={`ml-3 flex-1 ${active ? 'text-[var(--ink-primary)] font-medium' : 'text-[var(--ink-secondary)]'}`}
              >
                {formatKm(h.analysis.distanceKm)} beam
              </span>
              <span className="text-[12px]" style={{ color: status.color }}>
                {h.analysis.status === 'clear' && h.assumed ? 'Likely route' : h.analysis.status === 'clear' ? 'Clear' : status.label}
              </span>
            </button>
            <Stop node={h.to} selected={h.to.id === feed.towerId} />
          </Fragment>
        );
      })}
    </div>
  );
}

function Stop({ node, selected = false }: { node: FeedNode; selected?: boolean }) {
  const Icon = NODE_ICON[node.kind];
  return (
    <div className="flex items-center pr-3">
      <span
        className={`w-[30px] h-[30px] shrink-0 rounded-full flex items-center justify-center border ${
          selected
            ? 'border-[var(--accent-brass)] text-[var(--accent-brass)]'
            : 'border-[var(--glass-border-strong)] text-[var(--ink-primary)]'
        }`}
      >
        <Icon className="w-[15px] h-[15px]" />
      </span>
      <span className="ml-3 flex-1 text-[13.5px] font-medium text-[var(--ink-primary)]">{node.shortName}</span>
      <span className="text-[12px] text-[var(--ink-muted)]">
        {node.kind === 'relay' ? `On a ${Math.round(node.groundElevationM)} m ridge` : NODE_ROLE[node.kind]}
      </span>
    </div>
  );
}

function weatherVerdict(a: BackhaulLinkAnalysis): string {
  if (a.status === 'blocked') return 'No link';
  if (a.status === 'marginal') return 'May drop out';
  return a.fadeMarginDb >= 25 ? 'Holds easily' : 'Holds';
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11.5px] text-[var(--ink-muted)] leading-tight">{label}</dt>
      <dd className="mt-0.5 text-[13px] font-medium text-[var(--ink-primary)]">{value}</dd>
    </div>
  );
}

function OptionsList() {
  return (
    <div className="space-y-4">
      {BACKHAUL_TRADEOFF_MATRIX.map((r) => (
        <div key={r.option} className="pb-4 border-b border-[var(--glass-border)]">
          <h3 className="text-[13.5px] font-semibold text-[var(--ink-primary)]">{r.option}</h3>
          <p className="mt-0.5 leading-snug text-[var(--ink-secondary)]">{r.bestUseCase}</p>
          <dl className="mt-2.5 grid grid-cols-2 gap-x-4 gap-y-2.5">
            <Fact label="Speed" value={r.throughput} />
            <Fact label="Cost to build" value={r.capexPhp} />
            <Fact label="Cost per month" value={r.opexPhpMonth} />
            <Fact label="In a typhoon" value={r.typhoonResilience} />
          </dl>
        </div>
      ))}
      <p className="text-[11.5px] text-[var(--ink-muted)]">
        Costs are rough planning figures. Ask suppliers for quotes.
      </p>
    </div>
  );
}
