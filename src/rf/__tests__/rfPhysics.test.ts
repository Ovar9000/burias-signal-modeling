import { carveKnownWaterways } from '../demLoader';
import { describe, expect, it } from 'vitest';
import { DEFAULT_K_FACTOR, R_EARTH_M } from '../constants';
import {
  calcCost231HataLossDb,
  calcEarthBulgeM,
  calcFirstFresnelRadiusM,
  calcFoliageClutterDb,
  calcFsplDb,
  calcKnifeEdgeLossDb,
  calcOkumuraHataLossDb,
  calcRainFadeDb,
  calcRsrpPerReOffsetDb,
  calcSectorAntennaGainDb,
  calcTerrainDiffractionDb,
  calcTerrainEmpiricalLossDb,
  calcPlaneEarthSeaLossDb,
  diffractionSampleCount,
  combinePowerDbm,
  dbmToMw,
  mwToDbm,
} from '../propagation';
import { analyzeBackhaulLink } from '../backhaul';
import { runGoldenBenchmarks } from '../verification';

describe('Golden RF Physics Benchmarks (Burias Island Simulator)', () => {
  it('computes exact FSPL(700 MHz, 1 km) = 89.35 dB ± 0.05 dB', () => {
    const loss = calcFsplDb(1000, 700);
    expect(Math.abs(loss - 89.35)).toBeLessThanOrEqual(0.05);
  });

  it('computes exact FSPL(700 MHz, 10 km) = 109.35 dB ± 0.05 dB (+20.00 dB/decade)', () => {
    const loss1km = calcFsplDb(1000, 700);
    const loss10km = calcFsplDb(10_000, 700);
    expect(Math.abs(loss10km - 109.35)).toBeLessThanOrEqual(0.05);
    expect(loss10km - loss1km).toBeCloseTo(20.0, 2);
  });

  it('computes frequency penalty FSPL(3500 MHz) - FSPL(700 MHz) = 13.98 dB ± 0.05 dB', () => {
    const delta = calcFsplDb(5000, 3500) - calcFsplDb(5000, 700);
    expect(Math.abs(delta - 13.98)).toBeLessThanOrEqual(0.05);
  });

  it('computes 35 km Burias Pass over-water 5.8 GHz bulge, F1, and 60% F1 within ±0.1 m', () => {
    const bulge = calcEarthBulgeM(17_500, 17_500, DEFAULT_K_FACTOR, R_EARTH_M);
    const f1 = calcFirstFresnelRadiusM(17_500, 17_500, 5800);
    const f1_60 = 0.6 * f1;

    expect(Math.abs(bulge - 18.03)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(f1 - 21.27)).toBeLessThanOrEqual(0.1);
    expect(Math.abs(f1_60 - 12.76)).toBeLessThanOrEqual(0.1);
    expect(bulge + f1_60).toBeCloseTo(30.79, 1);
  });

  it('computes Knife-Edge Diffraction at grazing incidence (v = 0) = 6.02 dB ± 0.1 dB', () => {
    const loss = calcKnifeEdgeLossDb(0);
    expect(Math.abs(loss - 6.02)).toBeLessThanOrEqual(0.1);
    // Deep clearance gives 0 dB; obstructed ridge produces > 6 dB
    expect(calcKnifeEdgeLossDb(-1.5)).toBe(0);
    expect(calcKnifeEdgeLossDb(2.0)).toBeGreaterThan(18);
  });

  it('combines multi-sector/multi-tower power in linear mW (never adding dBm linearly)', () => {
    expect(mwToDbm(dbmToMw(-85))).toBeCloseTo(-85, 6);
    // Two identical -80 dBm powers double linear power => +3.0103 dB => -76.99 dBm
    const summed = combinePowerDbm([-80, -80], 'sum-mw');
    expect(summed).toBeCloseTo(-76.99, 2);
    // Serving max-RSRP picks strongest sector
    expect(combinePowerDbm([-82, -95, -104], 'max-rsrp')).toBe(-82);
  });

  it('passes all live in-app Golden Benchmark checks', () => {
    const results = runGoldenBenchmarks();
    expect(results.length).toBeGreaterThanOrEqual(7);
    for (const r of results) {
      expect(r.passed, `Failed benchmark: ${r.name} (got ${r.actual})`).toBe(true);
    }
  });
});

describe('Tropical Island Realism & Link Budget Behavior', () => {
  it('models stronger typhoon rain attenuation at 11–18 GHz than 700 MHz', () => {
    const rain700 = calcRainFadeDb(35, 700, 120);
    const rain3500 = calcRainFadeDb(35, 3500, 120);
    const rain11000 = calcRainFadeDb(35, 11_000, 120);
    const rain18000 = calcRainFadeDb(35, 18_000, 120);

    expect(rain700).toBeLessThan(0.5);
    expect(rain3500).toBeGreaterThan(rain700);
    expect(rain11000).toBeGreaterThan(15);
    expect(rain18000).toBeGreaterThan(rain11000);
  });

  it('applies lower clutter over water than dense coconut canopy', () => {
    const overWater = calcFoliageClutterDb('dense-coconut', 1800, true, true);
    const inlandCanopy = calcFoliageClutterDb('dense-coconut', 1800, false, true);
    expect(inlandCanopy - overWater).toBeGreaterThan(10);
  });

  it('computes Okumura-Hata and COST-231 Hata monotonically with distance', () => {
    const h1 = calcOkumuraHataLossDb(2, 700, 45, 1.5, 'open');
    const h2 = calcOkumuraHataLossDb(10, 700, 45, 1.5, 'open');
    expect(h2).toBeGreaterThan(h1 + 15);

    const c1 = calcCost231HataLossDb(2, 1800, 45, 1.5, true);
    const c2 = calcCost231HataLossDb(10, 1800, 45, 1.5, true);
    expect(c2).toBeGreaterThan(c1 + 15);
  });

  it('applies horizontal beamwidth and vertical downtilt roll-off on directional sectors', () => {
    const sector = {
      id: 's1',
      label: 'North Sector',
      azimuthDeg: 0,
      horizontalBeamwidthDeg: 65,
      verticalBeamwidthDeg: 10,
      gainDbi: 17,
      mechanicalTiltDeg: 2,
      electricalTiltDeg: 3,
      enabled: true,
    };
    const boresight = calcSectorAntennaGainDb(sector, 0, 5);
    const offAzimuth = calcSectorAntennaGainDb(sector, 90, 5);
    const overshootHorizon = calcSectorAntennaGainDb(sector, 0, 0);

    expect(boresight).toBeCloseTo(17, 2);
    expect(offAzimuth).toBeLessThan(boresight - 15);
    expect(overshootHorizon).toBeLessThan(boresight - 2);
  });

  it('detects ridge obstruction in multi-edge terrain diffraction and backhaul planner', () => {
    // 10 km link with a 250 m ridge right in the middle
    const profile = Array.from({ length: 41 }, (_, i) => (i === 20 ? 250 : 10));
    const diff = calcTerrainDiffractionDb(profile, 60, 60, 10_000, 5800, DEFAULT_K_FACTOR);
    expect(diff.lossDb).toBeGreaterThan(20);

    // 35 km flat over-water Burias Pass link with 45 m dishes (above 30.8 m combined bulge+0.6F1)
    const clearAnalysis = analyzeBackhaulLink({
      donor: {
        id: 'd',
        name: 'Balatan',
        lng: 123.2404,
        lat: 13.3169,
        groundElevationM: 0,
        dishHeightAglM: 45,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      receiver: {
        id: 'r',
        name: 'San Pascual',
        lng: 122.9821,
        lat: 13.1267,
        groundElevationM: 0,
        dishHeightAglM: 45,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      frequencyGHz: 5.8,
      bandwidthMHz: 40,
      kFactor: DEFAULT_K_FACTOR,
      rainCondition: 'clear',
      sampleElevation: () => 0,
    });
    expect(clearAnalysis.status).toBe('clear');
    expect(clearAnalysis.minClearanceRatio).toBeGreaterThanOrEqual(0.6);

    // Same 35 km over-water link at only 10 m AGL should fail clearance due to Earth bulge + Fresnel
    const lowAnalysis = analyzeBackhaulLink({
      donor: {
        id: 'd',
        name: 'Low Donor',
        lng: 123.2404,
        lat: 13.3169,
        groundElevationM: 0,
        dishHeightAglM: 10,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      receiver: {
        id: 'r',
        name: 'Low Rx',
        lng: 122.9821,
        lat: 13.1267,
        groundElevationM: 0,
        dishHeightAglM: 10,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      frequencyGHz: 5.8,
      bandwidthMHz: 40,
      kFactor: DEFAULT_K_FACTOR,
      rainCondition: 'clear',
      sampleElevation: () => 0,
    });
    expect(lowAnalysis.status).not.toBe('clear');
    expect(lowAnalysis.recommendedReceiverAglM).toBeGreaterThanOrEqual(31);

    // Applying recommended dish heights must actually clear 60% F1!
    const fixedAnalysis = analyzeBackhaulLink({
      donor: {
        id: 'd',
        name: 'Raised Donor',
        lng: 123.2404,
        lat: 13.3169,
        groundElevationM: 0,
        dishHeightAglM: lowAnalysis.recommendedDonorAglM,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      receiver: {
        id: 'r',
        name: 'Raised Rx',
        lng: 122.9821,
        lat: 13.1267,
        groundElevationM: 0,
        dishHeightAglM: lowAnalysis.recommendedReceiverAglM,
        dishGainDbi: 34,
        txPowerDbm: 28,
        cableLossDb: 1.5,
      },
      frequencyGHz: 5.8,
      bandwidthMHz: 40,
      kFactor: DEFAULT_K_FACTOR,
      rainCondition: 'clear',
      sampleElevation: () => 0,
    });
    expect(fixedAnalysis.status).toBe('clear');
    expect(fixedAnalysis.minClearanceRatio).toBeGreaterThanOrEqual(0.6);
  });

  it('does not double-count Earth bulge on secondary Deygout sub-paths', () => {
    // 40 km flat ocean with 0 m endpoints -> midpoint bulge 23.54 m is dominant;
    // quarter-path sub-chord still has +5.89 m positive curvature obstruction, so total loss > single-edge
    const flatOcean = Array.from({ length: 41 }, () => 0);
    const diff = calcTerrainDiffractionDb(flatOcean, 0, 0, 40_000, 5800, DEFAULT_K_FACTOR);
    expect(diff.maxV).toBeCloseTo(1.465, 2);
    expect(diff.lossDb).toBeGreaterThan(calcKnifeEdgeLossDb(diff.maxV));
  });
});

describe('Coverage realism (RSRP definition, terrain-aware loss)', () => {
  it('spreads total power over resource elements: 20 MHz LTE RSRP is 30.79 dB below total EIRP', () => {
    expect(calcRsrpPerReOffsetDb(20)).toBeCloseTo(30.79, 1); // 100 RB x 12 subcarriers
    expect(calcRsrpPerReOffsetDb(10)).toBeCloseTo(27.78, 1); // 50 RB
    expect(calcRsrpPerReOffsetDb(100, true)).toBeCloseTo(35.15, 1); // NR 273 RB @ 30 kHz
  });

  it('matches hand-computed COST-231 open-area loss (1800 MHz, 5 km, 50 m effective height) = 124.8 dB', () => {
    const loss = calcTerrainEmpiricalLossDb(5000, 1800, 50, 1.5);
    expect(Math.abs(loss - 124.8)).toBeLessThanOrEqual(0.3);
  });

  it('never predicts less loss than free space, and loss grows with distance', () => {
    let prev = 0;
    for (const d of [200, 500, 1000, 3000, 8000, 20000]) {
      const loss = calcTerrainEmpiricalLossDb(d, 1800, 30, 1.5);
      expect(loss).toBeGreaterThanOrEqual(calcFsplDb(d, 1800) - 1e-9);
      expect(loss).toBeGreaterThan(prev);
      prev = loss;
    }
  });

  it('a lower effective antenna (tower below the receiver ground) loses more', () => {
    expect(calcTerrainEmpiricalLossDb(5000, 1800, 10, 1.5)).toBeGreaterThan(
      calcTerrainEmpiricalLossDb(5000, 1800, 80, 1.5)
    );
  });

  it('over open sea uses the two-ray plane-earth model: 17.5 km, 80 m mast, 1.5 m receiver = 128.14 dB', () => {
    expect(calcPlaneEarthSeaLossDb(17500, 1800, 80, 1.5)).toBeCloseTo(128.14, 1);
    expect(calcTerrainEmpiricalLossDb(17500, 1800, 80, 1.5, true)).toBeCloseTo(128.14, 1);
    // Close in, before the two-ray breakpoint, it never beats free space
    expect(calcPlaneEarthSeaLossDb(300, 1800, 80, 1.5)).toBeCloseTo(calcFsplDb(300, 1800), 6);
  });

  it('sea paths lose less than the land open-area model, more so at higher frequency', () => {
    const gap = (f: number) =>
      calcTerrainEmpiricalLossDb(17500, f, 80, 1.5) - calcTerrainEmpiricalLossDb(17500, f, 80, 1.5, true);
    expect(gap(850)).toBeGreaterThan(2);
    expect(gap(1800)).toBeGreaterThan(gap(850));
    expect(gap(1800)).toBeLessThan(15);
  });

  it('samples terrain about every 50 m so narrow ridges are not skipped', () => {
    expect(diffractionSampleCount(500)).toBe(16);
    expect(diffractionSampleCount(5000)).toBe(100);
    expect(diffractionSampleCount(20000)).toBe(160);
  });

  it('a 97 m ridge between a 58 m tower top and a valley receiver blocks 1800 MHz heavily', () => {
    // Poblacion -> Laurente-like profile: 6 km, ridge mid-path, receiver in a 20 m valley
    const n = diffractionSampleCount(6000);
    const profile = Array.from({ length: n + 1 }, (_, i) => {
      const x = i / n;
      return 20 + 77 * Math.exp(-(((x - 0.5) / 0.12) ** 2));
    });
    const diff = calcTerrainDiffractionDb(profile, 58, 21.5, 6000, 1800, DEFAULT_K_FACTOR);
    expect(diff.lossDb).toBeGreaterThan(20);
  });
});

describe('Elevation cleanup', () => {
  it('carves a known channel along the lowest ground, joining a lagoon to the sea', () => {
    // 40 x 20 grid over a 0.04 x 0.02 degree box: lagoon on the left, sea on the right,
    // a 3 m ridge between them with a low (1 m) gap on row 14 that the channel should use.
    const w = 40;
    const h = 20;
    const bounds = { minLng: 0, maxLng: 0.039, minLat: 0, maxLat: 0.019 };
    const e = new Float32Array(w * h).fill(20);
    for (let y = 2; y < 18; y++) {
      for (let x = 2; x < 12; x++) e[y * w + x] = 0; // lagoon
      for (let x = 30; x < 40; x++) e[y * w + x] = 0; // sea
      for (let x = 12; x < 30; x++) e[y * w + x] = 3; // low ridge
    }
    for (let x = 12; x < 30; x++) e[14 * w + x] = 1; // tidal gap
    const lowered = carveKnownWaterways(e, w, h, bounds, [
      { name: 'test', path: [[0.006, 0.01], [0.034, 0.01]], corridorM: 700, widthM: 1 },
    ]);
    expect(lowered).toBeGreaterThan(0);
    // The gap row is now water all the way across; the ridge elsewhere is untouched.
    for (let x = 12; x < 30; x++) expect(e[14 * w + x]).toBe(0);
    expect(e[9 * w + 20]).toBe(3);
  });
});
