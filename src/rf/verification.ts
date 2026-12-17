import { DEFAULT_K_FACTOR, R_EARTH_M } from './constants';
import {
  calcEarthBulgeM,
  calcFirstFresnelRadiusM,
  calcFsplDb,
  calcKnifeEdgeLossDb,
  combinePowerDbm,
} from './propagation';
import type { BenchmarkCheckResult } from '../types/rf';

/**
 * Live Golden Benchmark Runner — executes the exact same RF physics equations
 * tested by Vitest (`src/rf/__tests__/rfPhysics.test.ts`) so LGU presenters and
 * engineers can verify live PASS/FAIL math integrity inside the app.
 */
export function runGoldenBenchmarks(): BenchmarkCheckResult[] {
  const fspl700_1km = calcFsplDb(1000, 700);
  const fspl700_10km = calcFsplDb(10_000, 700);
  const fspl3500_1km = calcFsplDb(1000, 3500);
  const freqPenalty = fspl3500_1km - fspl700_1km;

  const bulge35km = calcEarthBulgeM(17_500, 17_500, DEFAULT_K_FACTOR, R_EARTH_M);
  const f1_35km_5800 = calcFirstFresnelRadiusM(17_500, 17_500, 5800);
  const f1_60pct = 0.6 * f1_35km_5800;

  const grazingLoss = calcKnifeEdgeLossDb(0);

  // Two equal -80 dBm signals summed in linear mW must equal -76.99 dBm (+3.01 dB), never -160 dBm
  const sumEqual = combinePowerDbm([-80, -80], 'sum-mw');
  const maxServe = combinePowerDbm([-80, -92], 'max-rsrp');

  return [
    {
      id: 'fspl-700-1km',
      name: 'FSPL (700 MHz, 1 km)',
      expected: '89.35 dB',
      actual: `${fspl700_1km.toFixed(2)} dB`,
      tolerance: '± 0.05 dB',
      passed: Math.abs(fspl700_1km - 89.35) <= 0.05,
      formulaRef: 'src/rf/propagation.ts :: calcFsplDb',
    },
    {
      id: 'fspl-700-10km',
      name: 'FSPL Decade Scaling (700 MHz, 10 km)',
      expected: '109.35 dB (+20.00 dB)',
      actual: `${fspl700_10km.toFixed(2)} dB (+${(fspl700_10km - fspl700_1km).toFixed(2)} dB)`,
      tolerance: '± 0.05 dB',
      passed:
        Math.abs(fspl700_10km - 109.35) <= 0.05 &&
        Math.abs(fspl700_10km - fspl700_1km - 20.0) <= 0.01,
      formulaRef: 'src/rf/propagation.ts :: calcFsplDb',
    },
    {
      id: 'fspl-freq-penalty',
      name: 'Frequency Penalty (3500 MHz vs 700 MHz)',
      expected: '+13.98 dB',
      actual: `+${freqPenalty.toFixed(2)} dB`,
      tolerance: '± 0.05 dB',
      passed: Math.abs(freqPenalty - 13.98) <= 0.05,
      formulaRef: 'src/rf/propagation.ts :: calcFsplDb',
    },
    {
      id: 'burias-pass-bulge',
      name: '35 km Burias Pass Earth Bulge (k = 4/3)',
      expected: '18.03 m',
      actual: `${bulge35km.toFixed(2)} m`,
      tolerance: '± 0.10 m',
      passed: Math.abs(bulge35km - 18.03) <= 0.1,
      formulaRef: 'src/rf/propagation.ts :: calcEarthBulgeM',
    },
    {
      id: 'burias-pass-f1',
      name: '35 km @ 5.8 GHz First Fresnel Zone (F1 / 60% F1)',
      expected: '21.27 m / 12.76 m',
      actual: `${f1_35km_5800.toFixed(2)} m / ${f1_60pct.toFixed(2)} m`,
      tolerance: '± 0.10 m',
      passed:
        Math.abs(f1_35km_5800 - 21.27) <= 0.1 && Math.abs(f1_60pct - 12.76) <= 0.1,
      formulaRef: 'src/rf/propagation.ts :: calcFirstFresnelRadiusM',
    },
    {
      id: 'knife-edge-grazing',
      name: 'Knife-Edge Diffraction Grazing Incidence (v = 0)',
      expected: '6.02 dB',
      actual: `${grazingLoss.toFixed(2)} dB`,
      tolerance: '± 0.10 dB',
      passed: Math.abs(grazingLoss - 6.02) <= 0.1,
      formulaRef: 'src/rf/propagation.ts :: calcKnifeEdgeLossDb',
    },
    {
      id: 'linear-mw-summation',
      name: 'Linear mW Power Combination (-80 dBm + -80 dBm)',
      expected: '-76.99 dBm (max: -80.00)',
      actual: `${sumEqual.toFixed(2)} dBm (max: ${maxServe.toFixed(2)})`,
      tolerance: '± 0.05 dB',
      passed: Math.abs(sumEqual - -76.99) <= 0.05 && Math.abs(maxServe - -80) <= 0.01,
      formulaRef: 'src/rf/propagation.ts :: combinePowerDbm',
    },
  ];
}
