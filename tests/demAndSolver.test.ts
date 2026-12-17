import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BURIAS_BARANGAYS } from '../src/data/barangays';
import { createStandardSiteSectors, STANDARD_SITE } from '../src/data/presets';
import { DEFAULT_K_FACTOR } from '../src/rf/constants';
import { decodeBdemBuffer, sampleDemElevation, type DemGrid } from '../src/rf/demLoader';
import {
  combineCoverageResults,
  computeBarangayScores,
  GpuRfSolver,
} from '../src/rf/gpuSolver';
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

      const scores = computeBarangayScores(BURIAS_BARANGAYS.slice(0, 4), merged);
      for (const s of scores) {
        const total = s.strongPct + s.usablePct + s.outdoorPct + s.deadPct;
        expect(total).toBeGreaterThanOrEqual(98);
        expect(total).toBeLessThanOrEqual(102);
      }
    }
  });
});
