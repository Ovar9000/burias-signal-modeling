import { BURIAS_CENTER } from '../rf/constants';
import { haversineDistanceM } from '../rf/propagation';
import type { CarrierName, ExistingTowerFeature, RadioTech } from '../types/rf';

function normalizeCarrier(raw: string | undefined): CarrierName {
  const s = (raw ?? '').toLowerCase();
  if (s.includes('globe') || s === '2' || s === '02' || s === '1' || s === '01') return 'Globe';
  if (s.includes('smart') || s.includes('sun') || s === '3' || s === '03' || s === '5' || s === '05')
    return 'Smart';
  if (s.includes('dito') || s === '66') return 'DITO';
  return 'Custom';
}

function normalizeRadio(raw: string | undefined): RadioTech {
  const s = (raw ?? '').toUpperCase();
  if (s.includes('5G') || s.includes('NR')) return '5G NR';
  if (s.includes('4G') || s.includes('LTE')) return '4G LTE';
  if (s.includes('3G') || s.includes('UMTS')) return '3G';
  if (s.includes('2G') || s.includes('GSM')) return '2G';
  return '4G LTE';
}

function makeFeature(
  idx: number,
  lng: number,
  lat: number,
  carrierRaw: string | undefined,
  radioRaw: string | undefined,
  locality: string,
  fileName: string
): ExistingTowerFeature {
  const carrier = normalizeCarrier(carrierRaw);
  const mnc = carrier === 'Globe' ? 2 : carrier === 'Smart' ? 3 : carrier === 'DITO' ? 66 : 99;
  const distanceKm =
    Math.round(
      (haversineDistanceM(BURIAS_CENTER.lng, BURIAS_CENTER.lat, lng, lat) / 1000) * 100
    ) / 100;

  return {
    id: `verified-${Date.now().toString(36)}-${idx}`,
    lng,
    lat,
    mcc: 515,
    mnc,
    carrier,
    radio: normalizeRadio(radioRaw),
    rangeM: 4000,
    samples: 1,
    distanceKm,
    locality: locality || 'Verified NTC / Telco Import',
    verification: 'verified',
    source: `Imported (${fileName})`,
  };
}

/**
 * Parse user-dropped CSV, GeoJSON, or KML files containing verified NTC / telco coordinates.
 * All imported sites are explicitly badged `verification: 'verified'`.
 */
export function parseTowerImportFile(
  fileName: string,
  text: string
): ExistingTowerFeature[] {
  const lower = fileName.toLowerCase();
  const out: ExistingTowerFeature[] = [];

  if (lower.endsWith('.geojson') || lower.endsWith('.json')) {
    const json = JSON.parse(text);
    const features = Array.isArray(json.features) ? json.features : [];
    features.forEach((f: { geometry?: { type?: string; coordinates?: number[] }; properties?: Record<string, unknown> }, i: number) => {
      if (f.geometry?.type === 'Point' && Array.isArray(f.geometry.coordinates)) {
        const [lng, lat] = f.geometry.coordinates;
        if (Number.isFinite(lng) && Number.isFinite(lat)) {
          const p = f.properties ?? {};
          out.push(
            makeFeature(
              i,
              lng,
              lat,
              String(p.carrier ?? p.operator ?? p.mnc ?? ''),
              String(p.radio ?? p.tech ?? '4G LTE'),
              String(p.name ?? p.site ?? p.locality ?? 'Verified Site'),
              fileName
            )
          );
        }
      }
    });
    return out;
  }

  if (lower.endsWith('.kml')) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(text, 'application/xml');
    const placemarks = Array.from(doc.getElementsByTagName('Placemark'));
    placemarks.forEach((pm, i) => {
      const name = pm.getElementsByTagName('name')[0]?.textContent?.trim() ?? `KML Site ${i + 1}`;
      const desc = pm.getElementsByTagName('description')[0]?.textContent?.trim() ?? '';
      const coordText = pm.getElementsByTagName('coordinates')[0]?.textContent?.trim();
      if (!coordText) return;
      const parts = coordText.split(/\s+/)[0]?.split(',');
      if (!parts || parts.length < 2) return;
      const lng = Number(parts[0]);
      const lat = Number(parts[1]);
      if (Number.isFinite(lng) && Number.isFinite(lat)) {
        out.push(makeFeature(i, lng, lat, `${name} ${desc}`, `${name} ${desc}`, name, fileName));
      }
    });
    return out;
  }

  // RFC-4180-safe CSV line parser (handles quoted commas like "San Pascual, Masbate")
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return out;

  const parseCsvRow = (line: string): string[] => {
    const cells: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (ch === '"') {
        if (inQuotes && line[j + 1] === '"') {
          cur += '"';
          j++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
  const findCol = (candidates: string[]) =>
    headers.findIndex((h) => candidates.some((c) => h === c || h.includes(c)));

  const latIdx = findCol(['lat', 'latitude']);
  const lngIdx = findCol(['lon', 'lng', 'longitude']);
  const carrierIdx = findCol(['carrier', 'operator', 'telco', 'mnc', 'net']);
  const radioIdx = findCol(['radio', 'tech', 'technology', 'band']);
  const nameIdx = findCol(['name', 'site', 'locality', 'barangay']);

  if (latIdx < 0 || lngIdx < 0) return out;

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]);
    const latStr = cols[latIdx] ?? '';
    const lngStr = cols[lngIdx] ?? '';
    if (!latStr || !lngStr) continue;
    const lat = Number(latStr);
    const lng = Number(lngStr);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    out.push(
      makeFeature(
        i,
        lng,
        lat,
        carrierIdx >= 0 ? cols[carrierIdx] : undefined,
        radioIdx >= 0 ? cols[radioIdx] : undefined,
        nameIdx >= 0 ? cols[nameIdx] : `CSV Site ${i}`,
        fileName
      )
    );
  }
  return out;
}
