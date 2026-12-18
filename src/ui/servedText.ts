import { getBandPreset } from '../data/presets';
import { busyHourPeople } from '../rf/servedPopulation';
import type { ProposedTower, SiteService } from '../types/rf';

/** Model figures, so shown to the nearest ten. */
export function formatPeople(n: number): string {
  const r = n >= 100 ? Math.round(n / 10) * 10 : Math.round(n);
  return r.toLocaleString('en-US');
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
  return `${towerName} would serve about ${formatPeople(site.serves)} people, mainly in ${mainly}. ${describeNewlyServed(
    site.serves,
    site.newlyServed
  )}`;
}

/** Whether a new tower's antennas can carry the people it serves when everyone is online. */
export function describeBusyHour(site: SiteService, tower: ProposedTower): string | null {
  const antennas = tower.sectors.filter((s) => s.enabled).length;
  if (site.serves === 0 || antennas === 0) return null;
  const room = busyHourPeople(antennas, getBandPreset(tower.bandId).typicalBandwidthMHz);
  const roomText = (Math.round(room / 50) * 50).toLocaleString('en-US');
  return site.serves <= room
    ? `Its antennas have room for about ${roomText} people at the busiest hour, enough for everyone it serves.`
    : `At the busiest hour its antennas have room for only about ${roomText} people, so data will be slow. More antennas would help.`;
}
