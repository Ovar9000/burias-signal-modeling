import { describe, expect, it } from 'vitest';
import { analyzeBackhaulLink } from '../backhaul';
import { DEFAULT_K_FACTOR } from '../constants';
import { carveKnownWaterways } from '../demLoader';
import {
  calcCost231HataLossDb,
  calcFoliageClutterDb,
  calcFsplDb,
  calcKnifeEdgeLossDb,
  calcModelBaseLossDb,
  calcOkumuraHataLossDb,
  calcPlaneEarthSeaLossDb,
  calcRainFadeDb,
  calcRsrpPerReOffsetDb,
  calcSectorAntennaGainDb,
  calcSlantCanopyClutterDb,
  calcSmoothEarthSphericalDiffDb,
  calcTerrainDiffractionDb,
  calcTerrainEmpiricalLossDb,
  combinePowerDbm,
  dbmToMw,
  diffractionSampleCount,
  mwToDbm,
} from '../propagation';
import { runGoldenBenchmarks } from '../verification';

describe('RF Physics Core & Golden Benchmarks', () => {
  it('passes all live in-app Golden Benchmarks plus diffraction & power-unit edge cases', () => {
    const results = runGoldenBenchmarks();
    expect(results.length).toBeGreaterThanOrEqual(7);
    for (const r of results) {
      expect(r.passed, `Failed benchmark: ${r.name} (got ${r.actual})`).toBe(true);
    }
    // Additional boundary checks not covered by the 7 golden spot checks
    expect(calcKnifeEdgeLossDb(-1.5)).toBe(0);
    expect(calcKnifeEdgeLossDb(2.0)).toBeGreaterThan(18);
    expect(mwToDbm(dbmToMw(-85))).toBeCloseTo(-85, 6);
    expect(combinePowerDbm([-82, -95, -104], 'max-rsrp')).toBe(-82);
  });

  it('scales rain fade, canopy clutter, and empirical Hata models monotonically', () => {
    // Typhoon rain attenuation scales sharply above 3.5 GHz
    const rain = [700, 3500, 11_000, 18_000].map((f) => calcRainFadeDb(35, f, 120));
    expect(rain[0]).toBeLessThan(0.5);
    expect(rain[1]).toBeGreaterThan(rain[0]);
    expect(rain[2]).toBeGreaterThan(15);
    expect(rain[3]).toBeGreaterThan(rain[2]);

    // Over-water clarity beats dense coconut canopy by > 10 dB
    expect(
      calcFoliageClutterDb('dense-coconut', 1800, false, true) -
        calcFoliageClutterDb('dense-coconut', 1800, true, true)
    ).toBeGreaterThan(10);

    // Okumura-Hata & COST-231 Hata distance monotonicity
    expect(calcOkumuraHataLossDb(10, 700, 45, 1.5, 'open')).toBeGreaterThan(
      calcOkumuraHataLossDb(2, 700, 45, 1.5, 'open') + 15
    );
    expect(calcCost231HataLossDb(10, 1800, 45, 1.5, true)).toBeGreaterThan(
      calcCost231HataLossDb(2, 1800, 45, 1.5, true) + 15
    );
  });

  it('applies 3D directional sector azimuth and downtilt roll-off', () => {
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
    expect(boresight).toBeCloseTo(17, 2);
    expect(calcSectorAntennaGainDb(sector, 90, 5)).toBeLessThan(boresight - 15);
    expect(calcSectorAntennaGainDb(sector, 0, 0)).toBeLessThan(boresight - 2);
  });
});

describe('Terrain Diffraction, Coverage Realism & Backhaul Clearance', () => {
  it('models RSRP per-RE offset, land COST-231 open-area, and two-ray sea propagation', () => {
    // Per-RE RSRP power spread
    expect(calcRsrpPerReOffsetDb(20)).toBeCloseTo(30.79, 1);
    expect(calcRsrpPerReOffsetDb(10)).toBeCloseTo(27.78, 1);
    expect(calcRsrpPerReOffsetDb(100, true)).toBeCloseTo(35.15, 1);

    // Hand-computed land COST-231 open-area reference + height sensitivity
    expect(Math.abs(calcTerrainEmpiricalLossDb(5000, 1800, 50, 1.5) - 124.8)).toBeLessThanOrEqual(0.3);
    expect(calcTerrainEmpiricalLossDb(5000, 1800, 10, 1.5)).toBeGreaterThan(
      calcTerrainEmpiricalLossDb(5000, 1800, 80, 1.5)
    );

    // Monotonicity & FSPL floor across distances
    let prev = 0;
    for (const d of [200, 500, 1000, 3000, 8000, 20000]) {
      const loss = calcTerrainEmpiricalLossDb(d, 1800, 30, 1.5);
      expect(loss).toBeGreaterThanOrEqual(calcFsplDb(d, 1800) - 1e-9);
      expect(loss).toBeGreaterThan(prev);
      prev = loss;
    }

    // Two-ray plane-earth sea model reference, FSPL floor, & land-vs-sea gap
    expect(calcPlaneEarthSeaLossDb(17500, 1800, 80, 1.5)).toBeCloseTo(128.14, 1);
    expect(calcTerrainEmpiricalLossDb(17500, 1800, 80, 1.5, true)).toBeCloseTo(128.14, 1);
    expect(calcPlaneEarthSeaLossDb(300, 1800, 80, 1.5)).toBeCloseTo(calcFsplDb(300, 1800), 6);

    const gap = (f: number) =>
      calcTerrainEmpiricalLossDb(17500, f, 80, 1.5) -
      calcTerrainEmpiricalLossDb(17500, f, 80, 1.5, true);
    expect(gap(850)).toBeGreaterThan(2);
    expect(gap(1800)).toBeGreaterThan(gap(850));
    expect(gap(1800)).toBeLessThan(15);
  });

  it('samples ridges at ~50 m spacing and computes multi-edge Deygout diffraction without bulge double-counting', () => {
    expect(diffractionSampleCount(500)).toBe(16);
    expect(diffractionSampleCount(5000)).toBe(100);
    expect(diffractionSampleCount(20000)).toBe(160);

    // Poblacion -> Laurente ridge obstruction
    const n = diffractionSampleCount(6000);
    const ridgeProf = Array.from({ length: n + 1 }, (_, i) => {
      const x = i / n;
      return 20 + 77 * Math.exp(-(((x - 0.5) / 0.12) ** 2));
    });
    expect(calcTerrainDiffractionDb(ridgeProf, 58, 21.5, 6000, 1800, DEFAULT_K_FACTOR).lossDb).toBeGreaterThan(20);

    // 40 km flat ocean curvature smooth-earth Delta-Bullington check
    const flatOcean = Array.from({ length: 41 }, () => 0);
    const oceanDiff = calcTerrainDiffractionDb(flatOcean, 0, 0, 40_000, 5800, DEFAULT_K_FACTOR);
    expect(oceanDiff.maxV).toBeCloseTo(1.465, 2);
    expect(oceanDiff.lossDb).toBeGreaterThan(calcKnifeEdgeLossDb(oceanDiff.maxV));
    expect(oceanDiff.waterFraction).toBeCloseTo(1, 5);

    // Smooth-earth spherical diffraction rises beyond horizon and is zero well inside LOS
    expect(calcSmoothEarthSphericalDiffDb(500, 1800, 50, 1.5)).toBe(0);
    expect(calcSmoothEarthSphericalDiffDb(35_000, 1800, 15, 1.5)).toBeGreaterThan(10);

    // Terrain-empirical model base is exact FSPL (no Hata+diffraction double-counting, zero 1500 MHz jump)
    expect(calcModelBaseLossDb('terrain-empirical', 5000, 1499, 30, 1.5)).toBeCloseTo(
      calcFsplDb(5000, 1499),
      6
    );
    expect(
      calcModelBaseLossDb('terrain-empirical', 5000, 1501, 30, 1.5) -
        calcModelBaseLossDb('terrain-empirical', 5000, 1499, 30, 1.5)
    ).toBeLessThan(0.05);

    // ITU-R P.833 slant-angle canopy clutter: steep look-down loses less than shallow grazing arrival,
    // and water fraction blends over-water bonus smoothly with no coastline cliff
    const grazing = calcSlantCanopyClutterDb('mixed-island', 1800, 1.5, false, 0, true, 0.03);
    const steep = calcSlantCanopyClutterDb('mixed-island', 1800, 1.5, false, 0, true, 0.35);
    expect(grazing).toBeGreaterThan(steep + 3);
    const overSeaLand = calcSlantCanopyClutterDb('mixed-island', 1800, 1.5, false, 0.75, true, 0.05);
    const pureLand = calcSlantCanopyClutterDb('mixed-island', 1800, 1.5, false, 0.0, true, 0.05);
    expect(pureLand - overSeaLand).toBeCloseTo(1.125, 3);
  });

  it('evaluates 35 km Burias Pass microwave backhaul clearance and self-consistent height recommendations', () => {
    const mkEndpoint = (id: string, name: string, lng: number, lat: number, dishHeightAglM: number) => ({
      id,
      name,
      lng,
      lat,
      groundElevationM: 0,
      dishHeightAglM,
      dishGainDbi: 34,
      txPowerDbm: 28,
      cableLossDb: 1.5,
    });
    const runLink = (donorH: number, rxH: number) =>
      analyzeBackhaulLink({
        donor: mkEndpoint('d', 'Balatan', 123.2404, 13.3169, donorH),
        receiver: mkEndpoint('r', 'San Pascual', 122.9821, 13.1267, rxH),
        frequencyGHz: 5.8,
        bandwidthMHz: 40,
        kFactor: DEFAULT_K_FACTOR,
        rainCondition: 'clear',
        sampleElevation: () => 0,
      });

    const clear = runLink(45, 45);
    expect(clear.status).toBe('clear');
    expect(clear.minClearanceRatio).toBeGreaterThanOrEqual(0.6);

    const low = runLink(10, 10);
    expect(low.status).not.toBe('clear');
    expect(low.recommendedReceiverAglM).toBeGreaterThanOrEqual(31);

    const fixed = runLink(low.recommendedDonorAglM, low.recommendedReceiverAglM);
    expect(fixed.status).toBe('clear');
    expect(fixed.minClearanceRatio).toBeGreaterThanOrEqual(0.6);
  });

  it('carves known tidal waterways along the lowest ground without touching adjacent ridges', () => {
    const w = 40;
    const h = 20;
    const bounds = { minLng: 0, maxLng: 0.039, minLat: 0, maxLat: 0.019 };
    const e = new Float32Array(w * h).fill(20);
    for (let y = 2; y < 18; y++) {
      for (let x = 2; x < 12; x++) e[y * w + x] = 0;
      for (let x = 30; x < 40; x++) e[y * w + x] = 0;
      for (let x = 12; x < 30; x++) e[y * w + x] = 3;
    }
    for (let x = 12; x < 30; x++) e[14 * w + x] = 1;
    const lowered = carveKnownWaterways(e, w, h, bounds, [
      { name: 'test', path: [[0.006, 0.01], [0.034, 0.01]], corridorM: 700, widthM: 1 },
    ]);
    expect(lowered).toBeGreaterThan(0);
    for (let x = 12; x < 30; x++) expect(e[14 * w + x]).toBe(0);
    expect(e[9 * w + 20]).toBe(3);
  });
});
