/**
 * Pre-bake the exact default 1024x1024 High-Resolution RF coverage layers
 * (4 existing baseline towers + Site Alpha + Site Bravo on burias-dem-visual.bdem)
 * into a compact binary `public/data/burias-initial-rf.brf` (v1) so cold page loads
 * render the full high-resolution signal map & scorecard in < 1 second with zero GPU stalls,
 * while also pre-seeding GpuRfSolver's per-tower cache for instant subsequent edits.
 *
 * Binary format `.brf` v1:
 *   Header (64 bytes, little-endian):
 *     0..4   : magic "BRF1"
 *     4..6   : uint16 version (1)
 *     6..8   : uint16 layerCount (6)
 *     8..12  : uint32 width (1024)
 *     12..16 : uint32 height (1024)
 *     16..24 : float64 minLng
 *     24..32 : float64 minLat
 *     32..40 : float64 maxLng
 *     40..48 : float64 maxLat
 *     48..52 : float32 minRsrp (-160.0)
 *     52..56 : float32 maxRsrp (-30.0)
 *     56..60 : uint32 metaJsonByteLength
 *     60..64 : uint32 reserved (0)
 *   Meta JSON (metaJsonByteLength bytes, UTF-8):
 *     { signature, towers: [{ id, cacheKey, sectorCount }], resolution, diffStepM, diffMaxSteps }
 *   Payload (deflate-raw compressed):
 *     layerCount consecutive grids of uint16 row-delta encoded quantized RSRP [minRsrp..maxRsrp]
 *     (0.00198 dB precision, matching WebGL2 16-bit RSRP fidelity).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { BURIAS_BARANGAYS, POPULATION_CELLS } from '../src/data/barangays';
import { buildExistingBaselineTowers, existingSiteOf } from '../src/data/existingTowers';
import { createStandardSiteSectors, STANDARD_SITE } from '../src/data/presets';
import { DEFAULT_K_FACTOR } from '../src/rf/constants';
import { decodeBdemBuffer } from '../src/rf/demLoader';
import { combineCoverageList, getSignalResolutionProfile, GpuRfSolver } from '../src/rf/gpuSolver';
import { computePopulationServed } from '../src/rf/servedPopulation';
import { shortTowerName } from '../src/ui/feedText';
import type { ProposedTower, RFEnvironmentConfig } from '../src/types/rf';

const ROOT = process.cwd();
const VIS_DEM_PATH = path.join(ROOT, 'public', 'data', 'burias-dem-visual.bdem');
const OUT_PATH = path.join(ROOT, 'public', 'data', 'burias-initial-rf.brf');

const RF_COVERAGE_BOUNDS = {
  minLng: 122.74,
  minLat: 12.82,
  maxLng: 123.32,
  maxLat: 13.30,
};

const DEFAULT_RF_ENV: RFEnvironmentConfig = {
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
  showRoads: true,
  showBarangayBoundaries: true,
  dramaticRelief: true,
  signalResolution: 'high',
};

const STANDARD_RADIO = {
  bandId: STANDARD_SITE.bandId,
  frequencyMHz: STANDARD_SITE.frequencyMHz,
  txPowerDbm: STANDARD_SITE.txPowerDbm,
  feederLossDb: STANDARD_SITE.feederLossDb,
  mimoGainDb: 0,
  rxSensitivityDbm: STANDARD_SITE.rxSensitivityDbm,
  fadeMarginDb: STANDARD_SITE.fadeMarginDb,
} as const;

const DEFAULT_PROPOSED: ProposedTower[] = [
  {
    id: 'tower-alpha',
    name: 'Site Alpha — San Pascual North Ridge',
    lng: 123.0055,
    lat: 13.1165,
    groundElevationM: 101,
    heightAglM: STANDARD_SITE.heightAglM,
    structureType: 'lattice',
    ...STANDARD_RADIO,
    typhoonExposureNote: '',
    sectors: createStandardSiteSectors('alpha-sec'),
    enabled: true,
    show3DLobes: false,
    color: '#ffffff',
  },
  {
    id: 'tower-bravo',
    name: 'Site Bravo — Central Spine',
    lng: 123.0425,
    lat: 13.0385,
    groundElevationM: 41,
    heightAglM: STANDARD_SITE.heightAglM,
    structureType: 'monopole',
    ...STANDARD_RADIO,
    typhoonExposureNote: '',
    sectors: createStandardSiteSectors('bravo-sec'),
    enabled: true,
    show3DLobes: false,
    color: '#38d9f5',
  },
];

export async function bakeInitialRfPack() {
  const t0 = performance.now();
  const raw = fs.readFileSync(VIS_DEM_PATH);
  const dem = await decodeBdemBuffer(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  const baseline = buildExistingBaselineTowers(dem);
  const allTowers = [...baseline, ...DEFAULT_PROPOSED];
  const prof = getSignalResolutionProfile('high');

  console.log(`Baking ${allTowers.length} towers at ${prof.grid}x${prof.grid} (step ${prof.diffStepM}m, max ${prof.diffMaxSteps})...`);
  const solver = new GpuRfSolver();
  const solved = await solver.solveEach({
    towers: allTowers,
    dem,
    env: DEFAULT_RF_ENV,
    bounds: RF_COVERAGE_BOUNDS,
    resolution: prof.grid,
    diffStepM: prof.diffStepM,
    diffMaxSteps: prof.diffMaxSteps,
  });

  const width = prof.grid;
  const height = prof.grid;
  const covs = solved.map((s) => s.coverage);
  const beforeRes = combineCoverageList(covs.slice(0, baseline.length), 'max-rsrp', true);
  const afterRes = combineCoverageList([beforeRes, ...covs.slice(baseline.length)], 'max-rsrp', true);
  const served = computePopulationServed(
    solved.map(({ tower, coverage }, i) => ({
      tower,
      coverage,
      existing: i < baseline.length,
      ...(i < baseline.length
        ? existingSiteOf(tower.id)
        : { siteId: tower.id, siteName: shortTowerName(tower.name) }),
    })),
    POPULATION_CELLS,
    BURIAS_BARANGAYS,
    'max-rsrp'
  );

  // Quantize before + after to Uint8 at exact 0.25 dB steps [-130 .. -66.25 dBm] with row-delta
  const minRsrp = -130.0;
  const stepDb = 0.25;
  const bytes = new Uint8Array(2 * width * height);
  for (let l = 0; l < 2; l++) {
    const grid = l === 0 ? beforeRes.rsrpGrid : afterRes.rsrpGrid;
    const layerOff = l * width * height;
    for (let row = 0; row < height; row++) {
      const rowOff = row * width;
      let prev = 0;
      for (let col = 0; col < width; col++) {
        const q = Math.max(0, Math.min(255, Math.round((grid[rowOff + col] - minRsrp) / stepDb)));
        bytes[layerOff + rowOff + col] = (q - prev) & 0xff;
        prev = q;
      }
    }
  }

  const meta = {
    resolution: prof.grid,
    diffStepM: prof.diffStepM,
    diffMaxSteps: prof.diffMaxSteps,
    minRsrp,
    stepDb,
    served,
  };
  const compMeta = zlib.deflateRawSync(Buffer.from(JSON.stringify(meta), 'utf8'), { level: 9 });
  const compPayload = zlib.deflateRawSync(
    Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    { level: 9 }
  );

  const header = Buffer.alloc(64);
  header.write('BRF2', 0, 'ascii');
  header.writeUInt16LE(2, 4);
  header.writeUInt16LE(2, 6);
  header.writeUInt32LE(width, 8);
  header.writeUInt32LE(height, 12);
  header.writeDoubleLE(RF_COVERAGE_BOUNDS.minLng, 16);
  header.writeDoubleLE(RF_COVERAGE_BOUNDS.minLat, 24);
  header.writeDoubleLE(RF_COVERAGE_BOUNDS.maxLng, 32);
  header.writeDoubleLE(RF_COVERAGE_BOUNDS.maxLat, 40);
  header.writeFloatLE(minRsrp, 48);
  header.writeFloatLE(stepDb, 52);
  header.writeUInt32LE(compMeta.length, 56);
  header.writeUInt32LE(0, 60);

  const outBuf = Buffer.concat([header, compMeta, compPayload]);
  fs.writeFileSync(OUT_PATH, outBuf);
  const dt = ((performance.now() - t0) / 1000).toFixed(1);
  console.log(
    `Wrote ${path.basename(OUT_PATH)}: before+after (${width}x${height}), ` +
      `${(outBuf.length / 1024).toFixed(1)} KB compressed in ${dt}s`
  );
}
