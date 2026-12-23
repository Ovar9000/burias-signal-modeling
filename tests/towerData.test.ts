import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findBarangay, formatDistance, metersBetween, readOutlines } from '../src/data/barangayAt';
import { BURIAS_BARANGAYS, POPULATION_CELLS } from '../src/data/barangays';
import { buildExistingBaselineTowers } from '../src/data/existingTowers';
import type { DemGrid } from '../src/rf/demLoader';
import { restingPoint } from '../src/map/touchControls';
import { useSimStore } from '../src/store/useSimStore';
import type { ExistingTowerFeature } from '../src/types/rf';

const readJson = (file: string) => JSON.parse(fs.readFileSync(`public/data/${file}`, 'utf8'));

describe('existing towers on the map', () => {
  const doc = readJson('regional-towers.geojson');
  const towers: (ExistingTowerFeature & { at: [number, number] })[] = doc.features.map(
    (f: GeoJSON.Feature<GeoJSON.Point>) => ({ ...f.properties, at: f.geometry.coordinates })
  );
  const onBurias = towers.filter((t) => t.id.startsWith('burias-'));

  it('are all really mapped by someone, except the ones on Burias', () => {
    for (const t of towers) if (!onBurias.includes(t)) expect(`${t.source} ${t.id}`).toMatch(/^(OpenStreetMap osm-[nwr]\d+|OpenCelliD ocid-.+)$/);
    expect(new Set(towers.map((t) => t.id)).size).toBe(towers.length);
    expect(doc.metadata.towerCount).toBe(towers.length);
  });

  it('show on Burias exactly the towers the prediction uses', () => {
    const flat = { width: 1, height: 1, elevations: new Float32Array(1), bounds: [122, 12, 124, 14] } as unknown as DemGrid;
    const used = buildExistingBaselineTowers(flat).map((t) => [t.lng, t.lat]);
    expect(onBurias.map((t) => t.at).sort()).toEqual(used.sort());
  });
});

describe('barangay borders', () => {
  const outlines = readOutlines(readJson('burias-barangays.geojson'));

  it('has all 44, by the names used elsewhere in the app', () => {
    expect(outlines).toHaveLength(44);
    expect(outlines.map((b) => b.name).sort()).toEqual(BURIAS_BARANGAYS.map((b) => b.name).sort());
  });

  it('puts each barangay label inside its own border', () => {
    for (const b of BURIAS_BARANGAYS) expect(findBarangay(outlines, b.lng, b.lat)?.name).toBe(b.name);
  });

  it('finds nothing at sea', () => {
    expect(findBarangay(outlines, 122.8, 13.0)).toBeNull();
  });

  it('counts everyone in the barangay their home stands in', () => {
    // People are counted in squares of 93 m. One that lies across a border has its middle on either side.
    const steps = [0, -0.25, 0.25, -0.48, 0.48].map((s) => s / 1200);
    const wrong = POPULATION_CELLS.filter((c) => {
      const own = outlines.filter((b) => b.name === BURIAS_BARANGAYS[c.barangay].name);
      return !steps.some((dx) => steps.some((dy) => findBarangay(own, c.lng + dx, c.lat + dy)));
    });
    expect(wrong.length).toBeLessThan(POPULATION_CELLS.length * 0.005);
  });
});

describe('setting a tower down', () => {
  it('changes nothing but its place, and can be undone', () => {
    const { getState } = useSimStore;
    const before = getState().proposedTowers[0];
    const spot = { lng: 123.01, lat: 13.12, groundElevationM: 87.4, isDragging: true };
    getState().startPreciseMove(before.id);
    getState().setPreciseSpot(spot);
    spot.lng = 0;
    getState().finishPreciseMove(true);
    expect(getState().proposedTowers[0]).toEqual({ ...before, lng: 123.01, lat: 13.12, groundElevationM: 87 });
    getState().undoLastMove();
    expect(getState().proposedTowers[0]).toEqual(before);
    getState().startPreciseMove(before.id);
    getState().setPreciseSpot(spot);
    getState().finishPreciseMove(false);
    expect(getState().proposedTowers[0]).toEqual(before);
  });

  it('ignores the roll of a fingertip that was at rest', () => {
    const still = [0, 100, 200, 300].map((t) => ({ x: 50, y: 80, t }));
    expect(restingPoint([...still, { x: 53, y: 88, t: 316 }], 320)).toMatchObject({ x: 50, y: 80 });
  });

  it('follows a finger that lets go while still moving', () => {
    const moving = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ x: i * 12, y: 0, t: i * 16 }));
    expect(restingPoint(moving, 8 * 16)).toMatchObject({ x: 96, y: 0 });
  });

  it('measures and words the distance moved', () => {
    expect(metersBetween({ lng: 123, lat: 13 }, { lng: 123, lat: 13.01 })).toBeCloseTo(1112, 0);
    expect(formatDistance(47.4)).toBe('47 m');
    expect(formatDistance(438)).toBe('440 m');
    expect(formatDistance(1236)).toBe('1.2 km');
  });
});
