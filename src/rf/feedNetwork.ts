import {
  EXISTING_FEED_SITES,
  FEED_DISH,
  FEED_SOURCE_PRESETS,
  feedTxPowerDbm,
  type FeedSitePreset,
} from '../data/presets';
import { analyzeBackhaulLink, calcDishGainDbi } from './backhaul';
import { sampleDemElevation, type DemGrid } from './demLoader';
import { calcEarthBulgeM, calcFirstFresnelRadiusM, haversineDistanceM } from './propagation';
import type {
  BackhaulLinkAnalysis,
  FeedHop,
  FeedNetwork,
  FeedNode,
  FeedNodeKind,
  FeedSettings,
  ProposedTower,
  TowerFeed,
} from '../types/rf';

/**
 * Works out where every new tower gets its signal from.
 *
 * Each tower looks for a clear dish-to-dish path to something already connected: a town tower on
 * air, a mainland hill, or another new tower. If hills block all of them, it looks for a ridge
 * that can see both ends and puts a relay there. Every accepted path is checked against the
 * elevation grid with Earth curvature and the 60% first Fresnel zone.
 */

/** Longest dish link considered (km). */
const MAX_HOP_KM = 60;
/** Farthest a relay may stand from the tower it serves (km). */
const MAX_RELAY_REACH_KM = 12;
/** A relay this close to either end would not get around anything. */
const MIN_RELAY_GAP_KM = 0.5;
/** Building a relay costs about as much as this many extra hops. */
const RELAY_COST = 2.5;
const MAX_TOWER_HEIGHT_M = 80;

/** Burias Island only, so a relay never lands on the mainland. */
const RELAY_AREA = { minLng: 122.93, maxLng: 123.33, minLat: 12.82, maxLat: 13.17 };

interface RidgePoint {
  lng: number;
  lat: number;
  elevationM: number;
}

const ridgeCache = new WeakMap<DemGrid, RidgePoint[]>();

/** Local high points on the island, about one per ridge top. */
export function findRidgePoints(dem: DemGrid): RidgePoint[] {
  const cached = ridgeCache.get(dem);
  if (cached) return cached;

  const { bounds, width, height, elevations } = dem;
  const colAt = (lng: number) =>
    Math.round(((lng - bounds.minLng) / (bounds.maxLng - bounds.minLng)) * (width - 1));
  const rowAt = (lat: number) =>
    Math.round(((bounds.maxLat - lat) / (bounds.maxLat - bounds.minLat)) * (height - 1));
  const c0 = Math.max(0, colAt(RELAY_AREA.minLng));
  const c1 = Math.min(width - 1, colAt(RELAY_AREA.maxLng));
  const r0 = Math.max(0, rowAt(RELAY_AREA.maxLat));
  const r1 = Math.min(height - 1, rowAt(RELAY_AREA.minLat));

  const cell = Math.max(2, Math.round((width * 0.0055) / (bounds.maxLng - bounds.minLng))); // ~600 m
  const cols = Math.max(0, Math.ceil((c1 - c0) / cell));
  const rows = Math.max(0, Math.ceil((r1 - r0) / cell));
  const peaks = new Int32Array(cols * rows).fill(-1);
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      let best = 60; // lower ground is not worth a relay
      for (let y = r0 + gy * cell; y < Math.min(r1, r0 + (gy + 1) * cell); y++) {
        for (let x = c0 + gx * cell; x < Math.min(c1, c0 + (gx + 1) * cell); x++) {
          const e = elevations[y * width + x];
          if (e > best) {
            best = e;
            peaks[gy * cols + gx] = y * width + x;
          }
        }
      }
    }
  }

  const out: RidgePoint[] = [];
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      const i = peaks[gy * cols + gx];
      if (i < 0) continue;
      const x = i % width;
      const y = (i - x) / width;
      // Drop cell maxima that are only the shoulder of a higher neighbouring slope
      const around = [-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1];
      if (around.some((d) => (elevations[i + d] ?? 0) > elevations[i])) continue;
      out.push({
        lng: bounds.minLng + (x / (width - 1)) * (bounds.maxLng - bounds.minLng),
        lat: bounds.maxLat - (y / (height - 1)) * (bounds.maxLat - bounds.minLat),
        elevationM: elevations[i],
      });
    }
  }
  ridgeCache.set(dem, out);
  return out;
}

/** Smallest clearance along the path, in first-Fresnel radii. Stops early once clearly blocked. */
function quickClearance(dem: DemGrid, a: FeedNode, b: FeedNode, freqGHz: number, kFactor: number): number {
  const dist = haversineDistanceM(a.lng, a.lat, b.lng, b.lat);
  const n = Math.max(8, Math.ceil(dist / 90));
  const za = a.groundElevationM + a.dishHeightAglM;
  const zb = b.groundElevationM + b.dishHeightAglM;
  const clearing = Math.min(120, dist * 0.1);
  let min = Infinity;
  for (let i = 1; i < n; i++) {
    const f = i / n;
    const d1 = f * dist;
    const d2 = dist - d1;
    if (d1 <= clearing || d2 <= clearing) continue;
    const ground = sampleDemElevation(dem, a.lng + (b.lng - a.lng) * f, a.lat + (b.lat - a.lat) * f);
    const gap = za + (zb - za) * f - ground - calcEarthBulgeM(d1, d2, kFactor);
    const ratio = gap / calcFirstFresnelRadiusM(d1, d2, freqGHz * 1000);
    if (ratio < min) min = ratio;
    if (min < 0) return min;
  }
  return Number.isFinite(min) ? min : 2;
}

const STATUS_RANK = { clear: 0, marginal: 1, blocked: 2 } as const;

/** Finished link analyses, reused while one tower moves and the others stay put. */
export type LinkCache = Map<string, BackhaulLinkAnalysis>;

export function solveFeedNetwork(params: {
  dem: DemGrid;
  towers: ProposedTower[];
  settings: FeedSettings;
  cache?: LinkCache;
}): FeedNetwork {
  const { dem, settings } = params;
  const cache: LinkCache = params.cache ?? new Map();
  const { frequencyGHz, bandwidthMHz, kFactor, rainCondition } = settings;
  const radio = {
    dishGainDbi: calcDishGainDbi(FEED_DISH.diameterM, frequencyGHz),
    txPowerDbm: feedTxPowerDbm(frequencyGHz),
    cableLossDb: FEED_DISH.cableLossDb,
  };
  const elevation = (lng: number, lat: number) => sampleDemElevation(dem, lng, lat);

  const makeNode = (kind: FeedNodeKind, site: FeedSitePreset, dishHeightAglM: number): FeedNode => ({
    ...site,
    ...radio,
    kind,
    dishHeightAglM,
    groundElevationM: elevation(site.lng, site.lat),
  });
  const towerNode = (t: ProposedTower, heightAglM = t.heightAglM): FeedNode =>
    makeNode(
      'tower',
      { id: t.id, name: t.name, shortName: t.name.split('—')[0].trim(), lng: t.lng, lat: t.lat, notes: 'New tower' },
      heightAglM - FEED_DISH.belowTopM
    );

  const sources = FEED_SOURCE_PRESETS.map((s) => makeNode('source', s, settings.sourceDishHeightAglM));
  const existing = EXISTING_FEED_SITES.map((s) => makeNode('existing', s, s.heightAglM - FEED_DISH.belowTopM));
  const towers = params.towers.filter((t) => t.enabled);
  const nodes = new Map<string, FeedNode>();
  for (const n of [...sources, ...existing, ...towers.map((t) => towerNode(t))]) nodes.set(n.id, n);

  const radioKey = `${frequencyGHz}|${bandwidthMHz}|${kFactor}|${rainCondition}`;
  const at = (n: FeedNode) => `${n.lng.toFixed(6)},${n.lat.toFixed(6)},${n.dishHeightAglM}`;
  const analyze = (a: FeedNode, b: FeedNode): BackhaulLinkAnalysis => {
    const key = `${at(a)}>${at(b)}|${radioKey}`;
    let res = cache.get(key);
    if (!res) {
      res = analyzeBackhaulLink({
        donor: a,
        receiver: b,
        frequencyGHz,
        bandwidthMHz,
        kFactor,
        rainCondition,
        sampleElevation: elevation,
      });
      if (cache.size > 400) cache.clear();
      cache.set(key, res);
    }
    return res;
  };
  const kmBetween = (a: FeedNode, b: FeedNode) => haversineDistanceM(a.lng, a.lat, b.lng, b.lat) / 1000;
  const hopCost = (km: number) => 1 + km / 25;

  const hops = new Map<string, FeedHop>();
  const hop = (from: FeedNode, to: FeedNode, assumed = false): FeedHop => {
    const id = `${from.id}>${to.id}`;
    let h = hops.get(id);
    if (!h) {
      h = { id, from, to, analysis: analyze(from, to), assumed };
      hops.set(id, h);
    }
    return h;
  };

  // Chain of hops from the origin to each connected node, and what it took to get there
  const chains = new Map<string, { hops: FeedHop[]; cost: number }>();
  for (const s of sources) chains.set(s.id, { hops: [], cost: 0 });
  for (const e of existing) {
    // Likely mainland route of a tower already on air: the closest hill with a clear view
    const ranked = sources
      .map((s) => ({ s, km: kmBetween(s, e), a: analyze(s, e) }))
      .sort((x, y) => STATUS_RANK[x.a.status] - STATUS_RANK[y.a.status] || x.km - y.km);
    const best = ranked[0];
    const likely = best && best.a.status === 'clear' ? [hop(best.s, e, true)] : [];
    chains.set(e.id, { hops: likely, cost: 0 });
  }

  const feeds: Record<string, TowerFeed> = {};
  const pending = new Map(towers.map((t) => [t.id, t]));
  const ignored = new Set<string>();

  const parentsFor = (t: ProposedTower): FeedNode[] => {
    const chosen = ignored.has(t.id) ? undefined : settings.sourceByTower[t.id];
    const all = [...chains.keys()].filter((id) => id !== t.id);
    const usable =
      chosen && nodes.has(chosen)
        ? all.filter((id) => id === chosen)
        : // Left to itself, a tower never hangs off another one that has no working link
          all.filter((id) => !feeds[id] || feeds[id].status === 'clear');
    const self = nodes.get(t.id)!;
    return usable.map((id) => nodes.get(id)!).filter((n) => kmBetween(n, self) <= MAX_HOP_KM);
  };

  const connect = (t: ProposedTower, parent: FeedNode, relay: FeedNode | null) => {
    const self = nodes.get(t.id)!;
    const own = relay ? [hop(parent, relay), hop(relay, self)] : [hop(parent, self)];
    const up = chains.get(parent.id)!;
    const all = [...up.hops, ...own];
    const status = all.reduce<TowerFeed['status']>(
      (worst, h) => (STATUS_RANK[h.analysis.status] > STATUS_RANK[worst] ? h.analysis.status : worst),
      'clear'
    );
    chains.set(t.id, {
      hops: all,
      cost: up.cost + own.reduce((sum, h) => sum + hopCost(h.analysis.distanceKm), relay ? RELAY_COST : 0),
    });
    feeds[t.id] = {
      towerId: t.id,
      hops: all,
      status,
      relay,
      throughputMbps:
        status === 'blocked'
          ? [0, 0]
          : [
              Math.min(...all.map((h) => h.analysis.estimatedThroughputMbps[0])),
              Math.min(...all.map((h) => h.analysis.estimatedThroughputMbps[1])),
            ],
      availabilityPct:
        status === 'blocked' ? 0 : all.reduce((p, h) => p * (h.analysis.availabilityPct / 100), 1) * 100,
      directHeightM:
        relay || own[0].analysis.status !== 'clear' ? findDirectHeight(t) : null,
      overrideIgnored: ignored.has(t.id),
    };
    pending.delete(t.id);
  };

  /** Lowest tower height with a clear direct beam to something that is already connected. */
  const findDirectHeight = (t: ProposedTower): number | null => {
    const parents = parentsFor(t);
    for (let h = Math.ceil((t.heightAglM + 1) / 5) * 5; h <= MAX_TOWER_HEIGHT_M; h += 5) {
      const raised = towerNode(t, h);
      if (
        parents.some(
          (p) =>
            quickClearance(dem, p, raised, frequencyGHz, kFactor) >= 0.6 && analyze(p, raised).status === 'clear'
        )
      ) {
        return h;
      }
    }
    return null;
  };

  const connectDirect = (wanted: 'clear' | 'marginal'): boolean => {
    let best: { t: ProposedTower; p: FeedNode; cost: number } | null = null;
    for (const t of pending.values()) {
      const self = nodes.get(t.id)!;
      for (const p of parentsFor(t)) {
        const cost = chains.get(p.id)!.cost + hopCost(kmBetween(p, self));
        if (best && cost >= best.cost) continue;
        if (analyze(p, self).status === wanted) best = { t, p, cost };
      }
    }
    if (!best) return false;
    connect(best.t, best.p, null);
    return true;
  };

  const connectByRelay = (): boolean => {
    for (const t of pending.values()) {
      const self = nodes.get(t.id)!;
      const parents = parentsFor(t);
      const options: { p: FeedNode; relay: FeedNode; cost: number }[] = [];
      for (const ridge of findRidgePoints(dem)) {
        const relay: FeedNode = {
          ...radio,
          id: `relay-${ridge.lng.toFixed(4)}-${ridge.lat.toFixed(4)}`,
          kind: 'relay',
          name: `Relay on the ${Math.round(ridge.elevationM)} m ridge`,
          shortName: 'Relay',
          notes: 'New relay',
          lng: ridge.lng,
          lat: ridge.lat,
          groundElevationM: ridge.elevationM,
          dishHeightAglM: FEED_DISH.relayMastM,
        };
        const reach = kmBetween(relay, self);
        if (reach > MAX_RELAY_REACH_KM || reach < MIN_RELAY_GAP_KM) continue;
        if (quickClearance(dem, relay, self, frequencyGHz, kFactor) < 0.6) continue;
        for (const p of parents) {
          const km = kmBetween(p, relay);
          if (km > MAX_HOP_KM || km < MIN_RELAY_GAP_KM) continue;
          // Reach counts double: a relay near its tower can share that site's power and access road
          const cost = chains.get(p.id)!.cost + hopCost(km) + hopCost(reach * 2) + RELAY_COST;
          options.push({ p, relay, cost });
        }
      }
      options.sort((a, b) => a.cost - b.cost);
      for (const o of options) {
        if (quickClearance(dem, o.p, o.relay, frequencyGHz, kFactor) < 0.6) continue;
        if (analyze(o.p, o.relay).status !== 'clear' || analyze(o.relay, self).status !== 'clear') continue;
        nodes.set(o.relay.id, o.relay);
        connect(t, o.p, o.relay);
        return true;
      }
    }
    return false;
  };

  /** Nothing works: keep the least-bad beam so the map can show what is in the way. */
  const connectBlocked = (): boolean => {
    for (const t of pending.values()) {
      const self = nodes.get(t.id)!;
      const ranked = parentsFor(t)
        .map((p) => ({ p, a: analyze(p, self) }))
        .sort((x, y) => x.a.worstObstructionDeficitM - y.a.worstObstructionDeficitM);
      if (ranked.length === 0) continue;
      connect(t, ranked[0].p, null);
      return true;
    }
    return false;
  };

  while (pending.size > 0) {
    if (connectDirect('clear') || connectByRelay() || connectDirect('marginal') || connectBlocked()) continue;
    // Only towers that chose each other (or a source out of reach) are left: let one pick for itself
    const stuck = [...pending.keys()].find((id) => !ignored.has(id));
    if (!stuck) break;
    ignored.add(stuck);
  }

  const used = new Map<string, FeedNode>();
  for (const h of hops.values()) {
    used.set(h.from.id, h.from);
    used.set(h.to.id, h.to);
  }
  return { hops: [...hops.values()], nodes: [...used.values()], feeds };
}
