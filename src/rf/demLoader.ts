/**
 * Real AWS Open Data Mapzen Terrarium DEM Loader & Elevation Sampler
 * Decoding formula: elevation_m = (R * 256 + G + B / 256) - 32768
 *
 * Loads pre-cached local tiles from `/data/dem-pack/{z}/{x}/{y}.png` first
 * for 100% offline LGU demos, falling back transparently to live AWS S3.
 * Supports hybrid z=13 (19 m/px Burias Island) + z=12 (regional donor ridges)
 * with smooth bilinear resampling.
 */

export interface DemBounds {
  minLng: number;
  minLat: number;
  maxLng: number;
  maxLat: number;
}

export interface DemGrid {
  width: number;
  height: number;
  bounds: DemBounds;
  /** Row-major Float32 elevations in meters AMSL: row 0 = maxLat (north), row height-1 = minLat (south) */
  elevations: Float32Array;
  zoom: number;
  source: 'offline-pack' | 'aws-live' | 'mixed';
  minElevationM: number;
  maxElevationM: number;
}

const LOCAL_TERRARIUM = '/data/dem-pack';
const AWS_TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';

const tileCache = new Map<string, Float32Array>();

export function decodeTerrariumRgb(r: number, g: number, b: number): number {
  return r * 256 + g + b / 256 - 32768;
}

export function lngToTileXFloat(lng: number, z: number): number {
  return ((lng + 180) / 360) * (1 << z);
}

export function latToTileYFloat(lat: number, z: number): number {
  const rad = (lat * Math.PI) / 180;
  return (
    ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * (1 << z)
  );
}

async function fetchTileImageBitmap(url: string): Promise<ImageBitmap | null> {
  try {
    const resp = await fetch(url, { mode: 'cors' });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    if (blob.size < 100) return null;
    return await createImageBitmap(blob);
  } catch {
    return null;
  }
}

async function loadTerrariumTile(
  z: number,
  x: number,
  y: number
): Promise<{ data: Float32Array; fromLocal: boolean } | null> {
  const key = `${z}/${x}/${y}`;
  const cached = tileCache.get(key);
  if (cached) {
    return { data: cached, fromLocal: true };
  }

  let bitmap = await fetchTileImageBitmap(`${LOCAL_TERRARIUM}/${z}/${x}/${y}.png`);
  let fromLocal = true;
  if (!bitmap) {
    bitmap = await fetchTileImageBitmap(`${AWS_TERRARIUM}/${z}/${x}/${y}.png`);
    fromLocal = false;
  }
  if (!bitmap) return null;

  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, 256, 256);
  bitmap.close();

  const rgba = ctx.getImageData(0, 0, 256, 256).data;
  const elev = new Float32Array(256 * 256);
  for (let i = 0; i < 256 * 256; i++) {
    const h = decodeTerrariumRgb(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    // Clamp ocean floor bathymetry & any rare nodata spikes to [0, 3500] m MSL
    elev[i] = h < 0 || h > 3500 ? 0 : h;
  }

  tileCache.set(key, elev);
  return { data: elev, fromLocal };
}

/**
 * Bilinear sample from a map of decoded 256x256 tiles at zoom `z`.
 * Seamlessly interpolates across tile boundaries when neighbor tiles exist.
 */
function sampleTilePyramidBilinear(
  tileMap: Map<string, Float32Array>,
  lng: number,
  lat: number,
  zoom: number
): number | null {
  const txFloat = lngToTileXFloat(lng, zoom);
  const tyFloat = latToTileYFloat(lat, zoom);
  const gx = txFloat * 256 - 0.5;
  const gy = tyFloat * 256 - 0.5;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;

  const readPx = (px: number, py: number): number | null => {
    const tx = Math.floor(px / 256);
    const ty = Math.floor(py / 256);
    const tile = tileMap.get(`${tx}/${ty}`);
    if (!tile) return null;
    const lx = ((px % 256) + 256) % 256;
    const ly = ((py % 256) + 256) % 256;
    return tile[ly * 256 + lx];
  };

  const h00 = readPx(x0, y0);
  if (h00 === null) return null;
  const h10 = readPx(x0 + 1, y0) ?? h00;
  const h01 = readPx(x0, y0 + 1) ?? h00;
  const h11 = readPx(x0 + 1, y0 + 1) ?? h10;

  const top = h00 + (h10 - h00) * fx;
  const bot = h01 + (h11 - h01) * fx;
  return top + (bot - top) * fy;
}

/**
 * Default Burias + Mainland Donor Ridge bounds (z=10–12 offline pack)
 */
export const BURIAS_REGIONAL_DEM_BOUNDS: DemBounds = {
  minLng: 122.64,
  minLat: 12.78,
  maxLng: 123.34,
  maxLat: 13.54,
};

/**
 * High-resolution Burias Island bounds cached at z=13 (~19 m/pixel)
 */
export const BURIAS_ISLAND_HIRES_BOUNDS: DemBounds = {
  minLng: 122.88,
  minLat: 12.82,
  maxLng: 123.30,
  maxLat: 13.22,
};

async function loadTileRange(
  bounds: DemBounds,
  zoom: number
): Promise<{ tileMap: Map<string, Float32Array>; localCount: number; remoteCount: number }> {
  const xMin = Math.floor(lngToTileXFloat(bounds.minLng, zoom));
  const xMax = Math.floor(lngToTileXFloat(bounds.maxLng, zoom));
  const yMin = Math.floor(latToTileYFloat(bounds.maxLat, zoom));
  const yMax = Math.floor(latToTileYFloat(bounds.minLat, zoom));

  const tilePromises: Array<
    Promise<{ x: number; y: number; tile: { data: Float32Array; fromLocal: boolean } | null }>
  > = [];

  for (let x = xMin; x <= xMax; x++) {
    for (let y = yMin; y <= yMax; y++) {
      tilePromises.push(
        loadTerrariumTile(zoom, x, y).then((tile) => ({ x, y, tile }))
      );
    }
  }

  const loaded = await Promise.all(tilePromises);
  const tileMap = new Map<string, Float32Array>();
  let localCount = 0;
  let remoteCount = 0;

  for (const item of loaded) {
    if (item.tile) {
      tileMap.set(`${item.x}/${item.y}`, item.tile.data);
      if (item.tile.fromLocal) localCount++;
      else remoteCount++;
    }
  }

  return { tileMap, localCount, remoteCount };
}

/**
 * Known waterways the elevation tiles miss. Narrow tidal channels under mangrove are recorded a few
 * metres above sea level, which cuts real lagoons off from the sea. `path` is the channel's route
 * (lng, lat), traced from satellite imagery from inside the lagoon out to open water.
 */
export const KNOWN_WATERWAYS: ReadonlyArray<{
  name: string;
  path: ReadonlyArray<readonly [number, number]>;
  /** How far (m) the true channel may sit from the traced route (tracing error). */
  corridorM: number;
  /** Width (m) of water carved along the channel. */
  widthM: number;
}> = [
  {
    // Pinamasingan lagoon (San Pascual) opens to the sea through a channel on its north-east side.
    name: 'Pinamasingan lagoon channel',
    path: [
      [123.0339, 13.1057],
      [123.039, 13.1103],
      [123.0411, 13.1133],
      [123.0422, 13.116],
      [123.0436, 13.119],
      [123.0451, 13.1209],
      [123.0469, 13.1225],
      [123.049, 13.1236],
      [123.0516, 13.1244],
    ],
    corridorM: 400,
    widthM: 180,
  },
];

const M_PER_DEG_LAT = 111_320;

/**
 * Carve each known waterway into the grid: find the lowest-lying route through the corridor around
 * the traced path (Dijkstra, cost rising steeply with ground height), then lower a band `widthM`
 * wide along that route to sea level. Returns the number of cells lowered.
 */
export function carveKnownWaterways(
  elevations: Float32Array,
  width: number,
  height: number,
  bounds: DemBounds,
  waterways = KNOWN_WATERWAYS
): number {
  const lngSpan = bounds.maxLng - bounds.minLng;
  const latSpan = bounds.maxLat - bounds.minLat;
  let lowered = 0;

  for (const ww of waterways) {
    const midLat = ww.path.reduce((acc, p) => acc + p[1], 0) / ww.path.length;
    const mPerDegLng = M_PER_DEG_LAT * Math.cos((midLat * Math.PI) / 180);
    const cellW = (lngSpan / (width - 1)) * mPerDegLng;
    const cellH = (latSpan / (height - 1)) * M_PER_DEG_LAT;
    const toXY = (lng: number, lat: number): [number, number] => [
      ((lng - bounds.minLng) / lngSpan) * (width - 1),
      ((bounds.maxLat - lat) / latSpan) * (height - 1),
    ];
    const pts = ww.path.map(([lng, lat]) => toXY(lng, lat));
    if (pts.some(([x, y]) => x < 0 || y < 0 || x > width - 1 || y > height - 1)) continue;

    // Distance (m) from a cell to the traced route
    const distToPath = (x: number, y: number): number => {
      let best = Infinity;
      for (let k = 0; k < pts.length - 1; k++) {
        const ax = pts[k][0] * cellW;
        const ay = pts[k][1] * cellH;
        const bx = pts[k + 1][0] * cellW;
        const by = pts[k + 1][1] * cellH;
        const px = x * cellW;
        const py = y * cellH;
        const dx = bx - ax;
        const dy = by - ay;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(px - (ax + t * dx), py - (ay + t * dy)));
      }
      return best;
    };

    // Corridor bounding box
    const pad = ww.corridorM / Math.min(cellW, cellH) + 2;
    const x0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[0])) - pad));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(...pts.map((p) => p[0])) + pad));
    const y0 = Math.max(0, Math.floor(Math.min(...pts.map((p) => p[1])) - pad));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(...pts.map((p) => p[1])) + pad));
    const bw = x1 - x0 + 1;
    const bh = y1 - y0 + 1;
    const inCorridor = new Uint8Array(bw * bh);
    const pathDist = new Float32Array(bw * bh);
    for (let y = 0; y < bh; y++) {
      for (let x = 0; x < bw; x++) {
        const d = distToPath(x + x0, y + y0);
        pathDist[y * bw + x] = d;
        inCorridor[y * bw + x] = d <= ww.corridorM ? 1 : 0;
      }
    }

    // Dijkstra over the corridor (8-neighbour), cost = step length x (1 + 4 per metre above sea)
    const [sx, sy] = pts[0];
    const [ex, ey] = pts[pts.length - 1];
    const start = Math.round(sy - y0) * bw + Math.round(sx - x0);
    const goal = Math.round(ey - y0) * bw + Math.round(ex - x0);
    const cost = new Float64Array(bw * bh).fill(Infinity);
    const prev = new Int32Array(bw * bh).fill(-1);
    const done = new Uint8Array(bw * bh);
    // Binary heap of [cost, index]
    const heapC: number[] = [];
    const heapI: number[] = [];
    const push = (c: number, i: number) => {
      let k = heapC.length;
      heapC.push(c);
      heapI.push(i);
      while (k > 0) {
        const p = (k - 1) >> 1;
        if (heapC[p] <= heapC[k]) break;
        [heapC[p], heapC[k]] = [heapC[k], heapC[p]];
        [heapI[p], heapI[k]] = [heapI[k], heapI[p]];
        k = p;
      }
    };
    const pop = (): number => {
      const top = heapI[0];
      const lastC = heapC.pop()!;
      const lastI = heapI.pop()!;
      if (heapC.length > 0) {
        heapC[0] = lastC;
        heapI[0] = lastI;
        let k = 0;
        for (;;) {
          const l = 2 * k + 1;
          const r = l + 1;
          let m = k;
          if (l < heapC.length && heapC[l] < heapC[m]) m = l;
          if (r < heapC.length && heapC[r] < heapC[m]) m = r;
          if (m === k) break;
          [heapC[m], heapC[k]] = [heapC[k], heapC[m]];
          [heapI[m], heapI[k]] = [heapI[k], heapI[m]];
          k = m;
        }
      }
      return top;
    };
    cost[start] = 0;
    push(0, start);
    while (heapC.length > 0) {
      const i = pop();
      if (done[i]) continue;
      done[i] = 1;
      if (i === goal) break;
      const cx = i % bw;
      const cy = (i / bw) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= bw || ny >= bh) continue;
          const j = ny * bw + nx;
          if (!inCorridor[j] || done[j]) continue;
          const h = Math.max(0, elevations[(ny + y0) * width + (nx + x0)]);
          const step = Math.hypot(dx * cellW, dy * cellH) * (1 + 4 * h);
          if (cost[i] + step < cost[j]) {
            cost[j] = cost[i] + step;
            prev[j] = i;
            push(cost[j], j);
          }
        }
      }
    }
    if (prev[goal] < 0 && goal !== start) continue;

    // Lower a band around the found route to sea level
    const halfW = ww.widthM / 2;
    const rx = Math.ceil(halfW / cellW);
    const ry = Math.ceil(halfW / cellH);
    for (let i = goal; i >= 0; i = prev[i]) {
      const cx = i % bw;
      const cy = (i / bw) | 0;
      for (let dy = -ry; dy <= ry; dy++) {
        for (let dx = -rx; dx <= rx; dx++) {
          if (Math.hypot(dx * cellW, dy * cellH) > halfW) continue;
          const gx = cx + dx + x0;
          const gy = cy + dy + y0;
          if (gx < 0 || gy < 0 || gx >= width || gy >= height) continue;
          const g = gy * width + gx;
          if (elevations[g] > 0) {
            elevations[g] = 0;
            lowered++;
          }
        }
      }
      if (i === start) break;
    }
  }
  return lowered;
}

export async function loadDemGrid(
  bounds: DemBounds = BURIAS_REGIONAL_DEM_BOUNDS,
  width = 1536,
  height = 1536,
  zoom = 12,
  highResOverlay?: { bounds: DemBounds; zoom: number }
): Promise<DemGrid> {
  const [baseResult, hiResult] = await Promise.all([
    loadTileRange(bounds, zoom),
    highResOverlay ? loadTileRange(highResOverlay.bounds, highResOverlay.zoom) : Promise.resolve(null),
  ]);

  const localCount = baseResult.localCount + (hiResult?.localCount ?? 0);
  const remoteCount = baseResult.remoteCount + (hiResult?.remoteCount ?? 0);

  const elevations = new Float32Array(width * height);
  let minElevationM = Infinity;
  let maxElevationM = -Infinity;

  const hiBounds = highResOverlay?.bounds;
  const hiZoom = highResOverlay?.zoom ?? zoom;
  const hiMap = hiResult?.tileMap;

  for (let row = 0; row < height; row++) {
    const vFrac = row / (height - 1);
    const lat = bounds.maxLat - vFrac * (bounds.maxLat - bounds.minLat);

    for (let col = 0; col < width; col++) {
      const uFrac = col / (width - 1);
      const lng = bounds.minLng + uFrac * (bounds.maxLng - bounds.minLng);

      let h: number | null = null;
      if (
        hiMap &&
        hiBounds &&
        lng >= hiBounds.minLng &&
        lng <= hiBounds.maxLng &&
        lat >= hiBounds.minLat &&
        lat <= hiBounds.maxLat
      ) {
        h = sampleTilePyramidBilinear(hiMap, lng, lat, hiZoom);
      }
      if (h === null) {
        h = sampleTilePyramidBilinear(baseResult.tileMap, lng, lat, zoom) ?? 0;
      }

      elevations[row * width + col] = h;
      if (h < minElevationM) minElevationM = h;
      if (h > maxElevationM) maxElevationM = h;
    }
  }

  carveKnownWaterways(elevations, width, height, bounds);

  if (!Number.isFinite(minElevationM)) minElevationM = 0;
  if (!Number.isFinite(maxElevationM)) maxElevationM = 0;

  const source: DemGrid['source'] =
    remoteCount === 0 ? 'offline-pack' : localCount === 0 ? 'aws-live' : 'mixed';

  return {
    width,
    height,
    bounds,
    elevations,
    zoom: highResOverlay ? highResOverlay.zoom : zoom,
    source,
    minElevationM,
    maxElevationM,
  };
}

/** Bilinear ground elevation query in meters AMSL from a loaded DemGrid */
export function sampleDemElevation(
  grid: DemGrid | null,
  lng: number,
  lat: number
): number {
  if (!grid) return 0;
  const { minLng, maxLng, minLat, maxLat } = grid.bounds;
  const u = (lng - minLng) / (maxLng - minLng);
  const v = (maxLat - lat) / (maxLat - minLat);
  if (u < 0 || u > 1 || v < 0 || v > 1) return 0;

  const x = u * (grid.width - 1);
  const y = v * (grid.height - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(grid.width - 1, x0 + 1);
  const y1 = Math.min(grid.height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;

  const w = grid.width;
  const h00 = grid.elevations[y0 * w + x0];
  const h10 = grid.elevations[y0 * w + x1];
  const h01 = grid.elevations[y1 * w + x0];
  const h11 = grid.elevations[y1 * w + x1];

  const top = h00 + (h10 - h00) * fx;
  const bot = h01 + (h11 - h01) * fx;
  return top + (bot - top) * fy;
}
