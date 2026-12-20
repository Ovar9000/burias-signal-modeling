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
const prebakedCache = new Map<string, Promise<DemGrid | null>>();

/** Shared offscreen 256x256 canvas reused across Terrarium tile decodes (fallback path). */
let sharedDecodeCtx: CanvasRenderingContext2D | null = null;
function getDecodeCtx(): CanvasRenderingContext2D | null {
  if (sharedDecodeCtx) return sharedDecodeCtx;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  sharedDecodeCtx = canvas.getContext('2d', { willReadFrequently: true });
  return sharedDecodeCtx;
}

/**
 * Decode a compact `.bdem` v1 binary DEM buffer (64-byte header + deflate-raw row-delta uint16).
 * Matches `scripts/build_dem_pack_binary.py` with ~3-4 mm vertical precision and exact 0 m sea level.
 */
export async function decodeBdemBuffer(buf: ArrayBuffer): Promise<DemGrid> {
  if (buf.byteLength < 64) {
    throw new Error('Invalid BDEM buffer: too short');
  }
  const view = new DataView(buf);
  const magic =
    String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== 'BDEM') {
    throw new Error(`Invalid BDEM magic: ${magic}`);
  }
  const version = view.getUint16(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported BDEM version: ${version}`);
  }
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const zoom = view.getUint32(16, true);
  const minLng = view.getFloat64(20, true);
  const minLat = view.getFloat64(28, true);
  const maxLng = view.getFloat64(36, true);
  const maxLat = view.getFloat64(44, true);
  const minElevationM = view.getFloat32(52, true);
  const maxElevationM = view.getFloat32(56, true);
  const scale = view.getFloat32(60, true);

  const compressed = new Uint8Array(buf, 64);
  const ds = new DecompressionStream('deflate-raw');
  const rawBuf = await new Response(new Blob([compressed]).stream().pipeThrough(ds)).arrayBuffer();
  const deltas = new Uint16Array(rawBuf);
  const total = width * height;
  if (deltas.length < total) {
    throw new Error(`BDEM payload truncated: got ${deltas.length}, expected ${total}`);
  }

  const elevations = new Float32Array(total);
  for (let row = 0; row < height; row++) {
    const off = row * width;
    let acc = deltas[off];
    elevations[off] = minElevationM + acc * scale;
    for (let col = 1; col < width; col++) {
      acc = (acc + deltas[off + col]) & 0xffff;
      elevations[off + col] = minElevationM + acc * scale;
    }
  }

  return {
    width,
    height,
    bounds: { minLng, minLat, maxLng, maxLat },
    elevations,
    zoom,
    source: 'offline-pack',
    minElevationM,
    maxElevationM,
  };
}

/** Inline Web Worker source for parallel off-main-thread .bdem fetch + deflate-raw + delta decode. */
const BDEM_WORKER_CODE = `
self.onmessage = async (ev) => {
  const { id, url } = ev.data;
  try {
    const resp = await fetch(url, { mode: 'cors', credentials: 'omit' });
    if (!resp.ok) { self.postMessage({ id, grid: null }); return; }
    const buf = await resp.arrayBuffer();
    if (buf.byteLength < 64) { self.postMessage({ id, grid: null }); return; }
    const view = new DataView(buf);
    if (
      view.getUint8(0) !== 66 || view.getUint8(1) !== 68 ||
      view.getUint8(2) !== 69 || view.getUint8(3) !== 77 ||
      view.getUint16(4, true) !== 1
    ) {
      self.postMessage({ id, grid: null });
      return;
    }
    const width = view.getUint32(8, true);
    const height = view.getUint32(12, true);
    const zoom = view.getUint32(16, true);
    const minLng = view.getFloat64(20, true);
    const minLat = view.getFloat64(28, true);
    const maxLng = view.getFloat64(36, true);
    const maxLat = view.getFloat64(44, true);
    const minElevationM = view.getFloat32(52, true);
    const maxElevationM = view.getFloat32(56, true);
    const scale = view.getFloat32(60, true);

    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(new Uint8Array(buf, 64));
    writer.close();
    const rawBuf = await new Response(ds.readable).arrayBuffer();
    const deltas = new Uint16Array(rawBuf);
    const total = width * height;
    const elevations = new Float32Array(total);
    for (let row = 0; row < height; row++) {
      const off = row * width;
      let acc = deltas[off];
      elevations[off] = minElevationM + acc * scale;
      for (let col = 1; col < width; col++) {
        acc = (acc + deltas[off + col]) & 0xffff;
        elevations[off + col] = minElevationM + acc * scale;
      }
    }
    self.postMessage({
      id,
      grid: {
        width,
        height,
        bounds: { minLng, minLat, maxLng, maxLat },
        elevations,
        zoom,
        source: 'offline-pack',
        minElevationM,
        maxElevationM,
      },
    }, [elevations.buffer]);
  } catch {
    self.postMessage({ id, grid: null });
  }
};
`;

let bdemWorkerBlobUrl: string | null = null;

function decodeBdemInWorker(url: string): Promise<DemGrid | null> {
  if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      if (!bdemWorkerBlobUrl) {
        bdemWorkerBlobUrl = URL.createObjectURL(
          new Blob([BDEM_WORKER_CODE], { type: 'application/javascript' })
        );
      }
      const absUrl = typeof location !== 'undefined' ? new URL(url, location.href).href : url;
      const worker = new Worker(bdemWorkerBlobUrl);
      const timer = setTimeout(() => {
        worker.terminate();
        resolve(null);
      }, 10000);
      worker.onmessage = (ev: MessageEvent<{ grid: DemGrid | null }>) => {
        clearTimeout(timer);
        worker.terminate();
        resolve(ev.data?.grid ?? null);
      };
      worker.onerror = () => {
        clearTimeout(timer);
        worker.terminate();
        resolve(null);
      };
      worker.postMessage({ id: 1, url: absUrl });
    } catch {
      resolve(null);
    }
  });
}

/** Fetch and decode a pre-baked `.bdem` asset off the main thread with in-flight deduplication. */
export function loadPrebakedDem(url: string): Promise<DemGrid | null> {
  const existing = prebakedCache.get(url);
  if (existing) return existing;

  // Reuse early-boot pre-decoded visual DEM or persistent worker started in index.html at t ~ 3 ms
  const boot = (
    globalThis as unknown as {
      __BURIAS_BOOT__?: {
        visualDem?: Promise<DemGrid | null>;
        decodeBdem?: (u: string) => Promise<DemGrid | null>;
      };
    }
  ).__BURIAS_BOOT__;

  if (url === '/data/burias-dem-visual.bdem' && boot?.visualDem) {
    prebakedCache.set(url, boot.visualDem);
    return boot.visualDem;
  }

  const p = (async (): Promise<DemGrid | null> => {
    try {
      if (boot?.decodeBdem) {
        const res = await boot.decodeBdem(url);
        if (res) return res;
      }
      if (typeof fetch === 'undefined' || typeof DecompressionStream === 'undefined') return null;
      // Prefer parallel off-main-thread Web Worker decoding (zero-copy Float32Array transfer)
      const workerGrid = await decodeBdemInWorker(url);
      if (workerGrid) return workerGrid;
      const resp = await fetch(url, { mode: 'cors', credentials: 'same-origin' });
      if (!resp.ok) return null;
      const buf = await resp.arrayBuffer();
      if (buf.byteLength < 64) return null;
      return await decodeBdemBuffer(buf);
    } catch {
      return null;
    }
  })();
  prebakedCache.set(url, p);
  return p;
}

function boundsMatch(a: DemBounds, b: DemBounds): boolean {
  return (
    Math.abs(a.minLng - b.minLng) < 1e-6 &&
    Math.abs(a.minLat - b.minLat) < 1e-6 &&
    Math.abs(a.maxLng - b.maxLng) < 1e-6 &&
    Math.abs(a.maxLat - b.maxLat) < 1e-6
  );
}

const PREBAKED_CATALOG: ReadonlyArray<{
  url: string;
  bounds: DemBounds;
  width: number;
  height: number;
  hiZoom: number;
}> = [
  {
    url: '/data/burias-dem-regional.bdem',
    bounds: { minLng: 122.64, minLat: 12.78, maxLng: 123.34, maxLat: 13.54 },
    width: 2048,
    height: 2048,
    hiZoom: 13,
  },
  {
    url: '/data/burias-dem-visual.bdem',
    bounds: { minLng: 122.74, minLat: 12.82, maxLng: 123.32, maxLat: 13.30 },
    width: 2600,
    height: 2150,
    hiZoom: 13,
  },
];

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

  const ctx = getDecodeCtx();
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

interface TileGrid {
  xMin: number;
  yMin: number;
  nx: number;
  ny: number;
  tiles: Array<Float32Array | null>;
}

/** Fast flat-array bilinear sample (no string allocations, row gy/y0/fy hoisted). */
function sampleTileGridBilinear(
  grid: TileGrid,
  gx: number,
  y0: number,
  fy: number
): number | null {
  const x0 = Math.floor(gx);
  const fx = gx - x0;
  const { xMin, yMin, nx, ny, tiles } = grid;

  const readPx = (px: number, py: number): number | null => {
    const tx = (px >> 8) - xMin;
    const ty = (py >> 8) - yMin;
    if (tx < 0 || ty < 0 || tx >= nx || ty >= ny) return null;
    const tile = tiles[ty * nx + tx];
    if (!tile) return null;
    return tile[((py & 255) << 8) | (px & 255)];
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
): Promise<{ tileGrid: TileGrid; localCount: number; remoteCount: number }> {
  const xMin = Math.floor(lngToTileXFloat(bounds.minLng, zoom));
  const xMax = Math.floor(lngToTileXFloat(bounds.maxLng, zoom));
  const yMin = Math.floor(latToTileYFloat(bounds.maxLat, zoom));
  const yMax = Math.floor(latToTileYFloat(bounds.minLat, zoom));
  const nx = xMax - xMin + 1;
  const ny = yMax - yMin + 1;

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
  const tiles = new Array<Float32Array | null>(nx * ny).fill(null);
  let localCount = 0;
  let remoteCount = 0;

  for (const item of loaded) {
    if (item.tile) {
      tiles[(item.y - yMin) * nx + (item.x - xMin)] = item.tile.data;
      if (item.tile.fromLocal) localCount++;
      else remoteCount++;
    }
  }

  return { tileGrid: { xMin, yMin, nx, ny, tiles }, localCount, remoteCount };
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
  // Fast path: load pre-baked single-file .bdem binary (1 HTTP request, ~15-25ms decode)
  const effectiveZoom = highResOverlay ? highResOverlay.zoom : zoom;
  const prebaked = PREBAKED_CATALOG.find(
    (entry) =>
      entry.width === width &&
      entry.height === height &&
      entry.hiZoom === effectiveZoom &&
      boundsMatch(entry.bounds, bounds)
  );
  if (prebaked) {
    const fastGrid = await loadPrebakedDem(prebaked.url);
    if (fastGrid) return fastGrid;
  }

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
  const hiGrid = hiResult?.tileGrid;
  const baseGrid = baseResult.tileGrid;

  // Precompute per-column lng & tile-x coordinates (hoisted outside row loop)
  const colLng = new Float64Array(width);
  const colBaseGx = new Float64Array(width);
  const colHiGx = hiGrid ? new Float64Array(width) : null;
  const baseScale = (1 << zoom) * 256;
  const hiScale = (1 << hiZoom) * 256;
  const lngSpan = bounds.maxLng - bounds.minLng;
  const latSpan = bounds.maxLat - bounds.minLat;

  for (let col = 0; col < width; col++) {
    const lng = bounds.minLng + (col / (width - 1)) * lngSpan;
    colLng[col] = lng;
    colBaseGx[col] = ((lng + 180) / 360) * baseScale - 0.5;
    if (colHiGx) colHiGx[col] = ((lng + 180) / 360) * hiScale - 0.5;
  }

  for (let row = 0; row < height; row++) {
    const lat = bounds.maxLat - (row / (height - 1)) * latSpan;
    const baseGy = latToTileYFloat(lat, zoom) * 256 - 0.5;
    const baseY0 = Math.floor(baseGy);
    const baseFy = baseGy - baseY0;

    const inHiLat = Boolean(hiGrid && hiBounds && lat >= hiBounds.minLat && lat <= hiBounds.maxLat);
    let hiY0 = 0;
    let hiFy = 0;
    if (inHiLat) {
      const hiGy = latToTileYFloat(lat, hiZoom) * 256 - 0.5;
      hiY0 = Math.floor(hiGy);
      hiFy = hiGy - hiY0;
    }

    const rowOff = row * width;
    for (let col = 0; col < width; col++) {
      let h: number | null = null;
      if (inHiLat && hiGrid && hiBounds && colHiGx) {
        const lng = colLng[col];
        if (lng >= hiBounds.minLng && lng <= hiBounds.maxLng) {
          h = sampleTileGridBilinear(hiGrid, colHiGx[col], hiY0, hiFy);
        }
      }
      if (h === null) {
        h = sampleTileGridBilinear(baseGrid, colBaseGx[col], baseY0, baseFy) ?? 0;
      }

      elevations[rowOff + col] = h;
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
    zoom: effectiveZoom,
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
