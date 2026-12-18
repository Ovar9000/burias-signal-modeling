/**
 * Terrain look for the coverage map.
 *
 * Built from a dedicated high-detail elevation grid (z13 tiles, ~24 m per pixel over the
 * coverage area). Three draped rasters share the same footprint:
 *
 *   1. base     - natural ground colors (sand, lowland, forest, upland, rock) and a shallow-to-deep
 *                 sea gradient. Drawn under the signal colors.
 *   2. tint     - signal level colors, smoothly upsampled from the solver grid and clipped to the
 *                 detailed coastline, with a thin line where one level meets the next.
 *   3. shading  - sun and valley shading drawn ON TOP of the signal colors. A black layer with
 *                 alpha a multiplies the color under it by (1 - a), so hills stay readable
 *                 through the tint without muddying its hue.
 *
 * The sea in Terrarium tiles is flat 0 m (no bathymetry here), so water depth is suggested
 * by distance from the shore, not measured.
 */

import { sampleDemElevation, type DemBounds, type DemGrid } from '../rf/demLoader';
import { RSRP_TIERS } from '../rf/constants';
import { SIGNAL_LEVEL_COLORS } from '../rf/gpuSolver';
import { NO_SIGNAL_MAP_COLOR } from '../ui/signalLevels';

export type TerrainLook = 'terrain' | 'night' | 'satellite';
type Theme = 'dark' | 'light';
type Rgb = [number, number, number];

export interface TerrainField {
  width: number;
  height: number;
  bounds: DemBounds;
  /** Lightly smoothed elevation, row 0 = north */
  elev: Float32Array;
  /** 1 = flat ground, below 1 = in shadow, above 1 = facing the light */
  shade: Float32Array;
  /** 0..1, steepness used to blend in exposed rock */
  slope: Float32Array;
  /** Low evening-style sun from the north-west: 1 = flat, <1 away from the sun, >1 facing it */
  lowSun: Float32Array;
  /** 0..1, how deep a pixel sits in the long shadow cast by ridges under the low sun */
  castShadow: Float32Array;
  /** -1..1, valley floor (negative) to ridge crest (positive) relative to the surrounding land */
  relief: Float32Array;
  /** 1 = land */
  land: Uint8Array;
  /** Sea pixels: distance to the nearest land in meters (0 on land) */
  seaDistM: Float32Array;
  /** Land pixels: distance to the nearest sea in meters (0 at sea) */
  shoreDistM: Float32Array;
  cellM: number;
}

const LAND_MIN_M = 0.75;
/** Exposed earth and rock on steep slopes in the dramatic relief look */
const RUGGED_ROCK: Rgb = [128, 96, 68];

// ---------------------------------------------------------------------------
// Field preparation (once per elevation grid)
// ---------------------------------------------------------------------------

/** Separable [1 2 1]/4 blur, `passes` times. */
function binomialBlur(src: Float32Array, w: number, h: number, passes: number): Float32Array {
  let a = src.slice();
  let b = new Float32Array(w * h);
  for (let p = 0; p < passes; p++) {
    for (let r = 0; r < h; r++) {
      const off = r * w;
      for (let c = 0; c < w; c++) {
        const l = a[off + (c > 0 ? c - 1 : c)];
        const rr = a[off + (c < w - 1 ? c + 1 : c)];
        b[off + c] = (l + 2 * a[off + c] + rr) * 0.25;
      }
    }
    for (let r = 0; r < h; r++) {
      const up = (r > 0 ? r - 1 : r) * w;
      const dn = (r < h - 1 ? r + 1 : r) * w;
      const off = r * w;
      for (let c = 0; c < w; c++) {
        a[off + c] = (b[up + c] + 2 * b[off + c] + b[dn + c]) * 0.25;
      }
    }
  }
  b = a;
  return b;
}

/** Box blur of radius r, three passes (close to a Gaussian with sigma ~ r). */
function wideBlur(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  let a = src.slice();
  const b = new Float32Array(w * h);
  const win = 2 * radius + 1;
  for (let pass = 0; pass < 3; pass++) {
    for (let r = 0; r < h; r++) {
      const off = r * w;
      let sum = 0;
      for (let k = -radius; k <= radius; k++) sum += a[off + Math.min(w - 1, Math.max(0, k))];
      for (let c = 0; c < w; c++) {
        b[off + c] = sum / win;
        sum += a[off + Math.min(w - 1, c + radius + 1)] - a[off + Math.max(0, c - radius)];
      }
    }
    for (let c = 0; c < w; c++) {
      let sum = 0;
      for (let k = -radius; k <= radius; k++) sum += b[Math.min(h - 1, Math.max(0, k)) * w + c];
      for (let r = 0; r < h; r++) {
        a[r * w + c] = sum / win;
        sum += b[Math.min(h - 1, r + radius + 1) * w + c] - b[Math.max(0, r - radius) * w + c];
      }
    }
  }
  return a;
}

/** Two-pass chamfer distance (in pixels) from every pixel to the nearest pixel where `isSource`. */
function chamferDistance(isSource: Uint8Array, w: number, h: number, capPx: number): Float32Array {
  const d = new Float32Array(w * h);
  const D = 1;
  const D2 = Math.SQRT2;
  for (let i = 0; i < w * h; i++) d[i] = isSource[i] ? 0 : capPx;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      let v = d[i];
      if (v === 0) continue;
      if (c > 0) v = Math.min(v, d[i - 1] + D);
      if (r > 0) {
        v = Math.min(v, d[i - w] + D);
        if (c > 0) v = Math.min(v, d[i - w - 1] + D2);
        if (c < w - 1) v = Math.min(v, d[i - w + 1] + D2);
      }
      d[i] = v;
    }
  }
  for (let r = h - 1; r >= 0; r--) {
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      let v = d[i];
      if (v === 0) continue;
      if (c < w - 1) v = Math.min(v, d[i + 1] + D);
      if (r < h - 1) {
        v = Math.min(v, d[i + w] + D);
        if (c < w - 1) v = Math.min(v, d[i + w + 1] + D2);
        if (c > 0) v = Math.min(v, d[i + w - 1] + D2);
      }
      d[i] = v;
    }
  }
  return d;
}

export function buildTerrainField(grid: DemGrid): TerrainField {
  const { width: w, height: h, bounds } = grid;
  const raw = grid.elevations;

  const land = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) land[i] = raw[i] > LAND_MIN_M ? 1 : 0;

  // Smoothing removes canopy/radar speckle (the "crumpled" look) while keeping
  // ridges, valleys and slopes, which are tens of pixels wide.
  const elev = binomialBlur(raw, w, h, 3);
  const broad = wideBlur(elev, w, h, 7);

  const midLat = ((bounds.minLat + bounds.maxLat) / 2) * (Math.PI / 180);
  const cellX = ((bounds.maxLng - bounds.minLng) / (w - 1)) * Math.cos(midLat) * 111320;
  const cellY = ((bounds.maxLat - bounds.minLat) / (h - 1)) * 110540;
  const cellM = (cellX + cellY) / 2;

  // Multi-directional sun: main light from the north-west plus softer fills,
  // so slopes facing any direction keep some form instead of going flat.
  const ALT = (40 * Math.PI) / 180;
  const lights: Array<{ az: number; w: number }> = [
    { az: 315, w: 0.5 },
    { az: 270, w: 0.18 },
    { az: 0, w: 0.18 },
    { az: 225, w: 0.14 },
  ];
  const L = lights.map(({ az, w: wt }) => {
    const a = (az * Math.PI) / 180;
    return {
      x: Math.sin(a) * Math.cos(ALT),
      y: Math.cos(a) * Math.cos(ALT),
      z: Math.sin(ALT),
      w: wt,
    };
  });
  const flatValue = Math.sin(ALT);
  const zFactor = 1.25;

  // Low sun for the dramatic relief overlay: single north-west light near the horizon.
  const LOW_ALT = (24 * Math.PI) / 180;
  const LOW_AZ = (315 * Math.PI) / 180;
  const lowL = {
    x: Math.sin(LOW_AZ) * Math.cos(LOW_ALT),
    y: Math.cos(LOW_AZ) * Math.cos(LOW_ALT),
    z: Math.sin(LOW_ALT),
  };

  const shade = new Float32Array(w * h);
  const slope = new Float32Array(w * h);
  const lowSun = new Float32Array(w * h).fill(1);
  const relief = new Float32Array(w * h);
  for (let r = 0; r < h; r++) {
    const up = (r > 0 ? r - 1 : r) * w;
    const dn = (r < h - 1 ? r + 1 : r) * w;
    const off = r * w;
    for (let c = 0; c < w; c++) {
      const i = off + c;
      if (!land[i]) {
        shade[i] = 1;
        continue;
      }
      const lf = c > 0 ? c - 1 : c;
      const rt = c < w - 1 ? c + 1 : c;
      const dzdx = ((elev[off + rt] - elev[off + lf]) / (2 * cellX)) * zFactor;
      const dzdn = ((elev[up + c] - elev[dn + c]) / (2 * cellY)) * zFactor; // + toward north
      const inv = 1 / Math.sqrt(dzdx * dzdx + dzdn * dzdn + 1);
      const nx = -dzdx * inv;
      const ny = -dzdn * inv;
      const nz = inv;

      let hs = 0;
      for (const l of L) hs += l.w * Math.max(0, nx * l.x + ny * l.y + nz * l.z);
      let s = hs / flatValue;

      // Valley/ridge term: ground above its surroundings catches more sky light.
      const ridgeness = Math.tanh((elev[i] - broad[i]) / 40);
      s *= 1 + 0.16 * ridgeness;

      shade[i] = s;
      slope[i] = 1 - nz / Math.max(1e-6, Math.sqrt(nx * nx + ny * ny + nz * nz));
      lowSun[i] = Math.max(0, nx * lowL.x + ny * lowL.y + nz * lowL.z) / lowL.z;
      relief[i] = Math.tanh((elev[i] - broad[i]) / 55);
    }
  }

  // Long shadows cast by ridges under the low sun (light from the north-west, shadows run
  // south-east). One raster sweep: each pixel inherits the shadow-casting height of its
  // north-west neighbour, lowered by the sun's slope over one diagonal step.
  const castShadow = new Float32Array(w * h);
  {
    const horizon = new Float32Array(w * h);
    const drop = Math.tan(LOW_ALT) * Math.hypot(cellX, cellY);
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        const i = r * w + c;
        const ground = land[i] ? elev[i] : 0;
        const fromNw = r > 0 && c > 0 ? horizon[i - w - 1] - drop : -Infinity;
        horizon[i] = Math.max(ground, fromNw);
        // Depth below the shadow line, eased so thin slivers stay soft.
        castShadow[i] = land[i] && fromNw > ground ? Math.min(1, (fromNw - ground) / 25) : 0;
      }
    }
  }
  const castSoft = binomialBlur(castShadow, w, h, 3);

  const capPx = Math.ceil(2200 / cellM);
  const seaPx = chamferDistance(land, w, h, capPx);
  const notLand = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) notLand[i] = land[i] ? 0 : 1;
  const shorePx = chamferDistance(notLand, w, h, 8);
  const seaDistM = new Float32Array(w * h);
  const shoreDistM = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    seaDistM[i] = seaPx[i] * cellM;
    shoreDistM[i] = shorePx[i] * cellM;
  }

  return {
    width: w,
    height: h,
    bounds,
    elev,
    shade,
    slope,
    lowSun,
    castShadow: castSoft,
    relief,
    land,
    seaDistM,
    shoreDistM,
    cellM,
  };
}

// ---------------------------------------------------------------------------
// Palettes
// ---------------------------------------------------------------------------

type Stop<T> = [number, T];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function rampRgb(stops: Array<Stop<Rgb>>, x: number): Rgb {
  if (x <= stops[0][0]) return stops[0][1];
  for (let k = 1; k < stops.length; k++) {
    const [x1, c1] = stops[k];
    if (x <= x1) {
      const [x0, c0] = stops[k - 1];
      const t = (x - x0) / (x1 - x0);
      return [lerp(c0[0], c1[0], t), lerp(c0[1], c1[1], t), lerp(c0[2], c1[2], t)];
    }
  }
  return stops[stops.length - 1][1];
}

function rampRgba(stops: Array<Stop<[number, number, number, number]>>, x: number) {
  if (x <= stops[0][0]) return stops[0][1];
  for (let k = 1; k < stops.length; k++) {
    const [x1, c1] = stops[k];
    if (x <= x1) {
      const [x0, c0] = stops[k - 1];
      const t = (x - x0) / (x1 - x0);
      return [
        lerp(c0[0], c1[0], t),
        lerp(c0[1], c1[1], t),
        lerp(c0[2], c1[2], t),
        lerp(c0[3], c1[3], t),
      ] as [number, number, number, number];
    }
  }
  return stops[stops.length - 1][1];
}

/** Tropical island ground colors by elevation (m). */
const NATURAL_LAND: Array<Stop<Rgb>> = [
  [0, [118, 150, 84]], // coastal flats, palms, rice paddies
  [30, [98, 140, 70]],
  [90, [70, 118, 58]], // lowland forest
  [180, [74, 108, 56]],
  [280, [104, 114, 70]], // upland scrub
  [400, [138, 132, 98]],
  [600, [160, 152, 128]], // bare ridge tops
];
const NATURAL_SAND: Rgb = [214, 200, 156];
const NATURAL_ROCK: Rgb = [132, 120, 98];

const NIGHT_LAND: Array<Stop<Rgb>> = [
  [0, [46, 62, 68]],
  [120, [66, 82, 88]],
  [300, [98, 110, 114]],
  [550, [134, 142, 142]],
];
const NIGHT_ROCK: Rgb = [92, 98, 100];

/** Sea color by distance from shore (m): turquoise shallows -> open water -> transparent. */
function seaStops(look: TerrainLook, theme: Theme): Array<Stop<[number, number, number, number]>> {
  if (look === 'night') {
    return [
      [0, [70, 170, 196, 0.55]],
      [120, [26, 92, 120, 0.55]],
      [700, [12, 46, 66, 0.45]],
      [1600, [8, 28, 42, 0]],
    ];
  }
  if (theme === 'light') {
    return [
      [0, [118, 208, 200, 0.95]],
      [150, [76, 178, 190, 0.9]],
      [500, [44, 132, 170, 0.75]],
      [1200, [34, 98, 146, 0.45]],
      [2000, [30, 84, 130, 0]],
    ];
  }
  return [
    [0, [72, 156, 152, 0.72]],
    [150, [44, 124, 136, 0.66]],
    [500, [24, 86, 112, 0.55]],
    [1200, [14, 56, 84, 0.3]],
    [2000, [10, 40, 62, 0]],
  ];
}

// ---------------------------------------------------------------------------
// Raster helpers
// ---------------------------------------------------------------------------

async function canvasToUrl(canvas: HTMLCanvasElement): Promise<string> {
  const blob: Blob | null = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/png');
}

function newCanvas(w: number, h: number) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  return { canvas, ctx };
}

/** The detailed ground melts into the satellite picture at the rim instead of ending in a straight cut. */
function fadeRim(out: Uint8ClampedArray, w: number, h: number): void {
  const rim = Math.min(w, h) * 0.06;
  for (let r = 0; r < h; r++) {
    const dr = Math.min(r, h - 1 - r);
    for (let c = 0; c < w; c++) {
      const t = Math.min(dr, c, w - 1 - c) / rim;
      if (t < 1) out[(r * w + c) * 4 + 3] *= t * t * (3 - 2 * t);
    }
  }
}

/** Ground and sea colors, unshaded. Returns '' for the satellite look (imagery is the ground). */
export async function renderTerrainBase(
  field: TerrainField,
  look: TerrainLook,
  theme: Theme,
  dramatic = false
): Promise<string> {
  if (look === 'satellite') return '';
  const { width: w, height: h } = field;
  const { canvas, ctx } = newCanvas(w, h);
  if (!ctx) return '';
  const img = ctx.createImageData(w, h);
  const out = img.data;
  const sea = seaStops(look, theme);
  const dim = look === 'night' ? 1 : theme === 'dark' ? 0.86 : 1;

  for (let i = 0; i < w * h; i++) {
    const p = i * 4;
    if (!field.land[i]) {
      const d = field.seaDistM[i];
      const [r, g, b, a] = rampRgba(sea, d);
      if (a <= 0.003) continue;
      out[p] = r;
      out[p + 1] = g;
      out[p + 2] = b;
      out[p + 3] = Math.round(a * 255);
      continue;
    }

    const e = field.elev[i];
    let col: Rgb;
    if (look === 'night') {
      col = rampRgb(NIGHT_LAND, e);
      const rk = dramatic
        ? Math.min(0.7, Math.max(0, (field.slope[i] - 0.1) * 2.6))
        : Math.min(0.5, Math.max(0, (field.slope[i] - 0.22) * 1.6));
      col = [lerp(col[0], NIGHT_ROCK[0], rk), lerp(col[1], NIGHT_ROCK[1], rk), lerp(col[2], NIGHT_ROCK[2], rk)];
    } else {
      col = rampRgb(NATURAL_LAND, e);
      // Steep ground shows as bare earth and rock; in dramatic mode from gentler slopes and
      // in a warmer, deeper tone, so rugged country stands out from farmland.
      const rk = dramatic
        ? Math.min(0.72, Math.max(0, (field.slope[i] - 0.1) * 2.8))
        : Math.min(0.55, Math.max(0, (field.slope[i] - 0.22) * 1.8));
      const rock = dramatic ? RUGGED_ROCK : NATURAL_ROCK;
      col = [lerp(col[0], rock[0], rk), lerp(col[1], rock[1], rk), lerp(col[2], rock[2], rk)];
      // Beaches: a thin band of sand on low ground right at the water's edge.
      const sd = field.shoreDistM[i];
      if (e < 6 && sd < field.cellM * 2.6) {
        const t = (1 - sd / (field.cellM * 2.6)) * (1 - e / 6);
        col = [lerp(col[0], NATURAL_SAND[0], t), lerp(col[1], NATURAL_SAND[1], t), lerp(col[2], NATURAL_SAND[2], t)];
      }
    }
    out[p] = col[0] * dim;
    out[p + 1] = col[1] * dim;
    out[p + 2] = col[2] * dim;
    out[p + 3] = 255;
  }

  // Bright surf line where the sea touches land (terrain and night looks).
  const surf: Rgb = look === 'night' ? [120, 214, 236] : [232, 244, 238];
  const surfA = look === 'night' ? 0.45 : 0.4;
  for (let i = 0; i < w * h; i++) {
    if (field.land[i]) continue;
    const d = field.seaDistM[i];
    if (d > field.cellM * 1.5) continue;
    const t = surfA * (1 - d / (field.cellM * 1.5));
    const p = i * 4;
    const a0 = out[p + 3] / 255;
    const a = t + a0 * (1 - t);
    if (a <= 0) continue;
    out[p] = (surf[0] * t + out[p] * a0 * (1 - t)) / a;
    out[p + 1] = (surf[1] * t + out[p + 1] * a0 * (1 - t)) / a;
    out[p + 2] = (surf[2] * t + out[p + 2] * a0 * (1 - t)) / a;
    out[p + 3] = Math.round(a * 255);
  }

  fadeRim(out, w, h);
  ctx.putImageData(img, 0, 0);
  return canvasToUrl(canvas);
}

/** Sun and valley shading, drawn above the signal colors. */
export async function renderTerrainShading(
  field: TerrainField,
  look: TerrainLook,
  theme: Theme,
  dramatic = false
): Promise<string> {
  const { width: w, height: h } = field;
  const { canvas, ctx } = newCanvas(w, h);
  if (!ctx) return '';
  const img = ctx.createImageData(w, h);
  const out = img.data;

  const strength = look === 'satellite' ? 0.45 : look === 'night' ? 0.8 : 0.78;
  const shadow: Rgb = theme === 'light' ? [34, 44, 60] : [8, 14, 24];
  const light: Rgb = look === 'night' ? [214, 232, 244] : [255, 246, 222];
  const maxShadow = dramatic ? (theme === 'light' ? 0.62 : 0.74) : theme === 'light' ? 0.5 : 0.62;
  const maxLight = dramatic ? (look === 'night' ? 0.28 : 0.36) : look === 'night' ? 0.22 : 0.28;
  const castA = look === 'satellite' ? 0.22 : 0.34;

  for (let i = 0; i < w * h; i++) {
    if (!field.land[i]) continue;
    let s = field.shade[i];
    if (dramatic) {
      // Low sun: strong light/dark contrast between opposite slopes, long ridge shadows and
      // darker valley floors. All smooth, large-scale terms (no fine-grain texture).
      s = 0.4 * s + 0.6 * field.lowSun[i];
      s -= field.castShadow[i] * (castA / 0.95 / strength);
      s *= 1 + 0.22 * field.relief[i];
    }
    const p = i * 4;
    if (s < 1) {
      out[p] = shadow[0];
      out[p + 1] = shadow[1];
      out[p + 2] = shadow[2];
      out[p + 3] = Math.round(Math.min(maxShadow, (1 - s) * 0.95 * strength) * 255);
    } else {
      out[p] = light[0];
      out[p + 1] = light[1];
      out[p + 2] = light[2];
      out[p + 3] = Math.round(Math.min(maxLight, (s - 1) * 0.55 * strength) * 255);
    }
  }

  fadeRim(out, w, h);
  ctx.putImageData(img, 0, 0);
  return canvasToUrl(canvas);
}

// ---------------------------------------------------------------------------
// Signal colors
// ---------------------------------------------------------------------------

const TIER_KEYS = ['strong', 'usable', 'outdoor', 'dead'] as const;

/**
 * Per-level alpha (0-255) on land, by look. "No signal" is a light grey wash that dims the
 * ground, so only places that do have signal carry color.
 */
const TINT_ALPHA: Record<TerrainLook, [number, number, number, number]> = {
  terrain: [215, 215, 205, 120],
  night: [200, 200, 190, 80],
  satellite: [175, 175, 165, 95],
};

/**
 * Draw signal levels at roughly twice the solver resolution: RSRP is bilinearly
 * interpolated so level boundaries are smooth curves, and land/sea comes from the detailed
 * elevation grid so colors stop exactly at the coastline.
 */
export function renderSignalTint(
  field: TerrainField,
  rsrpGrid: Float32Array,
  gridW: number,
  gridH: number,
  look: TerrainLook,
  maxWidth = 1400,
  outdoorCutoffDbm: number = RSRP_TIERS.outdoorMin
): string {
  const aspect = field.height / field.width;
  const tw = Math.max(256, Math.min(maxWidth, Math.round(gridW * 2.2)));
  const th = Math.round(tw * aspect);
  const { canvas, ctx } = newCanvas(tw, th);
  if (!ctx) return '';
  const img = ctx.createImageData(tw, th);
  const out = img.data;

  const tier = new Uint8Array(tw * th);
  const isLand = new Uint8Array(tw * th);
  const fx = (field.width - 1) / Math.max(1, tw - 1);
  const fy = (field.height - 1) / Math.max(1, th - 1);
  const gx = (gridW - 1) / Math.max(1, tw - 1);
  const gy = (gridH - 1) / Math.max(1, th - 1);

  for (let r = 0; r < th; r++) {
    const frow = Math.round(r * fy) * field.width;
    const yy = r * gy;
    const y0 = Math.floor(yy);
    const y1 = Math.min(gridH - 1, y0 + 1);
    const ty = yy - y0;
    for (let c = 0; c < tw; c++) {
      const i = r * tw + c;
      isLand[i] = field.land[frow + Math.round(c * fx)];
      const xx = c * gx;
      const x0 = Math.floor(xx);
      const x1 = Math.min(gridW - 1, x0 + 1);
      const tx = xx - x0;
      const top = lerp(rsrpGrid[y0 * gridW + x0], rsrpGrid[y0 * gridW + x1], tx);
      const bot = lerp(rsrpGrid[y1 * gridW + x0], rsrpGrid[y1 * gridW + x1], tx);
      const v = lerp(top, bot, ty);
      tier[i] =
        v >= RSRP_TIERS.strongMin ? 0 : v >= RSRP_TIERS.usableMin ? 1 : v >= outdoorCutoffDbm ? 2 : 3;
    }
  }

  const alpha = TINT_ALPHA[look];
  // The colors fade out over the outer band of the analysis area so its edge is not a hard line.
  const featherPx = Math.max(8, Math.round(Math.min(tw, th) * 0.07));
  for (let r = 0; r < th; r++) {
    for (let c = 0; c < tw; c++) {
      const i = r * tw + c;
      const t = tier[i];
      const p = i * 4;
      const [cr, cg, cb] = t === 3 ? NO_SIGNAL_MAP_COLOR : SIGNAL_LEVEL_COLORS[TIER_KEYS[t]];
      // At sea only usable signal is drawn (no grey "no signal" wash over open water), slightly
      // lighter so the water stays readable. This shows how far out boats keep service.
      const sea = !isLand[i];
      if (sea && t === 3) continue;
      // Thin boundary line on the better-signal side of each level change.
      const right = c < tw - 1 ? tier[i + 1] : t;
      const down = r < th - 1 ? tier[i + tw] : t;
      const left = c > 0 ? tier[i - 1] : t;
      const up = r > 0 ? tier[i - tw] : t;
      // No line around "no signal" areas themselves; signal areas get the outline.
      const edge = t < 3 && (right > t || down > t || left > t || up > t);
      if (edge) {
        out[p] = cr * 0.82;
        out[p + 1] = cg * 0.82;
        out[p + 2] = cb * 0.82;
        out[p + 3] = 250;
      } else {
        out[p] = cr;
        out[p + 1] = cg;
        out[p + 2] = cb;
        out[p + 3] = alpha[t];
      }
      const border = Math.min(r, c, th - 1 - r, tw - 1 - c) / featherPx;
      const fade = border >= 1 ? 1 : border * border * (3 - 2 * border);
      out[p + 3] = Math.round(out[p + 3] * (sea ? (edge ? 0.45 : 0.28) : 1) * fade);
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

// ---------------------------------------------------------------------------
// Contours
// ---------------------------------------------------------------------------

/** Drop the stretches of line that run past the rim, where the detailed ground has faded out. */
export function clipLinesToRim(fc: GeoJSON.FeatureCollection, b: DemBounds): GeoJSON.FeatureCollection {
  const rim = Math.min(b.maxLng - b.minLng, b.maxLat - b.minLat) * 0.035;
  const inside = ([lng, lat]: GeoJSON.Position) =>
    lng > b.minLng + rim && lng < b.maxLng - rim && lat > b.minLat + rim && lat < b.maxLat - rim;
  const clip = (line: GeoJSON.Position[]): GeoJSON.Position[][] => {
    const parts: GeoJSON.Position[][] = [];
    let part: GeoJSON.Position[] = [];
    for (const pt of line) {
      if (inside(pt)) part.push(pt);
      else if (part.length) {
        parts.push(part);
        part = [];
      }
    }
    if (part.length) parts.push(part);
    return parts.filter((l) => l.length > 1);
  };
  return {
    ...fc,
    features: fc.features.flatMap((f): GeoJSON.Feature[] => {
      const g = f.geometry;
      if (g.type === 'Point') return inside(g.coordinates) ? [f] : [];
      if (g.type !== 'LineString' && g.type !== 'MultiLineString') return [f];
      const lines = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
      if (lines.every((l) => l.every(inside))) return [f];
      const coordinates = lines.flatMap(clip);
      return coordinates.length ? [{ ...f, geometry: { type: 'MultiLineString', coordinates } }] : [];
    }),
  };
}

/**
 * Extract contour lines (coastline + 25 m minor + 100 m major) and summit labels via
 * marching squares. Elevation is smoothed first so lines follow landforms, not radar noise.
 */
export function buildTopographicContours(
  dem: DemGrid,
  bounds: DemBounds,
  cols = 320,
  rows = 280
): GeoJSON.FeatureCollection {
  const { minLng, maxLng, minLat, maxLat } = bounds;
  const rawGrid = new Float32Array(cols * rows);

  for (let r = 0; r < rows; r++) {
    const lat = maxLat - (r / (rows - 1)) * (maxLat - minLat);
    const off = r * cols;
    for (let c = 0; c < cols; c++) {
      const lng = minLng + (c / (cols - 1)) * (maxLng - minLng);
      rawGrid[off + c] = sampleDemElevation(dem, lng, lat);
    }
  }
  const grid = binomialBlur(rawGrid, cols, rows, 2);
  let maxElev = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] > maxElev) maxElev = grid[i];

  const levels: Array<{ elev: number; kind: 'coast' | 'minor' | 'major' }> = [
    { elev: 1.5, kind: 'coast' },
  ];
  const top = Math.min(Math.ceil(maxElev / 25) * 25, 600);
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
    // The coastline uses the unsmoothed grid so it matches the land mask exactly.
    const src = kind === 'coast' ? rawGrid : grid;
    const segments: Array<[[number, number], [number, number]]> = [];

    for (let r = 0; r < rows - 1; r++) {
      const r0 = r * cols;
      const r1 = (r + 1) * cols;
      for (let c = 0; c < cols - 1; c++) {
        const tl = src[r0 + c];
        const tr = src[r0 + c + 1];
        const br = src[r1 + c + 1];
        const bl = src[r1 + c];

        const mask =
          (tl >= iso ? 8 : 0) | (tr >= iso ? 4 : 0) | (br >= iso ? 2 : 0) | (bl >= iso ? 1 : 0);
        if (mask === 0 || mask === 15) continue;
        const pairs = TABLE[mask];
        if (!pairs) continue;

        const edgePt = (e: number): [number, number] => {
          if (e === 0) return interpEdge(c, r, tl, c + 1, r, tr, iso);
          if (e === 1) return interpEdge(c + 1, r, tr, c + 1, r + 1, br, iso);
          if (e === 2) return interpEdge(c + 1, r + 1, br, c, r + 1, bl, iso);
          return interpEdge(c, r + 1, bl, c, r, tl, iso);
        };

        for (const [eA, eB] of pairs) segments.push([edgePt(eA), edgePt(eB)]);
      }
    }

    if (segments.length > 0) {
      features.push({
        type: 'Feature',
        geometry: { type: 'MultiLineString', coordinates: segments },
        properties: { elevation: iso, kind, label: kind === 'major' ? `${iso} m` : '' },
      });
    }
  }

  // Summits: local maxima above 160 m within ~1 km.
  const peakRadius = Math.max(6, Math.round(cols / 60));
  const step = Math.max(2, Math.round(peakRadius / 3));
  for (let r = peakRadius; r < rows - peakRadius; r += step) {
    for (let c = peakRadius; c < cols - peakRadius; c += step) {
      const h = grid[r * cols + c];
      if (h < 160) continue;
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
          geometry: { type: 'Point', coordinates: [minLng + c * dLng, maxLat - r * dLat] },
          properties: { elevation: Math.round(h), kind: 'peak-label', label: `▲ ${Math.round(h)} m` },
        });
      }
    }
  }

  return { type: 'FeatureCollection', features };
}
