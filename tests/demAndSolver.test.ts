import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BURIAS_BARANGAYS } from '../src/data/barangays';
import { createStandardSiteSectors, STANDARD_SITE } from '../src/data/presets';
import { DEFAULT_K_FACTOR } from '../src/rf/constants';
import { decodeBdemBuffer, sampleDemElevation, type DemGrid } from '../src/rf/demLoader';
import { decodeBrfBuffer } from '../src/rf/initialRfLoader';
import { coverageSummary } from '../src/ui/coverageSummary';
import {
  combineCoverageResults,
  getSignalResolutionProfile,
  GpuRfSolver,
  sampleCoverageRsrp,
  sampleCoverageRsrpSmooth,
} from '../src/rf/gpuSolver';
import { diffractionSampleCount } from '../src/rf/propagation';
import type { ProposedTower, RFEnvironmentConfig } from '../src/types/rf';

const DATA_DIR = path.resolve(process.cwd(), 'public', 'data');

const BASE_ENV: RFEnvironmentConfig = {
  model: 'terrain-empirical',
  rainCondition: 'clear',
  customRainRateMmHr: 0,
  foliagePreset: 'mixed-island',
  overWaterBonus: true,
  diffractionEnabled: true,
  combineMode: 'max-rsrp',
  rxHeightAglM: 1.5,
  earthKFactor: DEFAULT_K_FACTOR,
  coverageRadiusKm: 40,
  heatmapOpacity: 0.8,
  terrainExaggeration: 2.0,
  showContours: true,
  dramaticRelief: true,
};

function makeTower(id: string, lng: number, lat: number, heightAglM = 30): ProposedTower {
  return {
    id,
    name: id,
    lng,
    lat,
    groundElevationM: 100,
    heightAglM,
    structureType: 'lattice',
    bandId: STANDARD_SITE.bandId,
    frequencyMHz: STANDARD_SITE.frequencyMHz,
    txPowerDbm: STANDARD_SITE.txPowerDbm,
    feederLossDb: STANDARD_SITE.feederLossDb,
    mimoGainDb: 0,
    rxSensitivityDbm: STANDARD_SITE.rxSensitivityDbm,
    fadeMarginDb: STANDARD_SITE.fadeMarginDb,
    typhoonExposureNote: '',
    sectors: createStandardSiteSectors(`${id}-s`),
    enabled: true,
    show3DLobes: false,
    color: '#ffffff',
  };
}

describe('Pre-baked DEM Binaries, Contours & Incremental RF Solver Parity', () => {
  it('decodes regional & visual .bdem packs quickly with valid terrain & carved lagoon channel', async () => {
    const regRaw = fs.readFileSync(path.join(DATA_DIR, 'burias-dem-regional.bdem'));
    const t0 = performance.now();
    const reg = await decodeBdemBuffer(regRaw.buffer.slice(regRaw.byteOffset, regRaw.byteOffset + regRaw.byteLength));
    const regMs = performance.now() - t0;

    expect(reg.width).toBe(2048);
    expect(reg.height).toBe(2048);
    expect(reg.elevations.length).toBe(2048 * 2048);
    expect(reg.maxElevationM).toBeGreaterThan(350);
    expect(reg.minElevationM).toBe(0);
    expect(regMs).toBeLessThan(250);

    expect(sampleDemElevation(reg, 123.0055, 13.1165)).toBeGreaterThan(70);
    expect(sampleDemElevation(reg, 122.72, 13.30)).toBe(0);
    expect(sampleDemElevation(reg, 123.0451, 13.1209)).toBeLessThan(1.0);

    const visRaw = fs.readFileSync(path.join(DATA_DIR, 'burias-dem-visual.bdem'));
    const vis = await decodeBdemBuffer(visRaw.buffer.slice(visRaw.byteOffset, visRaw.byteOffset + visRaw.byteLength));
    expect(vis.width).toBe(2600);
    expect(vis.height).toBe(2150);
    expect(vis.maxElevationM).toBeGreaterThan(350);
  });

  it('validates pre-baked stitched topographic contours GeoJSON', () => {
    const raw = fs.readFileSync(path.join(DATA_DIR, 'burias-contours.json'), 'utf8');
    const fc = JSON.parse(raw) as GeoJSON.FeatureCollection;
    expect(fc.type).toBe('FeatureCollection');

    const kinds = new Set(fc.features.map((f) => f.properties?.kind));
    expect(kinds.has('coast')).toBe(true);
    expect(kinds.has('minor')).toBe(true);
    expect(kinds.has('major')).toBe(true);
    expect(kinds.has('peak-label')).toBe(true);

    let lineCount = 0;
    let vertexCount = 0;
    for (const f of fc.features) {
      if (f.geometry.type === 'MultiLineString') {
        for (const line of f.geometry.coordinates) {
          lineCount++;
          vertexCount += line.length;
        }
      }
    }
    expect(lineCount).toBeGreaterThan(50);
    expect(vertexCount / lineCount).toBeGreaterThan(10);
  });

  it('matches single-pass solve to < 0.001 dB when merging baseline + proposed incrementally (max-rsrp & sum-mw)', async () => {
    const w = 64;
    const h = 64;
    const elev = new Float32Array(w * h);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const dx = (c - w * 0.5) / (w * 0.35);
        const dy = (r - h * 0.5) / (h * 0.35);
        const dist2 = dx * dx + dy * dy;
        elev[r * w + c] = dist2 < 1 ? Math.max(0, 260 * (1 - dist2)) : 0;
      }
    }
    const bounds = { minLng: 122.90, minLat: 13.00, maxLng: 123.10, maxLat: 13.20 };
    const dem: DemGrid = {
      width: w,
      height: h,
      bounds,
      elevations: elev,
      zoom: 12,
      source: 'offline-pack',
      minElevationM: 0,
      maxElevationM: 260,
    };

    const baseline = [makeTower('base-1', 122.96, 13.10, 28)];
    const proposed = [makeTower('prop-1', 123.04, 13.08, 35), makeTower('prop-2', 123.00, 13.14, 30)];
    const solver = new GpuRfSolver();

    for (const combineMode of ['max-rsrp', 'sum-mw'] as const) {
      const env: RFEnvironmentConfig = { ...BASE_ENV, combineMode };
      const combinedDirect = await solver.solve({
        towers: [...baseline, ...proposed],
        dem,
        env,
        bounds,
        resolution: 40,
        skipDataUrl: true,
      });
      const baseRes = await solver.solve({
        towers: baseline,
        dem,
        env,
        bounds,
        resolution: 40,
        skipDataUrl: true,
      });
      const propRes = await solver.solve({
        towers: proposed,
        dem,
        env,
        bounds,
        resolution: 40,
        skipDataUrl: true,
      });
      const merged = combineCoverageResults(baseRes, propRes, combineMode, true);

      let maxDiff = 0;
      for (let i = 0; i < combinedDirect.rsrpGrid.length; i++) {
        const diff = Math.abs(combinedDirect.rsrpGrid[i] - merged.rsrpGrid[i]);
        if (diff > maxDiff) maxDiff = diff;
      }
      expect(maxDiff).toBeLessThan(0.001);
    }
  });

  it('refines diffraction sampling & bilinear cursor RSRP across high/ultra resolution profiles', async () => {
    const std = getSignalResolutionProfile('standard');
    const hi = getSignalResolutionProfile('high');
    const ultra = getSignalResolutionProfile('ultra');

    expect(hi.grid).toBeGreaterThan(std.grid);
    expect(ultra.grid).toBeGreaterThan(hi.grid);
    expect(hi.diffStepM).toBeLessThan(std.diffStepM);
    expect(ultra.diffStepM).toBeLessThan(hi.diffStepM);
    expect(diffractionSampleCount(10_000, hi.diffStepM, hi.diffMaxSteps)).toBeGreaterThan(
      diffractionSampleCount(10_000, std.diffStepM, std.diffMaxSteps)
    );

    // Smooth bilinear probe lies monotonically between neighboring cells and matches grid nodes exactly
    const cov = {
      backend: 'cpu' as const,
      width: 2,
      height: 2,
      bounds: { minLng: 0, maxLng: 1, minLat: 0, maxLat: 1 },
      rsrpGrid: new Float32Array([-70, -90, -80, -100]),
      imageDataUrl: '',
      computeMs: 0,
      sectorCount: 1,
      landMask: new Uint8Array([1, 1, 1, 1]),
    };
    expect(sampleCoverageRsrpSmooth(cov, 0, 1)).toBeCloseTo(-70, 5);
    expect(sampleCoverageRsrpSmooth(cov, 1, 0)).toBeCloseTo(-100, 5);
    expect(sampleCoverageRsrpSmooth(cov, 0.5, 0.5)).toBeCloseTo(-85, 5);
    expect(sampleCoverageRsrp(cov, 0, 1)).toBe(-70);
  });

  it('validates pre-baked Burias barangay boundaries (all 44 barangays + seams) and OSM roads GeoJSON', () => {
    const bgyFc = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'burias-barangays.geojson'), 'utf8')
    ) as GeoJSON.FeatureCollection;
    expect(bgyFc.type).toBe('FeatureCollection');

    const polys = bgyFc.features.filter((f) => f.properties?.kind === 'barangay');
    const seams = bgyFc.features.filter((f) => f.properties?.kind === 'barangay-seam');
    const divider = bgyFc.features.filter((f) => f.properties?.kind === 'municipality-divider');

    expect(polys).toHaveLength(BURIAS_BARANGAYS.length);
    const polyIds = new Set(polys.map((f) => String(f.properties?.id)));
    for (const b of BURIAS_BARANGAYS) {
      expect(polyIds.has(b.id), `Missing polygon for barangay ${b.id}`).toBe(true);
    }
    expect(seams.length).toBeGreaterThanOrEqual(1);
    expect(divider.length).toBe(1);

    const roadFc = JSON.parse(
      fs.readFileSync(path.join(DATA_DIR, 'burias-roads.geojson'), 'utf8')
    ) as GeoJSON.FeatureCollection;
    expect(roadFc.type).toBe('FeatureCollection');
    expect(roadFc.features.length).toBeGreaterThan(400);

    const classes = new Set(roadFc.features.map((f) => String(f.properties?.class)));
    expect(classes.has('arterial')).toBe(true);
    expect(classes.has('collector')).toBe(true);
    expect(classes.has('local')).toBe(true);
    expect(classes.has('track')).toBe(true);
  });

  it('decodes pre-baked BRF2 initial RF snapshot quickly with exact 14% -> 16% scorecard parity', async () => {
    const raw = fs.readFileSync(path.join(DATA_DIR, 'burias-initial-rf.brf'));
    const t0 = performance.now();
    const snap = await decodeBrfBuffer(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const decodeMs = performance.now() - t0;

    expect(snap.width).toBe(1024);
    expect(snap.height).toBe(1024);
    expect(snap.beforeGrid.length).toBe(1024 * 1024);
    expect(snap.afterGrid.length).toBe(1024 * 1024);
    expect(decodeMs).toBeLessThan(150);

    let maxAfter = -Infinity;
    for (let i = 0; i < snap.afterGrid.length; i++) {
      if (snap.afterGrid[i] > maxAfter) maxAfter = snap.afterGrid[i];
    }
    expect(maxAfter).toBeGreaterThan(-75);

    const summary = coverageSummary(snap.served);
    expect(summary.before).toBe(14);
    expect(summary.after).toBe(16);
  });
});
