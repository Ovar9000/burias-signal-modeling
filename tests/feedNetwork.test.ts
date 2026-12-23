import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { createStandardSiteSectors, EXISTING_FEED_SITES, FEED_DISH, FEED_SOURCE_PRESETS, STANDARD_SITE } from '../src/data/presets';
import { analyzeBackhaulLink, backhaulSampleCount, calcDishGainDbi, calcLinkAvailabilityPct } from '../src/rf/backhaul';
import { DEFAULT_K_FACTOR } from '../src/rf/constants';
import { decodeBdemBuffer, sampleDemElevation, type DemGrid } from '../src/rf/demLoader';
import { findRidgePoints, solveFeedNetwork, type LinkCache } from '../src/rf/feedNetwork';
import type { FeedSettings, ProposedTower } from '../src/types/rf';

const SETTINGS: FeedSettings = {
  frequencyGHz: 6,
  bandwidthMHz: 56,
  kFactor: DEFAULT_K_FACTOR,
  rainCondition: 'clear',
  sourceDishHeightAglM: 40,
  sourceByTower: {},
};

const tower = (id: string, lng: number, lat: number, heightAglM = 30): ProposedTower => ({
  id,
  name: `Site ${id} — test`,
  lng,
  lat,
  groundElevationM: 0,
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
  sectors: createStandardSiteSectors(id),
  enabled: true,
  show3DLobes: false,
  color: '#fff',
});

const ALPHA = tower('alpha', 123.0055, 13.1165); // ridge above Poblacion
const BRAVO = tower('bravo', 123.0425, 13.0385); // valley floor
const MAPANIQUE = tower('mapanique', 123.06042, 13.03958); // behind the hills

describe('Feed network: where each tower gets its signal from', () => {
  let dem: DemGrid;
  beforeAll(async () => {
    const raw = fs.readFileSync(path.resolve('public/data/burias-dem-regional.bdem'));
    dem = await decodeBdemBuffer(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  });

  it('puts every mainland source on real high ground', () => {
    for (const s of FEED_SOURCE_PRESETS) expect(sampleDemElevation(dem, s.lng, s.lat), s.id).toBeGreaterThan(110);
  });

  it('samples finely enough to see ridges a coarse profile steps over', () => {
    expect(backhaulSampleCount(35_000)).toBe(701);
    const end = (lng: number, lat: number, dishHeightAglM: number) => ({
      id: '', name: '', lng, lat, groundElevationM: 0, dishHeightAglM, dishGainDbi: 34, txPowerDbm: 28, cableLossDb: 1.5,
    });
    const run = (numSamples?: number) =>
      analyzeBackhaulLink({
        donor: end(123.2404, 13.3169, 45),
        receiver: end(BRAVO.lng, BRAVO.lat, 30),
        ...SETTINGS,
        sampleElevation: (x, y) => sampleDemElevation(dem, x, y),
        numSamples,
      });
    expect(run(96).status).not.toBe('blocked'); // the old fixed count missed the hill
    expect(run().status).toBe('blocked');
  });

  it('feeds both starter towers straight from the mast on the Bolod hill, whatever its height', () => {
    const mast = EXISTING_FEED_SITES.find((s) => s.id === 'existing-bolod-mast')!;
    const assumed = mast.heightAglM;
    try {
      for (const height of [15, 20, assumed, 30]) {
        mast.heightAglM = height; // not known, so the plan must not hang on it
        const net = solveFeedNetwork({ dem, towers: [ALPHA, BRAVO], settings: SETTINGS });
        for (const f of [net.feeds.alpha, net.feeds.bravo]) {
          expect(f.status, `${f.towerId} at ${height} m`).toBe('clear');
          expect(f.relay).toBeNull();
          expect(f.hops[f.hops.length - 1].from.id).toBe(mast.id);
        }
      }
    } finally {
      mast.heightAglM = assumed;
    }
  });

  it('feeds a ridge tower directly and a hidden tower through a relay both ends can see', () => {
    const net = solveFeedNetwork({ dem, towers: [ALPHA, MAPANIQUE], settings: SETTINGS });
    const a = net.feeds.alpha;
    expect(a.status).toBe('clear');
    expect(a.relay).toBeNull();

    const b = net.feeds.mapanique;
    expect(b.status).toBe('clear');
    expect(b.relay).not.toBeNull();
    expect(sampleDemElevation(dem, b.relay!.lng, b.relay!.lat)).toBeGreaterThan(60);
    expect(b.directHeightM === null || b.directHeightM > MAPANIQUE.heightAglM).toBe(true);

    for (const f of [a, b]) {
      expect(f.hops[0].from.kind).toBe('source'); // always traced back to the mainland
      expect(f.hops[0].assumed).toBe(true);
      f.hops.forEach((h, i) => i > 0 && expect(h.from.id).toBe(f.hops[i - 1].to.id));
      expect(f.throughputMbps[0]).toBe(Math.min(...f.hops.map((h) => h.analysis.estimatedThroughputMbps[0])));
      for (const h of f.hops) expect(h.analysis.minClearanceRatio).toBeGreaterThanOrEqual(0.6);
    }
  });

  it('never hangs a dish above the tower that carries it', () => {
    const net = solveFeedNetwork({ dem, towers: [tower('short', 123.0055, 13.1165, 18)], settings: SETTINGS });
    const self = net.nodes.find((n) => n.id === 'short')!;
    expect(self.dishHeightAglM).toBe(18 - FEED_DISH.belowTopM);
  });

  it('follows a chosen source, and breaks a loop when two towers choose each other', () => {
    const viaMainland = solveFeedNetwork({
      dem,
      towers: [ALPHA],
      settings: { ...SETTINGS, sourceByTower: { alpha: 'source-pasacao' } },
    });
    expect(viaMainland.feeds.alpha.hops.map((h) => h.from.id)).toEqual(['source-pasacao']);

    const loop = solveFeedNetwork({
      dem,
      towers: [ALPHA, BRAVO],
      settings: { ...SETTINGS, sourceByTower: { alpha: 'bravo', bravo: 'alpha' } },
    });
    expect(Object.keys(loop.feeds).sort()).toEqual(['alpha', 'bravo']);
    expect(Object.values(loop.feeds).some((f) => f.overrideIgnored)).toBe(true);
  });

  it('is quick enough to follow a tower being dragged', () => {
    const cache: LinkCache = new Map();
    findRidgePoints(dem);
    solveFeedNetwork({ dem, towers: [ALPHA, BRAVO], settings: SETTINGS, cache });
    const t0 = performance.now();
    for (let i = 1; i <= 10; i++) {
      const moved = { ...BRAVO, lng: BRAVO.lng + i * 0.002 };
      solveFeedNetwork({ dem, towers: [ALPHA, moved], settings: SETTINGS, cache });
    }
    expect((performance.now() - t0) / 10).toBeLessThan(60);
  });

  it('matches hand-worked dish gain and fading figures', () => {
    expect(calcDishGainDbi(1.2, 6)).toBeCloseTo(34.95, 1);
    expect(calcDishGainDbi(1.2, 18) - calcDishGainDbi(1.2, 6)).toBeCloseTo(9.54, 1);
    // 35 km over sea, 6 GHz, 40 dB margin: 6e-7 * 4 * 6 * 42875 * 1e-4 = 6.17e-5
    expect(calcLinkAvailabilityPct(35, 6, 40, 1)).toBeCloseTo(99.99383, 4);
    expect(calcLinkAvailabilityPct(35, 6, 0, 1)).toBe(0);
  });
});
