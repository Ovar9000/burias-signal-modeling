import type { PopulationCell } from '../data/barangays';
import { getBandPreset } from '../data/presets';
import type {
  BarangayCoverageScore,
  BarangayInfo,
  CombineMode,
  PopulationServed,
  ProposedTower,
  SiteService,
  TowerFeed,
} from '../types/rf';
import { RSRP_TIERS, THERMAL_NOISE_DBM_PER_HZ } from './constants';
import { sampleCoverageRsrp, type CoverageResult } from './gpuSolver';
import { initialBearingDeg, shortestAngleDeltaDeg } from './propagation';

/** One tower and the signal it gives on its own. */
export interface TowerLayer {
  tower: ProposedTower;
  /** Towers of one site are counted together */
  siteId: string;
  siteName: string;
  existing: boolean;
  coverage: CoverageResult;
}

/** Average speed one busy 4G antenna gives everyone on it together, per MHz (NGMN 2011, table 1: 20.5 Mbps in 20 MHz). */
const BUSY_MBPS_PER_MHZ = 20.5 / 20;
/** Speed planned per phone user at the busiest hour (Elnashar 2018, section V: 50 kbps). */
const BUSY_MBPS_PER_USER = 0.05;
/** Rural Filipinos with a smartphone (Nielsen 2025, aged 10 and over). High for a whole population with children. */
const SMARTPHONE_SHARE = 0.91;
/** Outdoor RSRP threshold (dBm) that still leaves usable indoor + 23 dBm handset uplink behind ~12 dB concrete/GI walls. */
export const INDOOR_USABLE_OUTDOOR_RSRP_DBM = -88;

/**
 * Typical rural handset + indoor loss (16 dB: concrete/GI wall + body + UE antenna efficiency) and
 * loaded-network noise+interference floor (7 dB UE NF + 7 dB typical rural IoT/residual load).
 * Anchors a typical -93 dBm rural outdoor cell right at NGMN 2011's 20.5 Mbps / 20 MHz (~450 people/sector).
 */
const EFFECTIVE_HANDSET_LOSS_DB = 16;
const UE_NOISE_FIGURE_AND_IOT_DB = 14; // 7 dB NF + 7 dB loaded IoT/residual interference floor
const LTE_RE_NOISE_DBM = THERMAL_NOISE_DBM_PER_HZ + 10 * Math.log10(15_000) + UE_NOISE_FIGURE_AND_IOT_DB; // -118.24 dBm
const NR_RE_NOISE_DBM = THERMAL_NOISE_DBM_PER_HZ + 10 * Math.log10(30_000) + UE_NOISE_FIGURE_AND_IOT_DB; // -115.23 dBm
const LTE_RE_NOISE_MW = Math.pow(10, LTE_RE_NOISE_DBM / 10);
const NR_RE_NOISE_MW = Math.pow(10, NR_RE_NOISE_DBM / 10);

/**
 * Busy-hour effective spectral efficiency (bps/Hz) from linear SINR using 3GPP TR 36.942 / TR 38.901
 * truncated Shannon scaling (accounting for ~25% control/RS overhead and 70% busy-hour loading).
 */
export function sinrToSpectralEfficiency(sinrLinear: number, isNr = false): number {
  const cappedLin = Math.min(Math.max(sinrLinear, 0), 100); // cap at 20 dB practical RF EVM ceiling
  const raw = 0.34 * Math.log2(1 + cappedLin);
  return Math.max(0.15, Math.min(isNr ? 2.8 : 1.9, raw));
}

/**
 * Who each tower serves, plus SINR- and sector-load-aware busy-hour radio capacity.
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
  const nLayers = layers.length;
  interface InternalSite extends SiteService {
    perBarangay: Float64Array;
    best: number;
    bestLayerIdx: number;
    sinrWeightedSum: number;
    airtimeSum: number;
    sectorPeople: Float64Array;
    sectorAirtime: Float64Array;
    primaryTower: ProposedTower;
    activeSectors: ProposedTower['sectors'];
    isNr: boolean;
    bwMHz: number;
    freqMHz: number;
  }

  const sites: InternalSite[] = [];
  const layerSiteIdx = new Int32Array(nLayers);
  const layerFreq = new Float64Array(nLayers);
  const layerIsExisting = new Uint8Array(nLayers);
  const layerEntries: { id: string; name: string; reach: number }[] = [];

  for (let i = 0; i < nLayers; i++) {
    const l = layers[i];
    let sIdx = sites.findIndex((s) => s.siteId === l.siteId);
    if (sIdx < 0) {
      const activeSectors = l.tower.sectors.filter((s) => s.enabled);
      const secCount = Math.max(1, activeSectors.length);
      const band = getBandPreset(l.tower.bandId);
      const site: InternalSite = {
        siteId: l.siteId,
        name: l.siteName,
        existing: l.existing,
        serves: 0,
        servesToday: 0,
        newlyServed: 0,
        strong: 0,
        indoorServes: 0,
        outdoorOnly: 0,
        reach: 0,
        avgSinrDb: 0,
        estimatedRadioMbps: 0,
        radioBusyHourPeople: 0,
        peakSectorShare: 1,
        towers: [],
        places: [],
        perBarangay: new Float64Array(barangays.length),
        best: -160,
        bestLayerIdx: i,
        sinrWeightedSum: 0,
        airtimeSum: 0,
        sectorPeople: new Float64Array(secCount),
        sectorAirtime: new Float64Array(secCount),
        primaryTower: l.tower,
        activeSectors,
        isNr: l.tower.bandId.startsWith('nr-'),
        bwMHz: band.typicalBandwidthMHz,
        freqMHz: l.tower.frequencyMHz,
      };
      sIdx = sites.length;
      sites.push(site);
    }
    const entry = { id: l.tower.id, name: l.tower.name, reach: 0 };
    sites[sIdx].towers.push(entry);
    layerEntries.push(entry);
    layerSiteIdx[i] = sIdx;
    layerFreq[i] = l.tower.frequencyMHz;
    layerIsExisting[i] = l.existing ? 1 : 0;
  }

  // Head counts per barangay and signal level: [strong, usable, weak, none]
  const nBrgy = barangays.length;
  const mkTally = () =>
    Array.from({ length: nBrgy }, () => ({
      l0: 0,
      l1: 0,
      l2: 0,
      l3: 0,
      people: 0,
      sum: 0,
      best: -160,
    }));
  const before = mkTally();
  const after = mkTally();

  const bounds = layers[0]?.coverage.bounds;
  const refW = layers[0]?.coverage.width ?? 0;
  const refH = layers[0]?.coverage.height ?? 0;
  const uniformGrid =
    bounds !== undefined &&
    refW > 0 &&
    refH > 0 &&
    layers.every(
      (l) =>
        l.coverage.width === refW &&
        l.coverage.height === refH &&
        l.coverage.bounds.minLng === bounds.minLng &&
        l.coverage.bounds.maxLng === bounds.maxLng &&
        l.coverage.bounds.minLat === bounds.minLat &&
        l.coverage.bounds.maxLat === bounds.maxLat
    );
  const grids = uniformGrid ? layers.map((l) => l.coverage.rsrpGrid) : null;
  const invLng = bounds ? (refW - 1) / (bounds.maxLng - bounds.minLng) : 0;
  const invLat = bounds ? (refH - 1) / (bounds.maxLat - bounds.minLat) : 0;
  const isSumMw = combineMode === 'sum-mw';

  // Reusable per-cell layer RSRP buffer (zero allocations in the hot loop)
  const cellLayerRsrp = new Float32Array(nLayers);
  const nSites = sites.length;
  let outside = 0;

  for (let ci = 0; ci < cells.length; ci++) {
    const cell = cells[ci];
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

    let flatIdx = -1;
    if (uniformGrid) {
      let col = Math.round((cell.lng - bounds.minLng) * invLng);
      let row = Math.round((bounds.maxLat - cell.lat) * invLat);
      if (col < 0) col = 0;
      else if (col >= refW) col = refW - 1;
      if (row < 0) row = 0;
      else if (row >= refH) row = refH - 1;
      flatIdx = row * refW + col;
    }

    for (let s = 0; s < nSites; s++) {
      sites[s].best = -160;
      sites[s].bestLayerIdx = -1;
    }

    let bestAll = -160;
    let bestToday = -160;
    let sumMwAll = 0;
    let sumMwToday = 0;
    const people = cell.people;

    for (let i = 0; i < nLayers; i++) {
      const rsrp = grids ? grids[i][flatIdx] : sampleCoverageRsrp(layers[i].coverage, cell.lng, cell.lat);
      cellLayerRsrp[i] = rsrp;

      if (rsrp > bestAll) bestAll = rsrp;
      if (isSumMw && rsrp > -190) sumMwAll += Math.pow(10, rsrp * 0.1);

      if (layerIsExisting[i] === 1) {
        if (rsrp > bestToday) bestToday = rsrp;
        if (isSumMw && rsrp > -190) sumMwToday += Math.pow(10, rsrp * 0.1);
      }

      if (rsrp >= RSRP_TIERS.usableMin) layerEntries[i].reach += people;
      const site = sites[layerSiteIdx[i]];
      if (rsrp > site.best) {
        site.best = rsrp;
        site.bestLayerIdx = i;
      }
    }

    const rsrpAfter = isSumMw ? (sumMwAll > 0 ? 10 * Math.log10(sumMwAll) : -160) : bestAll;
    const rsrpBefore = isSumMw ? (sumMwToday > 0 ? 10 * Math.log10(sumMwToday) : -160) : bestToday;

    // Tally barangay before & after
    const ta = after[cell.barangay];
    if (rsrpAfter >= RSRP_TIERS.strongMin) ta.l0 += people;
    else if (rsrpAfter >= RSRP_TIERS.usableMin) ta.l1 += people;
    else if (rsrpAfter >= RSRP_TIERS.outdoorMin) ta.l2 += people;
    else ta.l3 += people;
    ta.people += people;
    ta.sum += (rsrpAfter > -140 ? rsrpAfter : -140) * people;
    if (rsrpAfter > ta.best) ta.best = rsrpAfter;

    const tb = before[cell.barangay];
    if (rsrpBefore >= RSRP_TIERS.strongMin) tb.l0 += people;
    else if (rsrpBefore >= RSRP_TIERS.usableMin) tb.l1 += people;
    else if (rsrpBefore >= RSRP_TIERS.outdoorMin) tb.l2 += people;
    else tb.l3 += people;
    tb.people += people;
    tb.sum += (rsrpBefore > -140 ? rsrpBefore : -140) * people;
    if (rsrpBefore > tb.best) tb.best = rsrpBefore;

    let servingIdx = -1;
    let servingBest = -Infinity;
    let servingTodayIdx = -1;
    let servingTodayBest = -Infinity;
    for (let s = 0; s < nSites; s++) {
      const site = sites[s];
      if (site.best >= RSRP_TIERS.usableMin) site.reach += people;
      if (site.best > servingBest) {
        servingBest = site.best;
        servingIdx = s;
      }
      if (site.existing && site.best > servingTodayBest) {
        servingTodayBest = site.best;
        servingTodayIdx = s;
      }
    }

    const usableToday = rsrpBefore >= RSRP_TIERS.usableMin;
    if (usableToday && servingTodayIdx >= 0) {
      sites[servingTodayIdx].servesToday += people;
    }

    if (servingIdx >= 0) {
      const serving = sites[servingIdx];
      if (rsrpAfter >= RSRP_TIERS.usableMin) {
        serving.serves += people;
        serving.perBarangay[cell.barangay] += people;
        if (rsrpAfter >= RSRP_TIERS.strongMin) serving.strong += people;
        if (rsrpAfter >= INDOOR_USABLE_OUTDOOR_RSRP_DBM) serving.indoorServes += people;
        if (!usableToday) serving.newlyServed += people;

        // Effective downlink SINR & proportional-fair airtime for capacity sizing
        const srvLayer = serving.bestLayerIdx >= 0 ? serving.bestLayerIdx : 0;
        const srvFreq = layerFreq[srvLayer];
        const sigEffDbm = serving.best - EFFECTIVE_HANDSET_LOSS_DB;
        const sigMw = Math.pow(10, sigEffDbm * 0.1);
        let interMw = 0;
        for (let i = 0; i < nLayers; i++) {
          if (layerSiteIdx[i] === servingIdx) continue;
          if (Math.abs(layerFreq[i] - srvFreq) > 15) continue;
          const r = cellLayerRsrp[i];
          if (r > -145) {
            // Other co-channel site (assume 50% busy-hour activity factor on neighboring cell)
            interMw += 0.5 * Math.pow(10, (r - EFFECTIVE_HANDSET_LOSS_DB) * 0.1);
          }
        }
        const noiseMw = serving.isNr ? NR_RE_NOISE_MW : LTE_RE_NOISE_MW;
        const sinrLin = sigMw / (noiseMw + interMw);
        const sinrDb = Math.max(-6, Math.min(24, 10 * Math.log10(Math.max(sinrLin, 1e-4))));
        const eta = sinrToSpectralEfficiency(sinrLin, serving.isNr);
        const airtime = people / eta;

        serving.sinrWeightedSum += sinrDb * people;
        serving.airtimeSum += airtime;

        // Attribute to best directional sector for multi-sector load-imbalance calculation
        let bestSecIdx = 0;
        if (serving.activeSectors.length > 1) {
          const t = serving.primaryTower;
          const bearing = initialBearingDeg(t.lng, t.lat, cell.lng, cell.lat);
          let bestGain = -Infinity;
          for (let k = 0; k < serving.activeSectors.length; k++) {
            const sec = serving.activeSectors[k];
            let atten = 0;
            if (sec.horizontalBeamwidthDeg < 355) {
              const dPhi = Math.abs(shortestAngleDeltaDeg(bearing, sec.azimuthDeg));
              const hpbw = Math.max(sec.horizontalBeamwidthDeg, 5);
              atten = Math.min(12 * (dPhi / hpbw) * (dPhi / hpbw), 25);
            }
            const g = sec.gainDbi - atten;
            if (g > bestGain) {
              bestGain = g;
              bestSecIdx = k;
            }
          }
        }
        serving.sectorPeople[bestSecIdx] += people;
        serving.sectorAirtime[bestSecIdx] += airtime;
      } else if (rsrpAfter >= RSRP_TIERS.outdoorMin) {
        serving.outdoorOnly += people;
      }
    }
  }

  // Finalize per-site SINR- & sector-load-aware radio capacity
  const mbpsPerResident = BUSY_MBPS_PER_USER * SMARTPHONE_SHARE;
  const finalizedSites: SiteService[] = sites.map((s) => {
    const activeCount = Math.max(1, s.activeSectors.length);
    let avgSinrDb = 0;
    let estimatedRadioMbps = activeCount * s.bwMHz * BUSY_MBPS_PER_MHZ;
    let radioBusyHourPeople = busyHourPeople(activeCount, s.bwMHz);
    let peakSectorShare = 1 / activeCount;

    if (s.serves > 0 && s.airtimeSum > 0) {
      avgSinrDb = Math.round((s.sinrWeightedSum / s.serves) * 10) / 10;
      // Harmonic-mean spectral efficiency per loaded sector & site-wide bottleneck
      let totalRadioMbps = 0;
      let limitingSitePeople = Infinity;
      let maxShare = 0;

      for (let k = 0; k < activeCount; k++) {
        const sp = s.sectorPeople[k];
        if (sp <= 0) {
          // Idle sector still has nominal unloaded capacity for site total, but cannot carry loaded sectors' users
          totalRadioMbps += s.bwMHz * BUSY_MBPS_PER_MHZ;
          continue;
        }
        const etaSec = sp / s.sectorAirtime[k];
        const secMbps = s.bwMHz * etaSec;
        totalRadioMbps += secMbps;
        const share = sp / s.serves;
        if (share > maxShare) maxShare = share;
        const secPeopleCap = secMbps / mbpsPerResident;
        const impliedSiteCap = secPeopleCap / share;
        if (impliedSiteCap < limitingSitePeople) limitingSitePeople = impliedSiteCap;
      }

      estimatedRadioMbps = Math.round(totalRadioMbps * 10) / 10;
      radioBusyHourPeople = Number.isFinite(limitingSitePeople)
        ? Math.round(limitingSitePeople)
        : Math.round(busyHourPeople(activeCount, s.bwMHz));
      peakSectorShare = Math.round(maxShare * 100) / 100;
    }

    const places = Array.from(s.perBarangay, (people, i) => ({ name: barangays[i].name, people }))
      .filter((p) => p.people > 0)
      .sort((a, b) => b.people - a.people);

    return {
      siteId: s.siteId,
      name: s.name,
      existing: s.existing,
      serves: s.serves,
      servesToday: s.servesToday,
      newlyServed: s.newlyServed,
      strong: s.strong,
      indoorServes: s.indoorServes,
      outdoorOnly: s.outdoorOnly,
      reach: s.reach,
      avgSinrDb,
      estimatedRadioMbps,
      radioBusyHourPeople,
      peakSectorShare,
      towers: s.towers,
      places,
    };
  });

  const toScores = (t: ReturnType<typeof mkTally>): BarangayCoverageScore[] => {
    const out: BarangayCoverageScore[] = [];
    for (let i = 0; i < nBrgy; i++) {
      const row = t[i];
      if (row.people === 0) continue; // beyond the edge of the map
      const inv = 100 / row.people;
      out.push({
        barangay: barangays[i],
        people: row.people,
        usablePeople: row.l0 + row.l1,
        strongPct: Math.round(row.l0 * inv),
        usablePct: Math.round(row.l1 * inv),
        outdoorPct: Math.round(row.l2 * inv),
        deadPct: Math.round(row.l3 * inv),
        avgRsrpDbm: Math.round((row.sum / row.people) * 10) / 10,
        bestRsrpDbm: Math.round(row.best * 10) / 10,
      });
    }
    return out;
  };

  return {
    sites: finalizedSites,
    scoresBefore: toScores(before),
    scoresAfter: toScores(after),
    outsidePeople: outside,
  };
}

/** Textbook busy-hour headcount capacity for uniform loading (NGMN 2011 / Elnashar 2018 / Nielsen 2025). */
export function busyHourPeople(antennas: number, bandwidthMHz: number): number {
  return (antennas * bandwidthMHz * BUSY_MBPS_PER_MHZ) / BUSY_MBPS_PER_USER / SMARTPHONE_SHARE;
}

export type CapacityBottleneck = 'ok' | 'radio' | 'sector-imbalance' | 'backhaul' | 'no-backhaul';

export interface SiteCapacitySummary {
  /** Effective residents the tower can keep online at the busiest hour (min of radio & backhaul). */
  effectivePeople: number;
  radioPeople: number;
  backhaulPeople: number | null;
  bottleneck: CapacityBottleneck;
}

/**
 * Combine a site's SINR- & sector-load-aware radio capacity with its backhaul link ceiling.
 */
export function siteBusyHourCapacity(
  site: SiteService,
  tower: ProposedTower,
  feed?: TowerFeed | null
): SiteCapacitySummary {
  const activeSectors = tower.sectors.filter((s) => s.enabled).length;
  const bwMHz = getBandPreset(tower.bandId).typicalBandwidthMHz;
  const radioPeople =
    site.radioBusyHourPeople > 0 ? site.radioBusyHourPeople : Math.round(busyHourPeople(activeSectors, bwMHz));

  let backhaulPeople: number | null = null;
  if (feed) {
    if (feed.status === 'blocked' || feed.throughputMbps[0] <= 0) {
      backhaulPeople = 0;
    } else {
      backhaulPeople = Math.round(feed.throughputMbps[0] / (BUSY_MBPS_PER_USER * SMARTPHONE_SHARE));
    }
  }

  const effectivePeople = backhaulPeople !== null ? Math.min(radioPeople, backhaulPeople) : radioPeople;
  let bottleneck: CapacityBottleneck = 'ok';
  if (backhaulPeople === 0) {
    bottleneck = 'no-backhaul';
  } else if (site.serves > effectivePeople) {
    if (backhaulPeople !== null && backhaulPeople < radioPeople) {
      bottleneck = 'backhaul';
    } else if (activeSectors > 1 && site.peakSectorShare > 0.65) {
      bottleneck = 'sector-imbalance';
    } else {
      bottleneck = 'radio';
    }
  }

  return { effectivePeople, radioPeople, backhaulPeople, bottleneck };
}
