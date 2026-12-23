import { siteBusyHourCapacity } from '../rf/servedPopulation';
import type { ProposedTower, SiteService, TowerFeed } from '../types/rf';

// Made once: building a formatter for every number is slow on weak devices
const wholeNumber = new Intl.NumberFormat('en-US');

/** Model figures, so shown to the nearest ten. */
export function formatPeople(n: number): string {
  const r = n >= 100 ? Math.round(n / 10) * 10 : Math.round(n);
  return wholeNumber.format(r);
}

const listNames = (names: string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

/** How many of the people served have nothing usable today. */
export function describeNewlyServed(serves: number, newlyServed: number): string {
  if (newlyServed === 0) return 'All of them already have usable signal today.';
  if (newlyServed === serves) return 'None of them have usable signal today.';
  return `${formatPeople(newlyServed)} of them have no usable signal today.`;
}

/** One or two plain sentences on who a new tower serves. */
export function describeService(site: SiteService, towerName: string): string {
  if (site.serves === 0) return `${towerName} would not be the best signal for anyone's home.`;
  const mainly = listNames(site.places.slice(0, 3).map((p) => p.name));
  const indoorNote =
    site.indoorServes < site.serves
      ? ` About ${formatPeople(site.indoorServes)} should keep steady signal indoors.`
      : '';
  return `${towerName} would serve about ${formatPeople(site.serves)} people, mainly in ${mainly}. ${describeNewlyServed(
    site.serves,
    site.newlyServed
  )}${indoorNote}`;
}

/** Whether a new tower's antennas and feed link can carry the people it serves at the busiest hour. */
export function describeBusyHour(
  site: SiteService,
  tower: ProposedTower,
  feed?: TowerFeed | null
): string | null {
  const antennas = tower.sectors.filter((s) => s.enabled).length;
  if (site.serves === 0 || antennas === 0) return null;
  const cap = siteBusyHourCapacity(site, tower, feed);
  if (cap.bottleneck === 'no-backhaul') {
    return 'Its dish connection is blocked, so it cannot carry traffic until given a clear path.';
  }
  const room = Math.max(50, Math.round(cap.effectivePeople / 50) * 50);
  const roomText = wholeNumber.format(room);
  if (cap.bottleneck === 'ok') {
    return `At the signal levels here, it has busy-hour room for about ${roomText} people, enough for everyone it serves.`;
  }
  if (cap.bottleneck === 'backhaul') {
    return `Its dish link caps busy-hour room at about ${roomText} people, so backhaul will bottleneck before the antennas.`;
  }
  if (cap.bottleneck === 'sector-imbalance') {
    const pct = Math.round(site.peakSectorShare * 100);
    return `About ${pct}% of its people fall on one sector, capping busy-hour room at ~${roomText} people. Re-aiming sectors would spread the load.`;
  }
  return `At the signal levels here, its antennas have busy-hour room for only about ${roomText} people, so evening data will be slow. More sectors or wider bandwidth would help.`;
}
