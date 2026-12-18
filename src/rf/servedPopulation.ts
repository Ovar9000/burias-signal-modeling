import type { PopulationCell } from '../data/barangays';
import type {
  BarangayCoverageScore,
  BarangayInfo,
  CombineMode,
  PopulationServed,
  ProposedTower,
  SiteService,
} from '../types/rf';
import { RSRP_TIERS } from './constants';
import { sampleCoverageRsrp, type CoverageResult } from './gpuSolver';
import { combinePowerDbm } from './propagation';

/** One tower and the signal it gives on its own. */
export interface TowerLayer {
  tower: ProposedTower;
  /** Towers of one site are counted together */
  siteId: string;
  siteName: string;
  existing: boolean;
  coverage: CoverageResult;
}

/**
 * Who each tower serves.
 *
 * Every ~90 m cell of people is given to the site with the strongest signal there, provided the signal
 * is usable (the same limit as the map: -100 dBm). So nobody is counted twice, and the sites add up to the total.
 *
 * Town towers standing together belong to different networks. A Globe phone cannot use a Smart tower, so
 * splitting people between them by signal strength would mean nothing: they are one site here.
 */
export function computePopulationServed(
  layers: TowerLayer[],
  cells: PopulationCell[],
  barangays: BarangayInfo[],
  combineMode: CombineMode
): PopulationServed {
  const sites: (SiteService & { perBarangay: Float64Array; best: number })[] = [];
  const siteOf = layers.map((l) => {
    let site = sites.find((s) => s.siteId === l.siteId);
    if (!site) {
      site = {
        siteId: l.siteId,
        name: l.siteName,
        existing: l.existing,
        serves: 0,
        servesToday: 0,
        newlyServed: 0,
        strong: 0,
        reach: 0,
        towers: [],
        places: [],
        perBarangay: new Float64Array(barangays.length),
        best: -160,
      };
      sites.push(site);
    }
    site.towers.push({ id: l.tower.id, name: l.tower.name, reach: 0 });
    return { site, entry: site.towers[site.towers.length - 1] };
  });

  // Head counts per barangay and signal level: [strong, usable, weak, none]
  const tally = () => barangays.map(() => ({ levels: [0, 0, 0, 0], people: 0, sum: 0, best: -160 }));
  const before = tally();
  const after = tally();
  const add = (t: ReturnType<typeof tally>[number], rsrp: number, people: number) => {
    const level =
      rsrp >= RSRP_TIERS.strongMin ? 0 : rsrp >= RSRP_TIERS.usableMin ? 1 : rsrp >= RSRP_TIERS.outdoorMin ? 2 : 3;
    t.levels[level] += people;
    t.people += people;
    t.sum += Math.max(rsrp, -140) * people;
    t.best = Math.max(t.best, rsrp);
  };

  const bounds = layers[0]?.coverage.bounds;
  let outside = 0;
  const all: number[] = [];
  const today: number[] = [];

  for (const cell of cells) {
    if (
      !bounds ||
      cell.lng < bounds.minLng ||
      cell.lng > bounds.maxLng ||
      cell.lat < bounds.minLat ||
      cell.lat > bounds.maxLat
    ) {
      outside += cell.people;
      continue;
    }
    all.length = 0;
    today.length = 0;
    for (const s of sites) s.best = -160;
    for (let i = 0; i < layers.length; i++) {
      const rsrp = sampleCoverageRsrp(layers[i].coverage, cell.lng, cell.lat);
      all.push(rsrp);
      if (layers[i].existing) today.push(rsrp);
      if (rsrp >= RSRP_TIERS.usableMin) siteOf[i].entry.reach += cell.people;
      if (rsrp > siteOf[i].site.best) siteOf[i].site.best = rsrp;
    }
    const rsrpAfter = combinePowerDbm(all, combineMode);
    const rsrpBefore = combinePowerDbm(today, combineMode);
    add(after[cell.barangay], rsrpAfter, cell.people);
    add(before[cell.barangay], rsrpBefore, cell.people);

    let serving: (typeof sites)[number] | null = null;
    let servingToday: (typeof sites)[number] | null = null;
    for (const s of sites) {
      if (s.best >= RSRP_TIERS.usableMin) s.reach += cell.people;
      if (!serving || s.best > serving.best) serving = s;
      if (s.existing && (!servingToday || s.best > servingToday.best)) servingToday = s;
    }
    const usableToday = rsrpBefore >= RSRP_TIERS.usableMin;
    if (usableToday && servingToday) servingToday.servesToday += cell.people;
    if (rsrpAfter >= RSRP_TIERS.usableMin && serving) {
      serving.serves += cell.people;
      serving.perBarangay[cell.barangay] += cell.people;
      if (rsrpAfter >= RSRP_TIERS.strongMin) serving.strong += cell.people;
      if (!usableToday) serving.newlyServed += cell.people;
    }
  }

  const scores = (t: ReturnType<typeof tally>): BarangayCoverageScore[] =>
    t.flatMap(({ levels, people, sum, best }, i) => {
      if (people === 0) return []; // beyond the edge of the map
      const pct = levels.map((n) => Math.round((n / people) * 100));
      return [
        {
          barangay: barangays[i],
          people,
          usablePeople: levels[0] + levels[1],
          strongPct: pct[0],
          usablePct: pct[1],
          outdoorPct: pct[2],
          deadPct: pct[3],
          avgRsrpDbm: Math.round((sum / people) * 10) / 10,
          bestRsrpDbm: Math.round(best * 10) / 10,
        },
      ];
    });

  return {
    sites: sites.map(({ perBarangay, best: _best, ...site }) => ({
      ...site,
      places: Array.from(perBarangay, (people, i) => ({ name: barangays[i].name, people }))
        .filter((p) => p.people > 0)
        .sort((a, b) => b.people - a.people),
    })),
    scoresBefore: scores(before),
    scoresAfter: scores(after),
    outsidePeople: outside,
  };
}

/** Average speed one busy 4G antenna gives everyone on it together, per MHz (NGMN 2011, table 1: 20.5 Mbps in 20 MHz). */
const BUSY_MBPS_PER_MHZ = 20.5 / 20;
/** Speed planned per phone user at the busiest hour (Elnashar 2018, section V: 50 kbps). */
const BUSY_MBPS_PER_USER = 0.05;
/** Rural Filipinos with a smartphone (Nielsen 2025, aged 10 and over). High for a whole population with children. */
const SMARTPHONE_SHARE = 0.91;

/** How many residents a tower's antennas can keep online at the busiest hour, before its signal is shared too thinly. */
export function busyHourPeople(antennas: number, bandwidthMHz: number): number {
  return (antennas * bandwidthMHz * BUSY_MBPS_PER_MHZ) / BUSY_MBPS_PER_USER / SMARTPHONE_SHARE;
}
