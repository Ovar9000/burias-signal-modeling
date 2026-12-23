/** Which barangay a point on the map lies in, by the official outlines the map draws. */

type Ring = [number, number][];

export interface BarangayOutline {
  name: string;
  municipality: string;
  polygons: Ring[][];
}

interface OutlineFeature {
  properties: { kind?: string; name?: string; municipality?: string };
  geometry: { type: string; coordinates: unknown };
}

export function readOutlines(doc: { features: OutlineFeature[] }): BarangayOutline[] {
  return doc.features
    .filter((f) => f.properties.kind === 'barangay')
    .map((f) => ({
      name: f.properties.name ?? '',
      municipality: f.properties.municipality ?? '',
      polygons: (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) as Ring[][],
    }));
}

function insideRing(ring: Ring, lng: number, lat: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The first ring of a polygon is its outline, the others are holes in it. */
export function findBarangay(outlines: BarangayOutline[], lng: number, lat: number): BarangayOutline | null {
  return (
    outlines.find((b) =>
      b.polygons.some(([outer, ...holes]) => insideRing(outer, lng, lat) && !holes.some((h) => insideRing(h, lng, lat)))
    ) ?? null
  );
}

let outlines: BarangayOutline[] = [];
let loading: Promise<void> | null = null;

/** Fetch the outlines. The map asked for the same file already, so this comes from the browser's cache. */
export function loadBarangayOutlines(): Promise<void> {
  loading ??= fetch('/data/burias-barangays.geojson')
    .then((r) => r.json())
    .then((doc) => {
      outlines = readOutlines(doc);
    })
    .catch(() => {
      loading = null;
    });
  return loading;
}

/** The barangay's name, or null at sea and until the outlines have loaded. */
export const barangayNameAt = (lng: number, lat: number) => findBarangay(outlines, lng, lat)?.name ?? null;

export function metersBetween(a: { lng: number; lat: number }, b: { lng: number; lat: number }): number {
  const rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad);
  const y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * 6_371_000;
}

export const formatDistance = (m: number) =>
  m < 995 ? `${Math.round(m / (m < 100 ? 1 : 10)) * (m < 100 ? 1 : 10)} m` : `${(m / 1000).toFixed(1)} km`;
