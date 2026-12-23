import type * as maplibregl from 'maplibre-gl';
import { pixelRatioFor, type QualityProfile } from '../perf/quality';
import type { DemGrid } from '../rf/demLoader';

export const TERRAIN_SOURCE_ID = 'terrarium-dem';

const appliedTerrain = new WeakMap<maplibregl.Map, string>();

/**
 * Turn the 3D ground on at the detail this device can afford. MapLibre throws away and rebuilds all
 * ground tiles every time this is set, so nothing happens when nothing changed.
 */
export function applyTerrain(map: maplibregl.Map, exaggeration: number, profile: QualityProfile): void {
  const key = `${exaggeration}|${profile.terrainMeshSize}|${profile.terrainTextureScale}`;
  if (map.terrain && appliedTerrain.get(map) === key) return;
  map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration });
  const terrain = map.terrain;
  if (!terrain) return;
  appliedTerrain.set(map, key);
  // Both are MapLibre's own documented settings, but only as fields on the terrain it just made
  terrain.meshSize = profile.terrainMeshSize;
  terrain.qualityFactor = profile.terrainTextureScale;
  // The painter copied the old value when it was created a moment ago
  const drape = map.painter?.renderToTexture as { rttSize?: number } | null | undefined;
  if (drape && typeof drape.rttSize === 'number') {
    drape.rttSize = terrain.tileManager.tileSize * profile.terrainTextureScale;
  }
}

/** Draw the map in fewer pixels than the screen has when the device cannot keep up with all of them. */
export function applyPixelRatio(map: maplibregl.Map, profile: QualityProfile): void {
  const { clientWidth, clientHeight } = map.getContainer();
  const ratio = pixelRatioFor(profile, window.devicePixelRatio, clientWidth, clientHeight);
  if (Math.abs(map.getPixelRatio() - ratio) > 0.01) map.setPixelRatio(ratio);
}

/** Highest point that still counts as sea in the ground picture (see terrainVisuals.ts). */
const SEA_LEVEL_M = 0.75;

/**
 * Elevation data at half the size per side, for drawing the ground on devices short of graphics
 * memory. The signal calculation always keeps the full data.
 */
export function shrinkDemForDrawing(dem: DemGrid, divisor: 1 | 2): DemGrid {
  if (divisor === 1) return dem;
  const w = dem.width >> 1;
  const h = dem.height >> 1;
  const src = dem.elevations;
  const out = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const top = r * 2 * dem.width;
    const bottom = top + dem.width;
    for (let c = 0; c < w; c++) {
      let sum = 0;
      let land = 0;
      for (const at of [top + c * 2, top + c * 2 + 1, bottom + c * 2, bottom + c * 2 + 1]) {
        if (src[at] > SEA_LEVEL_M) {
          sum += src[at];
          land++;
        }
      }
      // Averaging sea into land would eat away beaches and small islands
      out[r * w + c] = land >= 2 ? sum / land : 0;
    }
  }
  return { ...dem, width: w, height: h, elevations: out };
}
