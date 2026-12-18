import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { BURIAS_BARANGAYS, POPULATION_CELLS } from '../src/data/barangays';
import { buildExistingBaselineTowers, existingSiteOf } from '../src/data/existingTowers';
import { createStandardSiteSectors, STANDARD_SITE } from '../src/data/presets';
import { DEFAULT_K_FACTOR, RSRP_TIERS } from '../src/rf/constants';
import { decodeBdemBuffer, type DemGrid } from '../src/rf/demLoader';
import { combineCoverageResults, GpuRfSolver, sampleCoverageRsrp, type CoverageResult } from '../src/rf/gpuSolver';
import {
  busyHourPeople,
  computePopulationServed,
  siteBusyHourCapacity,
  type TowerLayer,
} from '../src/rf/servedPopulation';
import type { BarangayInfo, ProposedTower, RFEnvironmentConfig, TowerFeed } from '../src/types/rf';

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

const tower = (id: string, lng = 0, lat = 0): ProposedTower => ({
  id,
  name: id,
  lng,
  lat,
  groundElevationM: 0,
  heightAglM: 30,
  structureType: 'lattice',
  bandId: STANDARD_SITE.bandId,
  frequencyMHz: STANDARD_SITE.frequencyMHz,
  txPowerDbm: STANDARD_SITE.txPowerDbm,
  feederLossDb: STANDARD_SITE.feederLossDb,
  mimoGainDb: 0,
  rxSensitivityDbm: STANDARD_SITE.rxSensitivityDbm,
  fadeMarginDb: STANDARD_SITE.fadeMarginDb,
  typhoonExposureNote: '',
  sectors: createStandardSiteSectors(id),
  enabled: true,
  show3DLobes: false,
  color: '#fff',
});

describe('Census data', () => {
  it('adds up to the official 2020 totals, barangay by barangay', () => {
    const total = (m: string) => sum(BURIAS_BARANGAYS.filter((b) => b.municipality === m).map((b) => b.people));
    expect(BURIAS_BARANGAYS).toHaveLength(44);
    expect(total('San Pascual')).toBe(44_449);
    expect(total('Claveria')).toBe(42_142);

    const placed = BURIAS_BARANGAYS.map(() => 0);
    for (const c of POPULATION_CELLS) placed[c.barangay] += c.people;
    expect(placed).toEqual(BURIAS_BARANGAYS.map((b) => b.people));
  });
});

describe('Giving people to towers', () => {
  const bounds = { minLng: 0, maxLng: 3, minLat: 0, maxLat: 1 };
  /** Four places in a row, with the signal given at each */
  const layer = (siteId: string, existing: boolean, signal: number[]): TowerLayer => ({
    tower: tower(`${siteId}-${signal[0]}`),
    siteId,
    siteName: siteId,
    existing,
    coverage: {
      width: 4,
      height: 1,
      bounds,
      rsrpGrid: new Float32Array(signal),
    } as CoverageResult,
  });
  const barangays: BarangayInfo[] = [
    { id: 'a', name: 'A', municipality: 'San Pascual', lng: 0, lat: 0, people: 110 },
    { id: 'b', name: 'B', municipality: 'San Pascual', lng: 0, lat: 0, people: 1100 },
    { id: 'c', name: 'C', municipality: 'Claveria', lng: 0, lat: 0, people: 7 },
  ];
  const cell = (lng: number, barangay: number, people: number) => ({ lng, lat: 0.5, barangay, people });
  const cells = [cell(0, 0, 10), cell(1, 0, 100), cell(2, 1, 1000), cell(3, 1, 100), cell(9, 2, 7)];

  const served = computePopulationServed(
    [
      layer('town', true, [-80, -100, -120, -120]), // Globe
      layer('town', true, [-70, -110, -97, -120]), // Smart
      layer('new', false, [-90, -80, -95, -98]),
    ],
    cells,
    barangays,
    'max-rsrp'
  );
  const town = served.sites.find((s) => s.siteId === 'town')!;
  const fresh = served.sites.find((s) => s.siteId === 'new')!;

  it('counts each person once, at the strongest usable site', () => {
    expect(town).toMatchObject({ serves: 10, servesToday: 1110, newlyServed: 0, reach: 1110 });
    expect(fresh).toMatchObject({ serves: 1200, servesToday: 0, newlyServed: 100, strong: 100, reach: 1210 });
    expect(fresh.places).toEqual([{ name: 'B', people: 1100 }, { name: 'A', people: 100 }]);
  });

  it('keeps towers of different networks apart only in what each one reaches', () => {
    expect(town.towers.map((t) => t.reach)).toEqual([110, 1010]);
  });

  it('scores barangays by people, and leaves out those past the map edge', () => {
    expect(served.outsidePeople).toBe(7);
    expect(served.scoresAfter.map((s) => s.barangay.id)).toEqual(['a', 'b']);
    expect(served.scoresBefore[1]).toMatchObject({ people: 1100, usablePeople: 1000, usablePct: 91, deadPct: 9 });
    expect(served.scoresAfter[1]).toMatchObject({ people: 1100, usablePeople: 1100, usablePct: 100, deadPct: 0 });
  });

  it('sizes an antenna for the busiest hour', () => {
    // 20.5 Mbps shared at 50 kbps each is 410 phone users, or about 450 residents
    expect(busyHourPeople(1, 20)).toBeCloseTo(450.5, 0);
    expect(busyHourPeople(3, 20)).toBeCloseTo(3 * busyHourPeople(1, 20), 6);
  });

  it('scales radio capacity by SINR, penalizes lopsided directional sectors, and respects backhaul limits', () => {
    const strongServed = computePopulationServed(
      [layer('strong', false, [-75, -75, -75, -75])],
      [cell(0, 0, 500)],
      barangays,
      'max-rsrp'
    ).sites[0];
    const edgeServed = computePopulationServed(
      [layer('edge', false, [-99, -99, -99, -99])],
      [cell(0, 0, 500)],
      barangays,
      'max-rsrp'
    ).sites[0];
    // Strong-signal homes use far less airtime per bit than cell-edge homes
    expect(strongServed.indoorServes).toBe(500);
    expect(edgeServed.indoorServes).toBe(0);
    expect(strongServed.avgSinrDb).toBeGreaterThan(edgeServed.avgSinrDb + 10);
    expect(strongServed.radioBusyHourPeople).toBeGreaterThan(edgeServed.radioBusyHourPeople * 1.5);

    // 3-sector directional site: balanced population gives ~3x capacity, lopsided population hits 1-sector ceiling
    const triTower: ProposedTower = {
      ...tower('tri', 1.5, 0.5),
      sectors: [0, 120, 240].map((az, i) => ({
        id: `s-${i}`,
        label: `S${i}`,
        azimuthDeg: az,
        horizontalBeamwidthDeg: 65,
        verticalBeamwidthDeg: 10,
        gainDbi: 17,
        mechanicalTiltDeg: 1,
        electricalTiltDeg: 2,
        enabled: true,
      })),
    };
    const triCov = { width: 4, height: 1, bounds, rsrpGrid: new Float32Array([-80, -80, -80, -80]) } as CoverageResult;
    const triLayer: TowerLayer = { tower: triTower, siteId: 'tri', siteName: 'Tri', existing: false, coverage: triCov };
    const balanced = computePopulationServed(
      [triLayer],
      [
        { lng: 1.5, lat: 0.9, barangay: 0, people: 300 }, // North -> 0° sector
        { lng: 2.0, lat: 0.2, barangay: 0, people: 300 }, // SE -> 120° sector
        { lng: 1.0, lat: 0.2, barangay: 0, people: 300 }, // SW -> 240° sector
      ],
      barangays,
      'max-rsrp'
    ).sites[0];
    const lopsided = computePopulationServed(
      [triLayer],
      [{ lng: 1.5, lat: 0.9, barangay: 0, people: 900 }], // All 900 in North 0° sector
      barangays,
      'max-rsrp'
    ).sites[0];
    expect(balanced.peakSectorShare).toBeLessThan(0.4);
    expect(lopsided.peakSectorShare).toBeCloseTo(1.0, 2);
    expect(balanced.radioBusyHourPeople).toBeGreaterThan(lopsided.radioBusyHourPeople * 2.5);

    // Backhaul ceiling caps effective busy-hour people & flags blocked / degraded dish feeds
    const blockedFeed = { status: 'blocked', throughputMbps: [0, 0] } as TowerFeed;
    const slowFeed = { status: 'marginal', throughputMbps: [10, 20] } as TowerFeed;
    expect(siteBusyHourCapacity(strongServed, tower('strong'), blockedFeed)).toMatchObject({
      effectivePeople: 0,
      bottleneck: 'no-backhaul',
    });
    const slowCap = siteBusyHourCapacity(strongServed, tower('strong'), slowFeed);
    expect(slowCap.bottleneck).toBe('backhaul');
    expect(slowCap.effectivePeople).toBeLessThan(strongServed.radioBusyHourPeople);
  });
});

describe('The default plan on real terrain', () => {
  const env: RFEnvironmentConfig = {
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
    terrainExaggeration: 2,
    showContours: true,
    dramaticRelief: true,
  };
  const bounds = { minLng: 122.74, minLat: 12.82, maxLng: 123.32, maxLat: 13.3 };
  let layers: TowerLayer[];

  beforeAll(async () => {
    const raw = fs.readFileSync(path.resolve('public/data/burias-dem-regional.bdem'));
    const dem: DemGrid = await decodeBdemBuffer(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    const existing = buildExistingBaselineTowers(dem);
    const solved = await new GpuRfSolver().solveEach({
      towers: [...existing, tower('alpha', 123.0055, 13.1165), tower('bravo', 123.0425, 13.0385)],
      dem,
      env,
      bounds,
      resolution: 160,
    });
    layers = solved.map(({ tower: t, coverage }, i) => ({
      tower: t,
      coverage,
      existing: i < existing.length,
      ...(i < existing.length ? existingSiteOf(t.id) : { siteId: t.id, siteName: t.id }),
    }));
  });

  it('adds up to everyone with usable signal on the combined map', () => {
    const served = computePopulationServed(layers, POPULATION_CELLS, BURIAS_BARANGAYS, 'max-rsrp');
    const combined = layers.map((l) => l.coverage).reduce((a, b) => combineCoverageResults(a, b, 'max-rsrp'));
    const usable = sum(
      POPULATION_CELLS.filter((c) => sampleCoverageRsrp(combined, c.lng, c.lat) >= RSRP_TIERS.usableMin).map((c) => c.people)
    );
    expect(sum(served.sites.map((s) => s.serves))).toBe(usable);
    expect(sum(served.scoresAfter.map((s) => s.usablePeople))).toBe(usable);

    const today = sum(served.scoresBefore.map((s) => s.usablePeople));
    expect(sum(served.sites.map((s) => s.servesToday))).toBe(today);
    expect(sum(served.sites.map((s) => s.newlyServed))).toBe(usable - today);
    expect(sum(served.scoresAfter.map((s) => s.people)) + served.outsidePeople).toBe(44_449 + 42_142);
    // San Pascual lies wholly inside the map
    expect(sum(served.scoresAfter.filter((s) => s.barangay.municipality === 'San Pascual').map((s) => s.people))).toBe(44_449);
  });
});
