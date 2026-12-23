import { useEffect, useMemo, useRef } from 'react';
import { CheckCircle2, Printer, ShieldCheck, X, XCircle } from 'lucide-react';
import { runGoldenBenchmarks } from '../rf/verification';
import { useSimStore } from '../store/useSimStore';

const TRACEABILITY_ROWS = [
  {
    equation: 'Free-Space Path Loss (FSPL)',
    formula: '20 log10(4π d / λ), c = 299,792,458 m/s',
    codePath: 'src/rf/propagation.ts :: calcFsplDb | rfCompute.wgsl | rfFallback.glsl.ts',
    units: 'd (m), f (MHz) → dB',
  },
  {
    equation: 'Okumura-Hata (Rural/Open)',
    formula: 'L_urban − 4.78(log10 f)² + 18.33 log10 f − 40.94',
    codePath: 'src/rf/propagation.ts :: calcOkumuraHataLossDb | rfCompute.wgsl',
    units: 'd (km), f (MHz), hb/hm (m) → dB',
  },
  {
    equation: 'COST-231 Hata (Mid-Band)',
    formula: '46.3 + 33.9 log10 f − 13.82 log10 hb − a(hm) + (44.9 − 6.55 log10 hb) log10 d − 8',
    codePath: 'src/rf/propagation.ts :: calcCost231HataLossDb | rfCompute.wgsl',
    units: 'd (km), f (MHz), hb/hm (m) → dB',
  },
  {
    equation: 'ITU-R P.526 Knife-Edge Diffraction',
    formula: 'J(v) = 6.9 + 20 log10(√((v − 0.1)² + 1) + v − 0.1), v > −0.78',
    codePath: 'src/rf/propagation.ts :: calcKnifeEdgeLossDb / calcTerrainDiffractionDb',
    units: 'h (m), d1/d2 (m), f (MHz) → dB',
  },
  {
    equation: 'ITU-R P.530 / P.838-3 Rain Fade',
    formula: 'A_rain = k_H·R^α_H · d_km / (1 + d_km / d0(R))',
    codePath: 'src/rf/propagation.ts :: calcRainFadeDb | gpuSolver.ts',
    units: 'd (km), f (MHz), R (mm/hr) → dB',
  },
  {
    equation: '3D Sector Antenna Roll-Off',
    formula: 'A_H = min(12(Δφ/φ3dB)², 25); A_V = min(12((Δθ−θtilt)/θ3dB)², 20)',
    codePath: 'src/rf/propagation.ts :: calcSectorAntennaGainDb | rfCompute.wgsl',
    units: 'angles (deg), gain (dBi) → dBi',
  },
  {
    equation: 'Earth Curvature Bulge (k-factor)',
    formula: 'h_bulge = (d1 · d2) / (2 · k · R_e), R_e = 6,371,000 m, k = 4/3',
    codePath: 'src/rf/propagation.ts :: calcEarthBulgeM | backhaul.ts',
    units: 'd1, d2, R_e (m) → m',
  },
  {
    equation: 'First Fresnel Zone Radius (F1)',
    formula: 'r1 = √(λ · d1 · d2 / (d1 + d2)), 60% clearance = 0.6 · r1',
    codePath: 'src/rf/propagation.ts :: calcFirstFresnelRadiusM | backhaul.ts',
    units: 'd1, d2, λ (m) → m',
  },
  {
    equation: 'Linear mW Power Combination',
    formula: 'P_total = 10 log10( Σ 10^(P_i / 10) ) or max(P_i)',
    codePath: 'src/rf/propagation.ts :: combinePowerDbm | rfCompute.wgsl',
    units: 'dBm ↔ mW → dBm',
  },
];

export function MethodologyDialog() {
  const open = useSimStore((s) => s.methodologyOpen);
  const setOpen = useSimStore((s) => s.setMethodologyOpen);
  const demGrid = useSimStore((s) => s.demGrid);
  const solverBackend = useSimStore((s) => s.solverBackend);
  const towerDatasetMeta = useSimStore((s) => s.towerDatasetMeta);
  const existingTowers = useSimStore((s) => s.existingTowers);
  const importedTowers = useSimStore((s) => s.importedTowers);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const benchmarks = useMemo(() => runGoldenBenchmarks(), []);
  const allPassed = benchmarks.every((b) => b.passed);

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

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="methodology-dialog-title"
      className="rf-modal"
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      {/* Modal Header */}
      <div className="px-5 py-4 border-b border-[var(--glass-border)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="w-4 h-4 text-[var(--ink-primary)]" />
          <div>
            <h1 id="methodology-dialog-title" className="text-sm font-semibold text-[var(--ink-primary)]">
              RF Methodology &amp; Verification Study
            </h1>
            <p className="text-[11px] text-[var(--ink-muted)]">
              Burias Island, Masbate · Mirrors docs/RF_METHODOLOGY_AND_VERIFICATION.md
            </p>
          </div>
        </div>

        <div className="no-print flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-[7px] bg-[var(--glass-surface)] hover:bg-[var(--glass-surface-hover)] text-[11.5px] font-medium text-[var(--ink-primary)] border border-[var(--glass-border)] cursor-pointer spatial-transition"
          >
            <Printer className="w-3.5 h-3.5" />
            <span>Print Appendix</span>
          </button>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            aria-label="Close methodology dialog"
            className="p-1.5 rounded-[7px] text-[var(--ink-muted)] hover:text-[var(--ink-primary)] hover:bg-[var(--glass-surface-hover)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="p-5 overflow-y-auto rf-scroll space-y-6 text-xs leading-relaxed text-[var(--ink-secondary)]">
        <section className="space-y-2.5">
          <h2 className="text-[13px] font-semibold text-[var(--ink-primary)]">
            1. System Architecture &amp; Data Provenance
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 rounded-[10px] bg-[var(--glass-surface)] border border-[var(--glass-border)] space-y-1.5">
              <div className="font-medium text-[var(--ink-primary)]">Digital Elevation Model (DEM)</div>
              <p>
                AWS Open Data Mapzen Terrarium tiles (SRTM 30 m / Copernicus bare-earth composite), decoded via{' '}
                <code className="font-mono-num text-[var(--ink-primary)]">(R×256 + G + B/256) − 32768</code>.
                Pre-cached offline pack (41 PNG tiles at z=10–11) covers Burias Island &amp; donor ridges (
                {demGrid ? `${demGrid.source}, peak ${Math.round(demGrid.maxElevationM)} m` : 'loading'}).
              </p>
              <p className="text-[11px] text-[var(--ink-muted)]">
                Caveat: bare-earth DEM excludes coconut canopy (10–22 m) and buildings; modeled separately via Foliage Clutter.
              </p>
            </div>

            <div className="p-3.5 rounded-[10px] bg-[var(--glass-surface)] border border-[var(--glass-border)] space-y-1.5">
              <div className="font-medium text-[var(--ink-primary)]">Existing towers within 300 km &amp; GPU Engine</div>
              <p>
                Active solver:{' '}
                <strong className="font-mono-num text-[var(--ink-primary)] uppercase">{solverBackend}</strong>{' '}
                (isolated offscreen WebGPU WGSL compute shader + automatic WebGL2 GLSL ES 3.00 parity fallback).
              </p>
              <p>
                <strong className="font-mono-num text-[var(--ink-primary)]">{existingTowers.length}</strong> known towers:
                those on Burias, plus the communication towers volunteers have mapped in OpenStreetMap (as of{' '}
                <strong className="font-mono-num text-[var(--ink-primary)]">{towerDatasetMeta?.snapshotDate ?? '…'}</strong>
                , ODbL). Many are missing. Added from your own list:{' '}
                <strong className="font-mono-num text-[var(--ink-primary)]">{importedTowers.length}</strong>. Only the towers
                on Burias are used in the prediction.
              </p>
            </div>

            <div className="p-3.5 rounded-[10px] bg-[var(--glass-surface)] border border-[var(--glass-border)] space-y-1.5 md:col-span-2">
              <div className="font-medium text-[var(--ink-primary)]">People served by each tower</div>
              <p>
                Head counts are the 2020 census of all 44 barangays (PSA, via PhilAtlas). Inside each barangay, people
                are placed where homes are seen from above, half by Meta/CIESIN HRSL v1.5 and half by Google Open
                Buildings v3 (both CC BY 4.0), using NAMRIA/PSA barangay outlines. Each ~90 m cell goes to the site
                with the strongest signal there, if it is at least −100 dBm, so nobody is counted twice.
              </p>
              <p className="text-[11px] text-[var(--ink-muted)]">
                Caveat: a 6 dB error in predicted signal changes a tower&apos;s count by half or more. Busy-hour room
                assumes 20.5 Mbps per 20 MHz antenna (NGMN) and 50 kbps per phone user.
              </p>
            </div>
          </div>
        </section>

        <section className="space-y-2.5">
          <h2 className="text-[13px] font-semibold text-[var(--ink-primary)]">
            2. Formula-to-Code Traceability Matrix
          </h2>
          <div className="overflow-x-auto rounded-[10px] border border-[var(--glass-border)]">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead className="bg-[var(--glass-surface)] text-[var(--ink-muted)] border-b border-[var(--glass-border)]">
                <tr>
                  <th className="p-2.5 font-medium">Physical Model</th>
                  <th className="p-2.5 font-medium">Equation</th>
                  <th className="p-2.5 font-medium">Implementation</th>
                  <th className="p-2.5 font-medium">Units</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-border)]">
                {TRACEABILITY_ROWS.map((row) => (
                  <tr key={row.equation}>
                    <td className="p-2.5 font-medium text-[var(--ink-primary)]">{row.equation}</td>
                    <td className="p-2.5 font-mono-num text-[var(--ink-primary)]">{row.formula}</td>
                    <td className="p-2.5 font-mono-num text-[var(--ink-secondary)]">{row.codePath}</td>
                    <td className="p-2.5 font-mono-num text-[var(--ink-muted)]">{row.units}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--ink-primary)]">
              3. Automated Golden Benchmark Verification
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-[7px] text-[11px] font-medium border ${
                allPassed
                  ? 'bg-emerald-500/12 text-emerald-400 border-emerald-500/30'
                  : 'bg-rose-500/12 text-rose-400 border-rose-500/30'
              }`}
            >
              {allPassed ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" /> {benchmarks.length}/{benchmarks.length} PASS
                </>
              ) : (
                <>
                  <XCircle className="w-3.5 h-3.5" /> FAIL
                </>
              )}
            </span>
          </div>

          <div className="overflow-x-auto rounded-[10px] border border-[var(--glass-border)]">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead className="bg-[var(--glass-surface)] text-[var(--ink-muted)] border-b border-[var(--glass-border)]">
                <tr>
                  <th className="p-2.5 font-medium">Benchmark</th>
                  <th className="p-2.5 font-medium">Expected</th>
                  <th className="p-2.5 font-medium">Computed Live</th>
                  <th className="p-2.5 font-medium">Tolerance</th>
                  <th className="p-2.5 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-border)] font-mono-num">
                {benchmarks.map((b) => (
                  <tr key={b.id}>
                    <td className="p-2.5 font-sans font-medium text-[var(--ink-primary)]">{b.name}</td>
                    <td className="p-2.5">{b.expected}</td>
                    <td className="p-2.5 text-[var(--ink-primary)]">{b.actual}</td>
                    <td className="p-2.5 text-[var(--ink-muted)]">{b.tolerance}</td>
                    <td className="p-2.5">
                      {b.passed ? (
                        <span className="text-emerald-400 font-semibold">PASS</span>
                      ) : (
                        <span className="text-rose-400 font-semibold">FAIL</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2.5">
          <h2 className="text-[13px] font-semibold text-[var(--ink-primary)]">
            4. External Cross-Validation Protocol (Site Alpha)
          </h2>
          <div className="overflow-x-auto rounded-[10px] border border-[var(--glass-border)]">
            <table className="w-full text-left border-collapse text-[11px]">
              <thead className="bg-[var(--glass-surface)] text-[var(--ink-muted)] border-b border-[var(--glass-border)]">
                <tr>
                  <th className="p-2.5 font-medium">Test Receiver Point</th>
                  <th className="p-2.5 font-medium">Burias RF</th>
                  <th className="p-2.5 font-medium">Ubiquiti ISP Design</th>
                  <th className="p-2.5 font-medium">CloudRF / Radio Mobile</th>
                  <th className="p-2.5 font-medium">Target Delta</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--glass-border)] font-mono-num">
                <tr>
                  <td className="p-2.5 font-sans text-[var(--ink-primary)]">Bolod Poblacion (3.1 km WNW)</td>
                  <td className="p-2.5 text-emerald-400">−74 to −82 dBm</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5">± 4 dB</td>
                </tr>
                <tr>
                  <td className="p-2.5 font-sans text-[var(--ink-primary)]">Sombrero Island (17.6 km WNW)</td>
                  <td className="p-2.5 text-amber-400">−93 to −101 dBm</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5">± 5 dB</td>
                </tr>
                <tr>
                  <td className="p-2.5 font-sans text-[var(--ink-primary)]">Balatan ↔ Poblacion 6 GHz (36 km)</td>
                  <td className="p-2.5 text-[var(--ink-primary)]">FSPL 139.1 dB, F1 21.2 m</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5 text-[var(--ink-muted)]">[ Fill on audit ]</td>
                  <td className="p-2.5">± 1.5 dB / ± 1 m</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-2.5">
          <h2 className="text-[13px] font-semibold text-[var(--ink-primary)]">
            5. Known Simplifications &amp; Field-Survey Checklist
          </h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 rounded-[10px] bg-[var(--glass-surface)] border border-[var(--glass-border)] space-y-1.5">
              <div className="font-medium text-[var(--ink-primary)]">Model Limitations</div>
              <ul className="list-disc pl-4 space-y-1">
                <li>Live co-channel interference &amp; 5.8 GHz unlicensed noise floor.</li>
                <li>Karst limestone soil bearing capacity &amp; site NSCP 240 kph wind geotech.</li>
                <li>Land ownership, right-of-way roads &amp; foreshore permitting.</li>
                <li>MASELCO feeder outages &amp; off-grid LiFePO4 battery sizing.</li>
                <li>Building hollow-block / GI-roof indoor penetration losses.</li>
              </ul>
            </div>
            <div className="p-3.5 rounded-[10px] bg-[var(--glass-surface)] border border-[var(--glass-border)] space-y-1.5">
              <div className="font-medium text-[var(--ink-primary)]">Mandatory Field Survey</div>
              <ul className="list-disc pl-4 space-y-1">
                <li>Drone LOS check at planned dish AGL over coconut canopy toward Balatan.</li>
                <li>24-hour RF spectrum sweep across 700/1800 MHz and 5.8/6 GHz bands.</li>
                <li>GPS-tagged RSRP walk/boat baseline across San Pascual &amp; Sombrero.</li>
                <li>Geotechnical borehole, LGU resolution, CAAP clearance &amp; NTC permit.</li>
              </ul>
            </div>
          </div>
        </section>
      </div>
    </dialog>
  );
}
