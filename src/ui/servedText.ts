import type { SiteService } from '../types/rf';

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
