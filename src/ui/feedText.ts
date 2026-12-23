import type { BackhaulLinkAnalysis, FeedNode, TowerFeed } from '../types/rf';

export const shortTowerName = (name: string) => name.split('—')[0].trim();

export const FEED_STATUS: Record<BackhaulLinkAnalysis['status'], { label: string; color: string }> = {
  clear: { label: 'Connected', color: 'var(--beam-clear)' },
  marginal: { label: 'May drop out', color: 'var(--beam-marginal)' },
  blocked: { label: 'Blocked by a hill', color: 'var(--beam-blocked)' },
};

/** "the San Pascual town tower", "Balatan hill", "Site Alpha" */
export function nodePhrase(n: FeedNode): string {
  return n.kind === 'existing' ? `the ${n.name}` : n.kind === 'relay' ? 'the relay' : n.shortName;
}

export const formatKm = (km: number) => `${km < 10 ? km.toFixed(1) : Math.round(km)}\u00a0km`;

export function formatSpeed([low, high]: [number, number]): string {
  return high === 0 ? 'None' : `${low} to ${high} Mbps`;
}

/** One or two plain sentences on where a tower gets its signal from. */
export function describeFeed(feed: TowerFeed, towerName: string): string {
  // What was built for this tower: the beam into it, or the pair through its relay
  const own = feed.hops.slice(feed.relay ? -2 : -1);
  const from = own[0].from;
  const last = own[own.length - 1].analysis;

  const bad = feed.hops.find((h) => h.analysis.status === 'blocked');
  if (bad) {
    const a = bad.analysis;
    if (a.worstObstructionDeficitM <= 0) {
      return `${towerName} has no working connection. The beam from ${nodePhrase(bad.from)} is too weak over this distance and weather.`;
    }
    return `${towerName} has no working connection. A hill ${formatKm(a.worstObstructionKm)} from ${nodePhrase(
      bad.from
    )} stands ${Math.ceil(a.worstObstructionDeficitM)} m too high for the beam.`;
  }
  if (feed.status === 'marginal') {
    return `${towerName} reaches ${nodePhrase(from)}, but only just, so the connection may drop in bad weather.`;
  }
  if (feed.relay) {
    return `Hills block a direct beam to ${towerName}. The signal comes from ${nodePhrase(
      from
    )} through a relay on a ${Math.round(feed.relay.groundElevationM)} m ridge, ${formatKm(last.distanceKm)} from the tower.`;
  }
  return `${towerName} gets its signal from ${nodePhrase(from)}, ${formatKm(last.distanceKm)} away with nothing in between.`;
}
