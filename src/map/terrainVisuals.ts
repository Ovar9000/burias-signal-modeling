/**
 * High-resolution topographic relief synthesizer & marching-squares contour extractor
 * built directly from the loaded z=13/z=12 Burias DEM grid.
 *
 * Outputs TWO synchronized rasters:
 *  1) baseReliefUrl: rich hypsometric terrain + multi-step coastal bathymetry shelf (under RF overlay)
 *  2) microReliefUrl: pure transparent ridge-highlight & ravine-shadow layer draped ABOVE the RF overlay
 *     so 19 m mountain ridges, valleys, and bluffs carve cleanly through signal colors!
 */

import { sampleDemElevation, type DemBounds, type DemGrid } from '../rf/demLoader';

export interface ReliefOverlayResult {
  baseReliefUrl: string;
  microReliefUrl: string;
  width: number;
  height: number;
}

export function buildReliefOverlay(
  dem: DemGrid,
  bounds: DemBounds,
  width = 1400,
  height = 1220,
  theme: 'dark' | 'light' = 'dark',
  reliefBoost = 1.0
): ReliefOverlayResult {
  const baseCanvas = document.createElement('canvas');
  baseCanvas.width = width;
  baseCanvas.height = height;
  const baseCtx = baseCanvas.getContext('2d');

  const microCanvas = document.createElement('canvas');
  microCanvas.width = width;
  microCanvas.height = height;
  const microCtx = microCanvas.getContext('2d');

  if (!baseCtx || !microCtx) {
    return { baseReliefUrl: '', microReliefUrl: '', width, height };
  }

  const elev = new Float32Array(width * height);
  const { minLng, maxLng, minLat, maxLat } = bounds;
  const dLng = maxLng - minLng;
  const dLat = maxLat - minLat;

  for (let row = 0; row < height; row++) {
    const lat = maxLat - (row / (height - 1)) * dLat;
    const rowOff = row * width;
    for (let col = 0; col < width; col++) {
      const lng = minLng + (col / (width - 1)) * dLng;
      elev[rowOff + col] = sampleDemElevation(dem, lng, lat);
    }
  }

  const midLatRad = (((minLat + maxLat) * 0.5) * Math.PI) / 180;
  const cellMx = (dLng / (width - 1)) * Math.cos(midLatRad) * 111320;
  const cellMy = (dLat / (height - 1)) * 110540;

  // Fast 2-pass nearshore distance transform for stepped coastal bathymetry shelf
  const distToLand = new Uint8Array(width * height);
  distToLand.fill(255);
  for (let i = 0; i < width * height; i++) {
    if (elev[i] > 0.75) distToLand[i] = 0;
  }
  const maxShorePx = 26;
  for (let r = 0; r < height; r++) {
    const off = r * width;
    for (let c = 0; c < width; c++) {
      const idx = off + c;
      let d = distToLand[idx];
      if (d === 0) continue;
      if (c > 0 && distToLand[idx - 1] + 1 < d) d = distToLand[idx - 1] + 1;
      if (r > 0 && distToLand[idx - width] + 1 < d) d = distToLand[idx - width] + 1;
      if (r > 0 && c > 0 && distToLand[idx - width - 1] + 1 < d) {
        d = Math.min(d, distToLand[idx - width - 1] + 1);
      }
      distToLand[idx] = d > maxShorePx ? 255 : d;
    }
  }
  for (let r = height - 1; r >= 0; r--) {
    const off = r * width;
    for (let c = width - 1; c >= 0; c--) {
      const idx = off + c;
      let d = distToLand[idx];
      if (d === 0) continue;
      if (c + 1 < width && distToLand[idx + 1] + 1 < d) d = distToLand[idx + 1] + 1;
      if (r + 1 < height && distToLand[idx + width] + 1 < d) d = distToLand[idx + width] + 1;
      distToLand[idx] = d > maxShorePx ? 255 : d;
    }
  }

  const zScale = 3.2 * reliefBoost;
  const baseImg = baseCtx.createImageData(width, height);
  const microImg = microCtx.createImageData(width, height);
  const bOut = baseImg.data;
  const mOut = microImg.data;

  const isLight = theme === 'light';

  for (let r = 0; r < height; r++) {
    const rUp = Math.max(0, r - 1);
    const rDn = Math.min(height - 1, r + 1);
    const off = r * width;
    for (let c = 0; c < width; c++) {
      const idx = off + c;
      const p = idx * 4;
      const h = elev[idx];

      if (h <= 0.75) {
        // Sea: stepped bathymetric shelf contours around Burias, Sombrero, and Animasola
        const sd = distToLand[idx];
        if (sd > 0 && sd <= maxShorePx) {
          const t = 1 - sd / maxShorePx;
          // Subtle bathymetric depth rings at sd=6 and sd=15
          const ringBoost = sd === 6 || sd === 15 ? 40 : 0;
          const shelfAlpha = Math.min(220, Math.round(t * t * (isLight ? 118 : 135) + ringBoost));
          if (isLight) {
            bOut[p] = 56;
            bOut[p + 1] = 132;
            bOut[p + 2] = 166;
          } else {
            bOut[p] = 22;
            bOut[p + 1] = 112;
            bOut[p + 2] = 148;
          }
          bOut[p + 3] = shelfAlpha;
        }
        continue;
      }

      const cLt = Math.max(0, c - 1);
      const cRt = Math.min(width - 1, c + 1);

      // Horn's 3x3 gradient kernel
      const z00 = elev[rUp * width + cLt];
      const z10 = elev[rUp * width + c];
      const z20 = elev[rUp * width + cRt];
      const z01 = elev[off + cLt];
      const z21 = elev[off + cRt];
      const z02 = elev[rDn * width + cLt];
      const z12 = elev[rDn * width + c];
      const z22 = elev[rDn * width + cRt];

      const dzdx = (((z20 + 2 * z21 + z22) - (z00 + 2 * z01 + z02)) / (8 * cellMx)) * zScale;
      const dzdy = (((z02 + 2 * z12 + z22) - (z00 + 2 * z10 + z20)) / (8 * cellMy)) * zScale;

      const invLen = 1 / Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1);
      const nx = -dzdx * invLen;
      const ny = -dzdy * invLen;
      const nz = invLen;

      // Primary NW sun + cool E rim light + ravine slope darkening
      const key = Math.max(0, nx * -0.66 + ny * -0.58 + nz * 0.48);
      const fill = Math.max(0, nx * 0.68 + ny * -0.20 + nz * 0.70);
      const slope = 1 - nz;

      // Rich hypsometric color ramp (lowlands -> wooded uplands -> sunlit ridge crests)
      const hNorm = Math.min(1, h / 340);
      let baseR: number;
      let baseG: number;
      let baseB: number;
      if (isLight) {
        baseR = 188 + hNorm * 52;
        baseG = 198 + hNorm * 36;
        baseB = 184 + hNorm * 30;
      } else {
        // Coastal maritime teal-basalt -> inland slate-bronze -> crisp silver-limestone ridge peaks
        baseR = 34 + hNorm * 92;
        baseG = 52 + hNorm * 82;
        baseB = 62 + hNorm * 68;
      }

      const shade = Math.min(1.42, 0.20 + key * 1.08 + fill * 0.26 - slope * 0.26);
      bOut[p] = Math.max(0, Math.min(255, Math.round(baseR * shade)));
      bOut[p + 1] = Math.max(0, Math.min(255, Math.round(baseG * shade)));
      bOut[p + 2] = Math.max(0, Math.min(255, Math.round(baseB * shade)));
      bOut[p + 3] = 255;

      // Transparent sculptural micro-relief overlay (draped ABOVE RF heatmap!)
      // Neutral flat terrain has key ~= 0.48. Sunlit ridges (>0.54) get warm highlight;
      // shadowed ravines (<0.42) get deep carved shadow.
      const delta = key - 0.48;
      if (delta > 0.04) {
        const hi = Math.min(1, (delta - 0.04) * 2.4);
        mOut[p] = isLight ? 255 : 244;
        mOut[p + 1] = isLight ? 252 : 246;
        mOut[p + 2] = isLight ? 240 : 250;
        mOut[p + 3] = Math.round(hi * (isLight ? 110 : 125));
      } else if (delta < -0.03 || slope > 0.14) {
        const sh = Math.min(1, Math.max(0, (-delta - 0.03) * 2.5) + slope * 0.55);
        mOut[p] = isLight ? 16 : 3;
        mOut[p + 1] = isLight ? 28 : 9;
        mOut[p + 2] = isLight ? 40 : 16;
        mOut[p + 3] = Math.round(sh * (isLight ? 120 : 165));
      }
    }
  }

  baseCtx.putImageData(baseImg, 0, 0);
  microCtx.putImageData(microImg, 0, 0);

  return {
    baseReliefUrl: baseCanvas.toDataURL('image/png'),
    microReliefUrl: microCanvas.toDataURL('image/png'),
    width,
    height,
  };
}

/**
 * Extract clean vector contour lines (coastline + 25 m minor + 100 m major index)
 * plus major peak elevation labels via marching squares directly from the loaded DemGrid.
 */
export function buildTopographicContours(
  dem: DemGrid,
  bounds: DemBounds,
  cols = 320,
  rows = 280
): GeoJSON.FeatureCollection {
  const { minLng, maxLng, minLat, maxLat } = bounds;
  const grid = new Float32Array(cols * rows);
  let maxElev = 0;

  for (let r = 0; r < rows; r++) {
    const lat = maxLat - (r / (rows - 1)) * (maxLat - minLat);
    const off = r * cols;
    for (let c = 0; c < cols; c++) {
      const lng = minLng + (c / (cols - 1)) * (maxLng - minLng);
      const h = sampleDemElevation(dem, lng, lat);
      grid[off + c] = h;
      if (h > maxElev) maxElev = h;
    }
  }

  const levels: Array<{ elev: number; kind: 'coast' | 'minor' | 'major' }> = [
    { elev: 1.5, kind: 'coast' },
  ];
  const top = Math.min(Math.ceil(maxElev / 25) * 25, 450);
  for (let e = 25; e <= top; e += 25) {
    levels.push({ elev: e, kind: e % 100 === 0 ? 'major' : 'minor' });
  }

  const features: GeoJSON.Feature[] = [];
  const dLng = (maxLng - minLng) / (cols - 1);
  const dLat = (maxLat - minLat) / (rows - 1);

  const interpEdge = (
    x1: number,
    y1: number,
    v1: number,
    x2: number,
    y2: number,
    v2: number,
    iso: number
  ): [number, number] => {
    const denom = v2 - v1;
    const t = Math.abs(denom) < 1e-6 ? 0.5 : Math.max(0, Math.min(1, (iso - v1) / denom));
    const gx = x1 + (x2 - x1) * t;
    const gy = y1 + (y2 - y1) * t;
    return [minLng + gx * dLng, maxLat - gy * dLat];
  };

  const TABLE: Record<number, Array<[number, number]>> = {
    1: [[3, 2]],
    2: [[2, 1]],
    3: [[3, 1]],
    4: [[0, 1]],
    5: [[3, 0], [2, 1]],
    6: [[0, 2]],
    7: [[3, 0]],
    8: [[0, 3]],
    9: [[0, 2]],
    10: [[0, 1], [3, 2]],
    11: [[0, 1]],
    12: [[1, 3]],
    13: [[1, 2]],
    14: [[2, 3]],
  };

  for (const { elev: iso, kind } of levels) {
    const segments: Array<[[number, number], [number, number]]> = [];

    for (let r = 0; r < rows - 1; r++) {
      const r0 = r * cols;
      const r1 = (r + 1) * cols;
      for (let c = 0; c < cols - 1; c++) {
        const tl = grid[r0 + c];
        const tr = grid[r0 + c + 1];
        const br = grid[r1 + c + 1];
        const bl = grid[r1 + c];

        const mask =
          (tl >= iso ? 8 : 0) |
          (tr >= iso ? 4 : 0) |
          (br >= iso ? 2 : 0) |
          (bl >= iso ? 1 : 0);

        if (mask === 0 || mask === 15) continue;
        const pairs = TABLE[mask];
        if (!pairs) continue;

        const edgePt = (e: number): [number, number] => {
          if (e === 0) return interpEdge(c, r, tl, c + 1, r, tr, iso);
          if (e === 1) return interpEdge(c + 1, r, tr, c + 1, r + 1, br, iso);
          if (e === 2) return interpEdge(c + 1, r + 1, br, c, r + 1, bl, iso);
          return interpEdge(c, r + 1, bl, c, r, tl, iso);
        };

        for (const [eA, eB] of pairs) {
          segments.push([edgePt(eA), edgePt(eB)]);
        }
      }
    }

    if (segments.length > 0) {
      features.push({
        type: 'Feature',
        geometry: {
          type: 'MultiLineString',
          coordinates: segments,
        },
        properties: {
          elevation: iso,
          kind,
          label: kind === 'major' ? `${iso} m` : '',
        },
      });
    }
  }

  // Detect prominent local ridge peaks (> 160 m) for subtle topographic peak elevation markers
  const peakRadius = 14;
  for (let r = peakRadius; r < rows - peakRadius; r += 6) {
    for (let c = peakRadius; c < cols - peakRadius; c += 6) {
      const h = grid[r * cols + c];
      if (h < 165) continue;
      let isPeak = true;
      for (let dr = -peakRadius; dr <= peakRadius && isPeak; dr += 2) {
        for (let dc = -peakRadius; dc <= peakRadius; dc += 2) {
          if (dr === 0 && dc === 0) continue;
          if (grid[(r + dr) * cols + (c + dc)] > h) {
            isPeak = false;
            break;
          }
        }
      }
      if (isPeak) {
        features.push({
          type: 'Feature',
          geometry: {
            type: 'Point',
            coordinates: [minLng + c * dLng, maxLat - r * dLat],
          },
          properties: {
            elevation: Math.round(h),
            kind: 'peak-label',
            label: `▲ ${Math.round(h)} m`,
          },
        });
      }
    }
  }

  return { type: 'FeatureCollection', features };
}
