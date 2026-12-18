import { useEffect, useRef, useState } from 'react';
import { Camera, FileCode2, FileText, Printer, X } from 'lucide-react';
import { runGoldenBenchmarks } from '../rf/verification';
import { useSimStore } from '../store/useSimStore';
import { coverageSummary } from '../ui/coverageSummary';
import { describeFeed, FEED_STATUS, formatSpeed, shortTowerName } from '../ui/feedText';
import { describeBusyHour, formatPeople } from '../ui/servedText';

export function ExportPanel() {
  const open = useSimStore((s) => s.exportOpen);
  const setOpen = useSimStore((s) => s.setExportOpen);
  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const rfEnv = useSimStore((s) => s.rfEnv);
  const feedSettings = useSimStore((s) => s.feedSettings);
  const feedNetwork = useSimStore((s) => s.feedNetwork);
  const served = useSimStore((s) => s.populationServed);

  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open && !dlg.open) dlg.showModal();
    else if (!open && dlg.open) dlg.close();
  }, [open]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    const onClose = () => {
      dlg.returnValue = '';
      setOpen(false);
    };
    let pressedOutside = false;
    const outside = (e: PointerEvent) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = outside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && outside(e) && !('closedBy' in HTMLDialogElement.prototype)) {
        dlg.close();
      }
    };
    dlg.addEventListener('close', onClose);
    dlg.addEventListener('pointerdown', onDown);
    dlg.addEventListener('pointerup', onUp);
    return () => {
      dlg.removeEventListener('close', onClose);
      dlg.removeEventListener('pointerdown', onDown);
      dlg.removeEventListener('pointerup', onUp);
    };
  }, [setOpen]);

  const downloadBlob = (content: string | Blob, filename: string, mime = 'text/plain') => {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handlePngExport = async () => {
    const dataUrl = await window.__captureBuriasMapPng?.();
    if (!dataUrl) {
      setStatusMsg('The map is still loading. Try again in a moment.');
      return;
    }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `burias-rf-snapshot-${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
    setStatusMsg('Picture saved.');
  };

  const buildMarkdownBrief = (): string => {
    const summary = served && coverageSummary(served);
    const checks = runGoldenBenchmarks();
    const lines: string[] = [
      '# LGU Site Evaluation Brief — Burias Island Cellular & Backhaul Study',
      `**Target Municipality:** San Pascual (extending to Claveria), Burias Island, Masbate`,
      `**Generated:** ${new Date().toISOString()}`,
      `**RF Model:** ${rfEnv.model} | Diffraction: ${rfEnv.diffractionEnabled ? 'ITU-R P.526 ON' : 'OFF'} | Rain: ${rfEnv.rainCondition} (${rfEnv.customRainRateMmHr} mm/hr) | Foliage: ${rfEnv.foliagePreset}`,
      '',
      '## 1. Proposed Tower Sites',
      '| Site Name | Lat / Lon | Ground AMSL | Height AGL | Band | TX Power | Sectors |',
      '|---|---|---|---|---|---|---|',
      ...proposedTowers.map(
        (t) =>
          `| ${t.name} | ${t.lat.toFixed(5)}° N, ${t.lng.toFixed(5)}° E | ${t.groundElevationM} m | ${t.heightAglM} m (${t.structureType}) | ${t.frequencyMHz} MHz | ${t.txPowerDbm} dBm | ${t.sectors.filter((s) => s.enabled).length} active |`
      ),
      '',
      '## 2. People Served by Each Tower',
      'Each person is counted once, at the tower with the strongest usable signal where they live (2020 census). Served means within usable signal, whether or not they own a phone.',
      '',
      '| Tower | People served | Steady indoors | No usable signal today | With strong signal | Busy-hour room | Mainly in |',
      '|---|---|---|---|---|---|---|',
      ...(served?.sites.map(
        (s) =>
          `| ${s.name}${s.existing ? ' (on air)' : ''} | ${formatPeople(s.serves)} | ${formatPeople(s.indoorServes)} | ${formatPeople(s.newlyServed)} | ${formatPeople(s.strong)} | ${s.existing ? '—' : formatPeople(s.radioBusyHourPeople)} | ${s.places.slice(0, 3).map((p) => `${p.name} (${formatPeople(p.people)})`).join(', ')} |`
      ) ?? []),
      '',
      ...proposedTowers.flatMap((t) => {
        const site = served?.sites.find((s) => s.siteId === t.id);
        const feed = feedNetwork?.feeds[t.id];
        const text = site && describeBusyHour(site, t, feed);
        return text ? [`- **${shortTowerName(t.name)}:** ${text}`] : [];
      }),
      '',
      `${formatPeople(served?.outsidePeople ?? 0)} people in the south of Claveria live past the edge of the signal map and are not counted.`,
      '',
      '## 3. People With Usable Signal, by Barangay',
      `San Pascual: ${summary?.before ?? 0}% today, **${summary?.after ?? 0}%** with the new towers.`,
      '',
      '| Barangay | Municipality | People | Today | With new towers | Strong (> -82 dBm) | Usable (-82 to -100) | None (< -110) |',
      '|---|---|---|---|---|---|---|---|',
      ...(served?.scoresAfter.map((s, i) => {
        const row = summary!.rows[i];
        return `| ${s.barangay.name} | ${s.barangay.municipality} | ${s.people.toLocaleString('en-US')} | ${row.before}% | **${row.after}%** (+${row.gain}) | ${s.strongPct}% | ${s.usablePct}% | ${s.deadPct}% |`;
      }) ?? []),
      '',
      '## 4. Where Each Tower Gets Its Signal From',
      `${feedSettings.frequencyGHz} GHz dish links, k-factor ${feedSettings.kFactor.toFixed(2)}, weather: ${feedSettings.rainCondition}. Routes of towers already on air are likely routes, not confirmed by their operators. Sharing a town tower needs its operator's agreement.`,
      '',
      ...proposedTowers.flatMap((t) => {
        const feed = feedNetwork?.feeds[t.id];
        if (!feed) return [];
        return [
          `### ${t.name}`,
          describeFeed(feed, shortTowerName(t.name)),
          '',
          '| Beam | Distance | Result | Least clearance (of F1) | Received | Fade margin |',
          '|---|---|---|---|---|---|',
          ...feed.hops.map(
            ({ from, to, analysis: a, assumed }) =>
              `| ${from.name} → ${to.name}${assumed ? ' (likely route)' : ''} | ${a.distanceKm.toFixed(1)} km | ${FEED_STATUS[a.status].label} | ${(a.minClearanceRatio * 100).toFixed(0)}% | ${a.receivedSignalDbm.toFixed(1)} dBm | ${a.fadeMarginDb.toFixed(1)} dB |`
          ),
          '',
          `Speed the whole path can carry: ${formatSpeed(feed.throughputMbps)}`,
          '',
        ];
      }),
      '## 5. Physics Verification Audit',
      `All Golden Benchmarks Passed: **${checks.every((c) => c.passed) ? 'YES' : 'NO'}** (${checks.filter((c) => c.passed).length}/${checks.length})`,
    ];
    return lines.join('\n');
  };

  const handleMarkdownExport = () => {
    downloadBlob(
      buildMarkdownBrief(),
      `san-pascual-lgu-site-brief-${new Date().toISOString().slice(0, 10)}.md`,
      'text/markdown;charset=utf-8'
    );
    setStatusMsg('Site brief saved.');
  };

  const handleJsonExport = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      rfEnvironment: rfEnv,
      proposedTowers,
      signalSources: {
        settings: feedSettings,
        towers: Object.values(feedNetwork?.feeds ?? {}).map((f) => ({
          towerId: f.towerId,
          status: f.status,
          throughputMbps: f.throughputMbps,
          availabilityPct: f.availabilityPct,
          hops: f.hops.map(({ from, to, analysis: a, assumed }) => ({
            from: { name: from.name, kind: from.kind, lng: from.lng, lat: from.lat, dishHeightAglM: from.dishHeightAglM },
            to: { name: to.name, kind: to.kind, lng: to.lng, lat: to.lat, dishHeightAglM: to.dishHeightAglM },
            assumed,
            distanceKm: a.distanceKm,
            status: a.status,
            minClearanceRatio: a.minClearanceRatio,
            fsplDb: a.fsplDb,
            diffractionLossDb: a.diffractionLossDb,
            rainFadeDb: a.rainFadeDb,
            receivedSignalDbm: a.receivedSignalDbm,
            fadeMarginDb: a.fadeMarginDb,
          })),
        })),
      },
      populationServed: {
        census: 'PSA 2020',
        outsideMapPeople: served?.outsidePeople ?? 0,
        sites: served?.sites ?? [],
      },
      barangayScorecard: (served?.scoresAfter ?? []).map((s) => ({
        barangay: s.barangay.name,
        municipality: s.barangay.municipality,
        people: s.people,
        usablePeople: s.usablePeople,
        strongPct: s.strongPct,
        usablePct: s.usablePct,
        outdoorPct: s.outdoorPct,
        deadPct: s.deadPct,
      })),
    };
    downloadBlob(
      JSON.stringify(payload, null, 2),
      `burias-rf-scenario-${new Date().toISOString().slice(0, 10)}.json`,
      'application/json'
    );
    setStatusMsg('Scenario data saved.');
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="export-dialog-title"
      className="rf-modal max-w-md"
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="px-5 py-3.5 border-b border-[var(--glass-border)] flex items-center justify-between">
        <h1 id="export-dialog-title" className="chart-title text-[16px] font-semibold text-[var(--ink-primary)]">
          Save a picture or report
        </h1>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close export dialog"
          className="p-1 rounded-[7px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <ExportCard
            icon={<Camera className="w-4 h-4" />}
            title="Picture of the map"
            desc="PNG of the current view"
            onClick={handlePngExport}
          />
          <ExportCard
            icon={<FileText className="w-4 h-4" />}
            title="Site brief"
            desc="Towers, places and signal sources"
            onClick={handleMarkdownExport}
          />
          <ExportCard
            icon={<FileCode2 className="w-4 h-4" />}
            title="Scenario data"
            desc="JSON file for engineers"
            onClick={handleJsonExport}
          />
          <ExportCard
            icon={<Printer className="w-4 h-4" />}
            title="Method, to print"
            desc="How the prediction works"
            onClick={() => {
              dialogRef.current?.close();
              useSimStore.getState().setMethodologyOpen(true);
              setTimeout(() => window.print(), 250);
            }}
          />
        </div>

        {statusMsg && (
          <div className="px-3 py-2 rounded-[7px] bg-[var(--glass-surface-hover)] text-[var(--ink-primary)] text-[12px]">
            {statusMsg}
          </div>
        )}
      </div>
    </dialog>
  );
}

function ExportCard(props: {
  icon: React.ReactNode;
  title: string;
  desc: string;
  onClick: () => void;
}) {
  const { icon, title, desc, onClick } = props;
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-start gap-2.5 p-3 rounded-[10px] bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] border border-[var(--glass-border)] hover:border-[var(--glass-border-strong)] text-left cursor-pointer spatial-transition"
    >
      <div className="mt-0.5 text-[var(--ink-primary)] shrink-0">{icon}</div>
      <div>
        <div className="font-medium text-[var(--ink-primary)]">{title}</div>
        <div className="text-[10.5px] text-[var(--ink-muted)] mt-0.5">{desc}</div>
      </div>
    </button>
  );
}
