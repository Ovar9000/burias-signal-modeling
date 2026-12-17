import { useEffect, useRef, useState } from 'react';
import { Camera, FileCode2, FileText, Printer, X } from 'lucide-react';
import { runGoldenBenchmarks } from '../rf/verification';
import { useSimStore } from '../store/useSimStore';

export function ExportPanel() {
  const open = useSimStore((s) => s.exportOpen);
  const setOpen = useSimStore((s) => s.setExportOpen);
  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const rfEnv = useSimStore((s) => s.rfEnv);
  const backhaul = useSimStore((s) => s.backhaul);
  const primaryLink = useSimStore((s) => s.backhaulAnalysisPrimary);
  const scoresAfter = useSimStore((s) => s.barangayScoresAfter);
  const scoresBefore = useSimStore((s) => s.barangayScoresBefore);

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
      setStatusMsg('Map canvas is not ready yet.');
      return;
    }
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `burias-rf-snapshot-${new Date().toISOString().slice(0, 10)}.png`;
    a.click();
    setStatusMsg('Exported 3D map PNG snapshot.');
  };

  const buildMarkdownBrief = (): string => {
    const beforeMap = new Map(scoresBefore.map((b) => [b.barangay.id, b]));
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
      '## 2. Barangay Coverage Scorecard (Before vs. After)',
      '| Barangay | Municipality | Before Usable+ | After Usable+ | Strong (> -85) | Usable (-85..-105) | Dead (< -115) |',
      '|---|---|---|---|---|---|---|',
      ...scoresAfter.map((s) => {
        const bef = beforeMap.get(s.barangay.id);
        const befPct = bef ? bef.strongPct + bef.usablePct : 0;
        const aftPct = s.strongPct + s.usablePct;
        return `| ${s.barangay.name} | ${s.barangay.municipality} | ${befPct}% | **${aftPct}%** (+${aftPct - befPct}%) | ${s.strongPct}% | ${s.usablePct}% | ${s.deadPct}% |`;
      }),
      '',
      '## 3. Microwave Backhaul Assessment',
      primaryLink
        ? [
            `- **Link:** ${backhaul.donor.name} → ${backhaul.receiver.name}`,
            `- **Distance:** ${primaryLink.distanceKm.toFixed(2)} km | **Band:** ${backhaul.frequencyGHz} GHz | **k-factor:** ${backhaul.kFactor.toFixed(2)}`,
            `- **Clearance Status:** ${primaryLink.status.toUpperCase()} (Min F1 Ratio: ${(primaryLink.minClearanceRatio * 100).toFixed(0)}%)`,
            `- **FSPL / Diffraction / Rain Fade:** ${primaryLink.fsplDb.toFixed(1)} dB / ${primaryLink.diffractionLossDb.toFixed(1)} dB / ${primaryLink.rainFadeDb.toFixed(1)} dB`,
            `- **Received Signal Level:** ${primaryLink.receivedSignalDbm.toFixed(1)} dBm (Fade Margin: ${primaryLink.fadeMarginDb.toFixed(1)} dB)`,
            `- **Est. Throughput:** ${primaryLink.estimatedThroughputMbps[0]}–${primaryLink.estimatedThroughputMbps[1]} Mbps (${primaryLink.modulationSummary})`,
            `- **Recommended Minimum Dish Heights AGL:** Donor ${primaryLink.recommendedDonorAglM} m / Receiver ${primaryLink.recommendedReceiverAglM} m`,
          ].join('\n')
        : '- Backhaul link analysis pending DEM load.',
      '',
      '## 4. Physics Verification Audit',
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
    setStatusMsg('Downloaded LGU Site Brief (.md).');
  };

  const handleJsonExport = () => {
    const payload = {
      generatedAt: new Date().toISOString(),
      rfEnvironment: rfEnv,
      proposedTowers,
      backhaul,
      backhaulAnalysis: primaryLink
        ? {
            distanceKm: primaryLink.distanceKm,
            status: primaryLink.status,
            fsplDb: primaryLink.fsplDb,
            diffractionLossDb: primaryLink.diffractionLossDb,
            rainFadeDb: primaryLink.rainFadeDb,
            receivedSignalDbm: primaryLink.receivedSignalDbm,
            fadeMarginDb: primaryLink.fadeMarginDb,
            estimatedThroughputMbps: primaryLink.estimatedThroughputMbps,
          }
        : null,
      barangayScorecard: scoresAfter.map((s) => ({
        barangay: s.barangay.name,
        municipality: s.barangay.municipality,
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
    setStatusMsg('Downloaded scenario (.json).');
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="export-dialog-title"
      className="rf-modal max-w-md"
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <div className="px-5 py-3.5 border-b border-[var(--glass-border)] flex items-center justify-between">
        <h1 id="export-dialog-title" className="text-[13px] font-semibold text-[var(--ink-primary)]">
          Export Presentation &amp; Site Brief
        </h1>
        <button
          type="button"
          onClick={() => dialogRef.current?.close()}
          aria-label="Close export dialog"
          className="p-1 rounded-md text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 space-y-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <ExportCard
            icon={<Camera className="w-4 h-4" />}
            title="3D Snapshot (PNG)"
            desc="Current map, heatmap & masts"
            onClick={handlePngExport}
          />
          <ExportCard
            icon={<FileText className="w-4 h-4" />}
            title="LGU Site Brief (.md)"
            desc="Barangay table & backhaul"
            onClick={handleMarkdownExport}
          />
          <ExportCard
            icon={<FileCode2 className="w-4 h-4" />}
            title="Scenario JSON"
            desc="Reproducible RF state"
            onClick={handleJsonExport}
          />
          <ExportCard
            icon={<Printer className="w-4 h-4" />}
            title="Printable Appendix"
            desc="Formatted study PDF view"
            onClick={() => {
              dialogRef.current?.close();
              useSimStore.getState().setMethodologyOpen(true);
              setTimeout(() => window.print(), 250);
            }}
          />
        </div>

        {statusMsg && (
          <div className="px-3 py-2 rounded-lg bg-emerald-500/12 border border-emerald-500/30 text-emerald-400 text-[11px]">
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
      className="flex items-start gap-2.5 p-3 rounded-xl bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] border border-[var(--glass-border)] hover:border-[var(--glass-border-strong)] text-left cursor-pointer spatial-transition"
    >
      <div className="mt-0.5 text-[var(--ink-primary)] shrink-0">{icon}</div>
      <div>
        <div className="font-medium text-[var(--ink-primary)]">{title}</div>
        <div className="text-[10.5px] text-[var(--ink-muted)] mt-0.5">{desc}</div>
      </div>
    </button>
  );
}
