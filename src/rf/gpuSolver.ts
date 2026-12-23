import { ITU_P838_COEFFS, RSRP_TIERS } from './constants';
import { getBandPreset } from '../data/presets';
import { sampleDemElevation, type DemBounds, type DemGrid } from './demLoader';
import {
  calcModelBaseLossDb,
  calcRainFadeDb,
  calcRsrpPerReOffsetDb,
  calcSlantCanopyClutterDb,
  diffractionSampleCount,
  calcSectorAntennaGainDb,
  calcTerrainDiffractionDb,
  getRainRateFromCondition,
  haversineDistanceM,
  initialBearingDeg,
} from './propagation';
import rfComputeWgsl from './shaders/rfCompute.wgsl?raw';
import { RF_FALLBACK_FRAG_GLSL, RF_FALLBACK_VERT_GLSL } from './shaders/rfFallback.glsl';
import type {
  ProposedTower,
  RFEnvironmentConfig,
  SignalResolutionPreset,
} from '../types/rf';

export type SolverBackend = 'webgpu' | 'webgl2' | 'cpu';

export interface SignalResolutionProfile {
  grid: number;
  diffStepM: number;
  diffMaxSteps: number;
  overlayMaxWidth: number;
  approxCellM: number;
}

export const SIGNAL_RESOLUTION_PROFILES: Record<SignalResolutionPreset, SignalResolutionProfile> = {
  standard: { grid: 640, diffStepM: 50, diffMaxSteps: 160, overlayMaxWidth: 1600, approxCellM: 90 },
  high: { grid: 1024, diffStepM: 25, diffMaxSteps: 280, overlayMaxWidth: 2600, approxCellM: 55 },
  ultra: { grid: 1536, diffStepM: 18, diffMaxSteps: 360, overlayMaxWidth: 2600, approxCellM: 37 },
};

export function getSignalResolutionProfile(
  preset: SignalResolutionPreset = 'high'
): SignalResolutionProfile {
  return SIGNAL_RESOLUTION_PROFILES[preset] ?? SIGNAL_RESOLUTION_PROFILES.high;
}

export interface CoverageResult {
  backend: SolverBackend;
  width: number;
  height: number;
  bounds: DemBounds;
  rsrpGrid: Float32Array;
  imageDataUrl: string;
  computeMs: number;
  sectorCount: number;
  /** 1 = land, 0 = sea, same layout as rsrpGrid */
  landMask: Uint8Array;
}

interface SolveParams {
  towers: ProposedTower[];
  dem: DemGrid;
  env: RFEnvironmentConfig;
  bounds: DemBounds;
  resolution: number;
  skipDataUrl?: boolean;
  /** Optional diffraction terrain sampling spacing in meters (defaults from env.signalResolution) */
  diffStepM?: number;
  /** Optional max diffraction samples per path (defaults from env.signalResolution) */
  diffMaxSteps?: number;
  /** Checked between slices of work: return true once a newer request made this one pointless. */
  isCancelled?: () => boolean;
}

/** Thrown when `isCancelled` said so. Not a failure. */
export class SolveCancelledError extends Error {
  constructor() {
    super('Solve cancelled by a newer one');
    this.name = 'SolveCancelledError';
  }
}

/** Let the page breathe: draw a frame, answer a click. */
function nextTask(delayMs = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

/** Aim for slices about this long, well under the ~2 s after which Windows resets a graphics chip. */
const SLICE_TARGET_MS = 24;
const FIRST_SLICE_ROWS = 64;

interface FlattenedSector {
  lng: number;
  lat: number;
  txAmslM: number;
  txAglM: number;
  freqMHz: number;
  eirpBaseDbm: number;
  azimuthDeg: number;
  hpbwDeg: number;
  vpbwDeg: number;
  totalTiltDeg: number;
  gammaR: number;
  rainD0: number;
}

function getRainGammaAndD0(freqMHz: number, rainRateMmHr: number): { gammaR: number; d0: number } {
  if (rainRateMmHr <= 0.1) return { gammaR: 0, d0: 35 };
  const fGHz = Math.max(0.5, freqMHz / 1000);
  let lower = ITU_P838_COEFFS[0];
  let upper = ITU_P838_COEFFS[ITU_P838_COEFFS.length - 1];
  for (let i = 0; i < ITU_P838_COEFFS.length - 1; i++) {
    if (fGHz >= ITU_P838_COEFFS[i].fGHz && fGHz <= ITU_P838_COEFFS[i + 1].fGHz) {
      lower = ITU_P838_COEFFS[i];
      upper = ITU_P838_COEFFS[i + 1];
      break;
    }
  }
  let k: number;
  let alpha: number;
  if (fGHz <= lower.fGHz) {
    k = lower.k;
    alpha = lower.alpha;
  } else if (fGHz >= upper.fGHz) {
    k = upper.k;
    alpha = upper.alpha;
  } else {
    const t =
      (Math.log(fGHz) - Math.log(lower.fGHz)) /
      (Math.log(upper.fGHz) - Math.log(lower.fGHz));
    k = Math.exp(Math.log(lower.k) * (1 - t) + Math.log(upper.k) * t);
    alpha = lower.alpha * (1 - t) + upper.alpha * t;
  }
  const gammaR = k * Math.pow(rainRateMmHr, alpha);
  const d0 = 35 * Math.exp(-0.015 * Math.min(rainRateMmHr, 100));
  return { gammaR, d0 };
}

function modelIdToInt(model: RFEnvironmentConfig['model']): number {
  switch (model) {
    case 'fspl':
      return 0;
    case 'hata-rural':
      return 1;
    case 'cost231-hata':
      return 2;
    case 'terrain-empirical':
      return 3;
  }
}

/**
 * Conservative Reference-Signal EIRP per resource element (dBm) for one sector, before the antenna pattern.
 * RSRP is measured per resource element, so channel power is divided across all subcarriers.
 * Subtracts tower.fadeMarginDb (shadow-fading + handset body/building planning margin) so predictions
 * reflect realistic reliable rural service rather than optimistic ideal-outdoor medians.
 * MIMO does not raise RSRP (it adds throughput, not coverage), so it is not included.
 */
export function referenceSignalEirpDbm(tower: ProposedTower, sectorGainDbi: number): number {
  const band = getBandPreset(tower.bandId);
  const isNr = tower.bandId.startsWith('nr-');
  const reOffset = calcRsrpPerReOffsetDb(band.typicalBandwidthMHz, isNr);
  const planningMarginDb = Math.max(0, tower.fadeMarginDb ?? 6);
  return tower.txPowerDbm - tower.feederLossDb + sectorGainDbi - reOffset - planningMarginDb;
}

function foliageToInt(foliage: RFEnvironmentConfig['foliagePreset']): number {
  switch (foliage) {
    case 'open-shore':
      return 0;
    case 'mixed-island':
      return 1;
    case 'dense-coconut':
      return 2;
  }
}

function flattenSectors(
  towers: ProposedTower[],
  dem: DemGrid,
  env: RFEnvironmentConfig
): FlattenedSector[] {
  const rainRate = getRainRateFromCondition(env.rainCondition, env.customRainRateMmHr);
  const out: FlattenedSector[] = [];

  for (const t of towers) {
    if (!t.enabled) continue;
    const groundM = sampleDemElevation(dem, t.lng, t.lat);
    const txAmslM = groundM + t.heightAglM;
    const { gammaR, d0 } = getRainGammaAndD0(t.frequencyMHz, rainRate);
    for (const s of t.sectors) {
      if (!s.enabled) continue;
      out.push({
        lng: t.lng,
        lat: t.lat,
        txAmslM,
        txAglM: t.heightAglM,
        freqMHz: t.frequencyMHz,
        eirpBaseDbm: referenceSignalEirpDbm(t, s.gainDbi),
        azimuthDeg: s.azimuthDeg,
        hpbwDeg: s.horizontalBeamwidthDeg,
        vpbwDeg: s.verticalBeamwidthDeg,
        totalTiltDeg: s.mechanicalTiltDeg + s.electricalTiltDeg,
        gammaR,
        rainD0: d0,
      });
    }
  }
  return out;
}

/**
 * Plain-language signal levels, shared by the map overlay, legend, labels and scorecard.
 * Muted "traffic light" palette so it reads instantly for non-technical viewers.
 */
export const SIGNAL_LEVEL_COLORS = {
  strong: [46, 196, 118], // emerald green - good for video calls
  usable: [236, 194, 58], // warm amber-yellow - calls, texts, browsing
  outdoor: [235, 122, 48], // signal orange - weak, works outdoors only
  dead: [198, 58, 66], // crimson red - no signal
} as const;

/** Overlay alpha per level (0-255). Land stays legible while letting high-res 3D relief shine through. */
const LAND_ALPHA = { strong: 158, usable: 165, outdoor: 160, dead: 112 } as const;
const SEA_ALPHA_SCALE = 0.14;

/**
 * Build a land/sea mask for a coverage grid (1 = land) by sampling the DEM.
 * Row 0 is the northern edge (maxLat), matching the RSRP raster layout.
 */
export function buildLandMask(
  dem: DemGrid,
  bounds: DemBounds,
  width: number,
  height: number
): Uint8Array {
  const mask = new Uint8Array(width * height);
  const { minLng, maxLng, minLat, maxLat } = bounds;
  for (let row = 0; row < height; row++) {
    const lat = maxLat - ((maxLat - minLat) * row) / Math.max(height - 1, 1);
    for (let col = 0; col < width; col++) {
      const lng = minLng + ((maxLng - minLng) * col) / Math.max(width - 1, 1);
      mask[row * width + col] = sampleDemElevation(dem, lng, lat) > 1 ? 1 : 0;
    }
  }
  return mask;
}

/**
 * Map RSRP (dBm) to flat traffic-light colors:
 *   > -82 dBm  : green  (Strong)
 *   -82..-100  : yellow (OK)
 *   -100..cut  : orange (Weak, outdoors only)
 *   < cutoff   : red on land (No signal), transparent at sea
 * When a land mask is given, sea pixels are faded so the island stays the focus.
 */
export function renderRsrpToDataUrl(
  rsrpGrid: Float32Array,
  width: number,
  height: number,
  outdoorCutoffDbm: number = RSRP_TIERS.outdoorMin,
  landMask?: Uint8Array
): string {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';

  const img = ctx.createImageData(width, height);
  const d = img.data;

  for (let i = 0; i < width * height; i++) {
    const rsrp = rsrpGrid[i];
    const p = i * 4;
    const isLand = landMask ? landMask[i] === 1 : true;

    let level: keyof typeof SIGNAL_LEVEL_COLORS;
    if (rsrp >= RSRP_TIERS.strongMin) level = 'strong';
    else if (rsrp >= RSRP_TIERS.usableMin) level = 'usable';
    else if (rsrp >= outdoorCutoffDbm) level = 'outdoor';
    else level = 'dead';

    // Only flag "no signal" on land; open sea with no signal is just left blank.
    if (level === 'dead' && (!isLand || !landMask)) {
      d[p + 3] = 0;
      continue;
    }

    const [r, g, b] = SIGNAL_LEVEL_COLORS[level];
    d[p] = r;
    d[p + 1] = g;
    d[p + 2] = b;
    d[p + 3] = Math.round(LAND_ALPHA[level] * (isLand ? 1 : SEA_ALPHA_SCALE));
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Isolated Offscreen GPU RF Propagation Engine
 * Automatically prefers WebGPU Compute Shader (WGSL), falls back cleanly to
 * WebGL2 Fragment Shader (GLSL ES 3.00), and finally CPU if no GPU is available.
 */
export class GpuRfSolver {
  private backend: SolverBackend | null = null;
  private landMaskCache = new Map<string, { dem: DemGrid; mask: Uint8Array }>();

  private getLandMask(dem: DemGrid, bounds: DemBounds, width: number, height: number): Uint8Array {
    const key = `${width}x${height}:${bounds.minLng},${bounds.minLat},${bounds.maxLng},${bounds.maxLat}`;
    const hit = this.landMaskCache.get(key);
    if (hit && hit.dem === dem) return hit.mask;
    const mask = buildLandMask(dem, bounds, width, height);
    this.landMaskCache.set(key, { dem, mask });
    return mask;
  }
  private initPromise: Promise<SolverBackend> | null = null;
  // WebGPU state
  private gpuDevice: GPUDevice | null = null;
  private gpuPipeline: GPUComputePipeline | null = null;
  private gpuDemBuffer: GPUBuffer | null = null;
  private gpuDemRef: DemGrid | null = null;
  private gpuUniformBuffer: GPUBuffer | null = null;
  private gpuSecBuffer: GPUBuffer | null = null;
  private gpuSecCapacity = 0;
  private gpuOutBuffer: GPUBuffer | null = null;
  private gpuReadbackBuffer: GPUBuffer | null = null;
  private gpuOutByteSize = 0;
  private gpuBindGroup: unknown = null;
  private gpuBindDemRef: GPUBuffer | null = null;
  private gpuBindSecRef: GPUBuffer | null = null;
  private gpuBindOutRef: GPUBuffer | null = null;
  private gpuUBufData = new ArrayBuffer(96);
  private gpuU32 = new Uint32Array(this.gpuUBufData);
  private gpuF32 = new Float32Array(this.gpuUBufData);
  private gpuSecData = new Float32Array(12);

  // WebGL2 fallback state
  private glCanvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private glProgram: WebGLProgram | null = null;
  private glDemTex: WebGLTexture | null = null;
  private glDemRef: DemGrid | null = null;
  private glLocs: Record<string, WebGLUniformLocation | null> | null = null;
  private glPixelsBuf: Uint8Array | null = null;
  private glArrA = new Float32Array(32 * 4);
  private glArrB = new Float32Array(32 * 4);
  private glArrC = new Float32Array(32 * 4);

  private gentle = false;

  /**
   * On modest devices use the WebGL2 path, which works in short slices, instead of handing the whole
   * job to the graphics chip at once. Both paths follow the same formulas on the same grid.
   */
  setGentle(gentle: boolean): void {
    if (gentle === this.gentle) return;
    this.gentle = gentle;
    if (gentle && this.backend === 'webgpu') {
      this.queue = this.queue.then(() => {
        this.backend = null;
        this.initPromise = null;
      });
    }
  }

  /** The graphics chip was reset: everything stored on it is gone. */
  private dropWebGl2(): void {
    this.gl = null;
    this.glCanvas = null;
    this.glProgram = null;
    this.glLocs = null;
    this.glDemTex = null;
    this.glDemRef = null;
  }

  private initWebGl2(): boolean {
    if (this.gl?.isContextLost()) this.dropWebGl2();
    if (this.gl && this.glProgram) return true;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = 256;
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        preserveDrawingBuffer: true,
      });
      if (gl) {
        const prog = this.compileGlProgram(gl, RF_FALLBACK_VERT_GLSL, RF_FALLBACK_FRAG_GLSL);
        if (prog) {
          this.glCanvas = canvas;
          this.gl = gl;
          this.glProgram = prog;
          this.glLocs = {
            uDemTex: gl.getUniformLocation(prog, 'uDemTex'),
            uOutBounds: gl.getUniformLocation(prog, 'uOutBounds'),
            uDemBounds: gl.getUniformLocation(prog, 'uDemBounds'),
            uModelId: gl.getUniformLocation(prog, 'uModelId'),
            uDiffEnabled: gl.getUniformLocation(prog, 'uDiffEnabled'),
            uCombineMode: gl.getUniformLocation(prog, 'uCombineMode'),
            uOverWaterBonus: gl.getUniformLocation(prog, 'uOverWaterBonus'),
            uFoliageLevel: gl.getUniformLocation(prog, 'uFoliageLevel'),
            uSectorCount: gl.getUniformLocation(prog, 'uSectorCount'),
            uRxHeightAglM: gl.getUniformLocation(prog, 'uRxHeightAglM'),
            uKFactor: gl.getUniformLocation(prog, 'uKFactor'),
            uMaxRadiusM: gl.getUniformLocation(prog, 'uMaxRadiusM'),
            uDiffStepM: gl.getUniformLocation(prog, 'uDiffStepM'),
            uDiffMaxSteps: gl.getUniformLocation(prog, 'uDiffMaxSteps'),
            uOutSize: gl.getUniformLocation(prog, 'uOutSize'),
            uSecA: gl.getUniformLocation(prog, 'uSecA'),
            uSecB: gl.getUniformLocation(prog, 'uSecB'),
            uSecC: gl.getUniformLocation(prog, 'uSecC'),
          };
          return true;
        }
      }
    } catch {
      // Ignore WebGL2 init error
    }
    return false;
  }

  async init(): Promise<SolverBackend> {
    if (this.backend) return this.backend;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async (): Promise<SolverBackend> => {
      // 1. Try isolated WebGPU Compute Shader first
      if (!this.gentle && typeof navigator !== 'undefined' && 'gpu' in navigator && navigator.gpu) {
        try {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            const device = await adapter.requestDevice();
            const shaderModule = device.createShaderModule({ code: rfComputeWgsl });
            // The async form reports a program that did not build. The plain one stays silent and every
            // result then comes back as zero, which the map would show as perfect signal everywhere.
            const pipeline = await device.createComputePipelineAsync({
              layout: 'auto',
              compute: { module: shaderModule, entryPoint: 'main' },
            });
            this.gpuDevice = device;
            this.gpuPipeline = pipeline;
            this.backend = 'webgpu';
            return 'webgpu';
          }
        } catch {
          // Fall through cleanly to WebGL2
        }
      }

      // 2. Automatic WebGL2 Fragment Shader fallback
      if (this.initWebGl2()) {
        this.backend = 'webgl2';
        return 'webgl2';
      }

      this.backend = 'cpu';
      return 'cpu';
    })();

    return this.initPromise;
  }

  private compileGlProgram(
    gl: WebGL2RenderingContext,
    vertSrc: string,
    fragSrc: string
  ): WebGLProgram | null {
    const compile = (type: number, src: string) => {
      const s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.warn('RF WebGL2 shader compile error:', gl.getShaderInfoLog(s));
        gl.deleteShader(s);
        return null;
      }
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, vertSrc);
    const fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    if (!vs || !fs) return null;
    const prog = gl.createProgram();
    if (!prog) return null;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.warn('RF WebGL2 link error:', gl.getProgramInfoLog(prog));
      gl.deleteProgram(prog);
      return null;
    }
    return prog;
  }

  private ensureWebGpuDem(dem: DemGrid): GPUBuffer {
    if (this.gpuDemBuffer && this.gpuDemRef === dem) {
      return this.gpuDemBuffer;
    }
    this.gpuDemBuffer?.destroy();
    const device = this.gpuDevice!;
    const buf = device.createBuffer({
      size: dem.elevations.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, dem.elevations.buffer, dem.elevations.byteOffset, dem.elevations.byteLength);
    this.gpuDemBuffer = buf;
    this.gpuDemRef = dem;
    return buf;
  }

  private ensureWebGlDem(dem: DemGrid): WebGLTexture {
    const gl = this.gl!;
    if (this.glDemTex && this.glDemRef === dem) {
      return this.glDemTex;
    }
    if (this.glDemTex) gl.deleteTexture(this.glDemTex);

    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // Many phones cannot smooth 32-bit textures. 16-bit ones always can, and still hold these heights
    // to within 0.25 m on the highest ridge and far better near the sea.
    const internalFormat = gl.getExtension('OES_texture_float_linear') ? gl.R32F : gl.R16F;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, dem.width, dem.height, 0, gl.RED, gl.FLOAT, dem.elevations);

    this.glDemTex = tex;
    this.glDemRef = dem;
    return tex;
  }

  private queue: Promise<unknown> = Promise.resolve();
  private towerCache = new Map<string, CoverageResult>();
  private towerCacheDem: DemGrid | null = null;

  /** Solves run one at a time: they share the same GPU buffers. */
  solve(params: SolveParams): Promise<CoverageResult> {
    const run = this.queue.then(() => this.solveNow(params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private towerCacheKey(
    tower: ProposedTower,
    shared: string
  ): string {
    return (
      shared +
      JSON.stringify([
        tower.lng,
        tower.lat,
        tower.heightAglM,
        tower.bandId,
        tower.frequencyMHz,
        tower.txPowerDbm,
        tower.feederLossDb,
        tower.fadeMarginDb,
        tower.sectors,
      ])
    );
  }

  private sharedCachePrefix(
    env: RFEnvironmentConfig,
    bounds: DemBounds,
    resolution: number,
    diffStepM: number,
    diffMaxSteps: number
  ): string {
    const {
      heatmapOpacity: _o,
      terrainExaggeration: _t,
      showContours: _c,
      showRoads: _rd,
      showBarangayBoundaries: _bb,
      dramaticRelief: _r,
      ...rf
    } = env;
    return JSON.stringify([rf, bounds, resolution, diffStepM, diffMaxSteps]);
  }

  /**
   * Pre-seed the per-tower cache from a pre-baked `.brf` initial RF pack so boot renders
   * instantaneously AND the very first tower edit/drag only solves the 1 modified tower.
   */
  seedTowerCache(params: {
    dem: DemGrid;
    env: RFEnvironmentConfig;
    bounds: DemBounds;
    resolution: number;
    diffStepM: number;
    diffMaxSteps: number;
    entries: Array<{ tower: ProposedTower; coverage: CoverageResult }>;
  }): void {
    if (this.towerCacheDem !== params.dem) {
      this.towerCache.clear();
      this.towerCacheDem = params.dem;
    }
    const shared = this.sharedCachePrefix(
      params.env,
      params.bounds,
      params.resolution,
      params.diffStepM,
      params.diffMaxSteps
    );
    for (const { tower, coverage } of params.entries) {
      this.towerCache.set(this.towerCacheKey(tower, shared), coverage);
    }
  }

  /**
   * The signal of each enabled tower on its own, in order. Towers that have not changed since the
   * last call are reused, so moving one tower solves only that one.
   */
  async solveEach(params: SolveParams): Promise<{ tower: ProposedTower; coverage: CoverageResult }[]> {
    if (this.towerCacheDem !== params.dem) {
      this.towerCache.clear();
      this.towerCacheDem = params.dem;
    }
    const resProf = getSignalResolutionProfile(params.env.signalResolution);
    const diffStepM = params.diffStepM ?? resProf.diffStepM;
    const diffMaxSteps = params.diffMaxSteps ?? resProf.diffMaxSteps;
    const shared = this.sharedCachePrefix(
      params.env,
      params.bounds,
      params.resolution,
      diffStepM,
      diffMaxSteps
    );
    const out: { tower: ProposedTower; coverage: CoverageResult }[] = [];
    for (const tower of params.towers) {
      if (!tower.enabled) continue;
      const key = this.towerCacheKey(tower, shared);
      let coverage = this.towerCache.get(key);
      if (!coverage) coverage = await this.solve({ ...params, towers: [tower], skipDataUrl: true });
      // Re-inserting keeps the most recently used entries at the end
      this.towerCache.delete(key);
      this.towerCache.set(key, coverage);
      out.push({ tower, coverage });
    }
    const keep = Math.max(24, params.towers.length * 2);
    for (const key of this.towerCache.keys()) {
      if (this.towerCache.size <= keep) break;
      this.towerCache.delete(key);
    }
    return out;
  }

  private async solveNow(params: SolveParams): Promise<CoverageResult> {
    const t0 = performance.now();
    const backend = await this.init();
    const { towers, dem, env, bounds, resolution, skipDataUrl = false } = params;
    const resProf = getSignalResolutionProfile(env.signalResolution);
    const diffStepM = params.diffStepM ?? resProf.diffStepM;
    const diffMaxSteps = params.diffMaxSteps ?? resProf.diffMaxSteps;
    const sectors = flattenSectors(towers, dem, env);
    const width = resolution;
    const height = resolution;
    const landMask = skipDataUrl ? new Uint8Array(0) : this.getLandMask(dem, bounds, width, height);

    if (sectors.length === 0) {
      const empty = new Float32Array(width * height).fill(-160);
      return {
        backend,
        width,
        height,
        bounds,
        rsrpGrid: empty,
        imageDataUrl: skipDataUrl ? '' : renderRsrpToDataUrl(empty, width, height, RSRP_TIERS.outdoorMin, landMask),
        computeMs: performance.now() - t0,
        sectorCount: 0,
        landMask,
      };
    }

    let rsrpGrid: Float32Array | null = null;
    let activeBackend = backend;
    const isCancelled = params.isCancelled ?? (() => false);
    if (isCancelled()) throw new SolveCancelledError();

    if (backend === 'webgpu' && this.gpuDevice && this.gpuPipeline) {
      try {
        rsrpGrid = await this.runWebGpu(sectors, dem, env, bounds, width, height, diffStepM, diffMaxSteps);
      } catch {
        activeBackend = 'webgl2';
      }
    }
    if (!rsrpGrid && activeBackend !== 'cpu') {
      activeBackend = 'webgl2';
      // Second try: after a graphics reset a fresh surface usually works again
      for (let attempt = 0; attempt < 2 && !rsrpGrid; attempt++) {
        if (!this.initWebGl2()) break;
        rsrpGrid = await this.runWebGl2(
          sectors,
          dem,
          env,
          bounds,
          width,
          height,
          diffStepM,
          diffMaxSteps,
          isCancelled
        );
      }
    }
    if (!rsrpGrid) {
      activeBackend = 'cpu';
      rsrpGrid = await this.runCpu(towers, dem, env, bounds, width, height, diffStepM, diffMaxSteps, isCancelled);
    }
    if (activeBackend === 'cpu' && backend !== 'cpu') {
      // The graphics chip let us down this time; look for it again on the next solve
      this.backend = null;
      this.initPromise = null;
    } else {
      this.backend = activeBackend;
    }

    // Respect tower RX sensitivity threshold (clamped to reasonable visualization range)
    const activeEnabled = towers.filter((t) => t.enabled);
    const cutoffDbm =
      activeEnabled.length > 0
        ? Math.min(...activeEnabled.map((t) => t.rxSensitivityDbm))
        : RSRP_TIERS.outdoorMin;

    const imageDataUrl = skipDataUrl
      ? ''
      : renderRsrpToDataUrl(rsrpGrid, width, height, cutoffDbm, landMask);
    return {
      backend: activeBackend,
      width,
      height,
      bounds,
      rsrpGrid,
      imageDataUrl,
      computeMs: performance.now() - t0,
      sectorCount: sectors.length,
      landMask,
    };
  }

  private async runWebGpu(
    sectors: FlattenedSector[],
    dem: DemGrid,
    env: RFEnvironmentConfig,
    bounds: DemBounds,
    width: number,
    height: number,
    diffStepM: number,
    diffMaxSteps: number
  ): Promise<Float32Array> {
    const device = this.gpuDevice!;
    const demBuf = this.ensureWebGpuDem(dem);

    // Pack GridParams uniform buffer (24 * 4 = 96 bytes) using reusable typed views
    const u32 = this.gpuU32;
    const f32 = this.gpuF32;
    u32[0] = width;
    u32[1] = height;
    u32[2] = dem.width;
    u32[3] = dem.height;
    f32[4] = bounds.minLng;
    f32[5] = bounds.maxLng;
    f32[6] = bounds.minLat;
    f32[7] = bounds.maxLat;
    f32[8] = dem.bounds.minLng;
    f32[9] = dem.bounds.maxLng;
    f32[10] = dem.bounds.minLat;
    f32[11] = dem.bounds.maxLat;
    u32[12] = modelIdToInt(env.model);
    u32[13] = env.diffractionEnabled ? 1 : 0;
    u32[14] = env.combineMode === 'sum-mw' ? 1 : 0;
    u32[15] = env.overWaterBonus ? 1 : 0;
    u32[16] = foliageToInt(env.foliagePreset);
    u32[17] = sectors.length;
    f32[18] = env.rxHeightAglM;
    f32[19] = env.earthKFactor;
    f32[20] = env.coverageRadiusKm * 1000;
    f32[21] = diffStepM;
    u32[22] = Math.max(16, Math.min(384, Math.round(diffMaxSteps)));

    if (!this.gpuUniformBuffer) {
      this.gpuUniformBuffer = device.createBuffer({
        size: 96,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    device.queue.writeBuffer(this.gpuUniformBuffer, 0, this.gpuUBufData);

    // Pack SectorGpu storage buffer (12 floats = 48 bytes per sector), reusing persistent GPU buffer
    const neededSectors = Math.max(sectors.length, 1);
    if (this.gpuSecData.length < neededSectors * 12) {
      this.gpuSecData = new Float32Array(neededSectors * 12);
    }
    const secData = this.gpuSecData;
    for (let i = 0; i < sectors.length; i++) {
      const s = sectors[i];
      const o = i * 12;
      secData[o] = s.lng;
      secData[o + 1] = s.lat;
      secData[o + 2] = s.txAmslM;
      secData[o + 3] = s.txAglM;
      secData[o + 4] = s.freqMHz;
      secData[o + 5] = s.eirpBaseDbm;
      secData[o + 6] = s.azimuthDeg;
      secData[o + 7] = s.hpbwDeg;
      secData[o + 8] = s.vpbwDeg;
      secData[o + 9] = s.totalTiltDeg;
      secData[o + 10] = s.gammaR;
      secData[o + 11] = s.rainD0;
    }

    if (!this.gpuSecBuffer || this.gpuSecCapacity < neededSectors) {
      this.gpuSecBuffer?.destroy();
      this.gpuSecCapacity = Math.max(neededSectors, 16);
      this.gpuSecBuffer = device.createBuffer({
        size: this.gpuSecCapacity * 12 * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
    }
    device.queue.writeBuffer(this.gpuSecBuffer, 0, secData.buffer, secData.byteOffset, neededSectors * 12 * 4);

    const outByteSize = width * height * 4;
    if (!this.gpuOutBuffer || !this.gpuReadbackBuffer || this.gpuOutByteSize !== outByteSize) {
      this.gpuOutBuffer?.destroy();
      this.gpuReadbackBuffer?.destroy();
      this.gpuOutBuffer = device.createBuffer({
        size: outByteSize,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
      });
      this.gpuReadbackBuffer = device.createBuffer({
        size: outByteSize,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
      });
      this.gpuOutByteSize = outByteSize;
    }

    if (
      !this.gpuBindGroup ||
      this.gpuBindDemRef !== demBuf ||
      this.gpuBindSecRef !== this.gpuSecBuffer ||
      this.gpuBindOutRef !== this.gpuOutBuffer
    ) {
      this.gpuBindGroup = device.createBindGroup({
        layout: this.gpuPipeline!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: this.gpuUniformBuffer } },
          { binding: 1, resource: { buffer: demBuf } },
          { binding: 2, resource: { buffer: this.gpuSecBuffer } },
          { binding: 3, resource: { buffer: this.gpuOutBuffer } },
        ],
      });
      this.gpuBindDemRef = demBuf;
      this.gpuBindSecRef = this.gpuSecBuffer;
      this.gpuBindOutRef = this.gpuOutBuffer;
    }

    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(this.gpuPipeline!);
    pass.setBindGroup(0, this.gpuBindGroup);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8), 1);
    pass.end();
    encoder.copyBufferToBuffer(this.gpuOutBuffer, 0, this.gpuReadbackBuffer, 0, outByteSize);
    device.queue.submit([encoder.finish()]);

    await this.gpuReadbackBuffer.mapAsync(GPUMapMode.READ);
    const result = new Float32Array(this.gpuReadbackBuffer.getMappedRange().slice(0));
    this.gpuReadbackBuffer.unmap();

    return result;
  }

  /** Resolves to null when the graphics chip was reset on the way. */
  private async runWebGl2(
    sectors: FlattenedSector[],
    dem: DemGrid,
    env: RFEnvironmentConfig,
    bounds: DemBounds,
    width: number,
    height: number,
    diffStepM: number,
    diffMaxSteps: number,
    isCancelled: () => boolean
  ): Promise<Float32Array | null> {
    const gl = this.gl!;
    const canvas = this.glCanvas!;
    const prog = this.glProgram!;
    const loc = this.glLocs!;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    const demTex = this.ensureWebGlDem(dem);
    gl.viewport(0, 0, width, height);
    gl.useProgram(prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, demTex);
    gl.uniform1i(loc.uDemTex, 0);
    gl.uniform4f(loc.uOutBounds, bounds.minLng, bounds.maxLng, bounds.minLat, bounds.maxLat);
    gl.uniform4f(
      loc.uDemBounds,
      dem.bounds.minLng,
      dem.bounds.maxLng,
      dem.bounds.minLat,
      dem.bounds.maxLat
    );
    gl.uniform1i(loc.uModelId, modelIdToInt(env.model));
    gl.uniform1i(loc.uDiffEnabled, env.diffractionEnabled ? 1 : 0);
    gl.uniform1i(loc.uCombineMode, env.combineMode === 'sum-mw' ? 1 : 0);
    gl.uniform1i(loc.uOverWaterBonus, env.overWaterBonus ? 1 : 0);
    gl.uniform1i(loc.uFoliageLevel, foliageToInt(env.foliagePreset));
    const count = Math.min(sectors.length, 32);
    gl.uniform1i(loc.uSectorCount, count);
    gl.uniform1f(loc.uRxHeightAglM, env.rxHeightAglM);
    gl.uniform1f(loc.uKFactor, env.earthKFactor);
    gl.uniform1f(loc.uMaxRadiusM, env.coverageRadiusKm * 1000);
    gl.uniform1f(loc.uDiffStepM, diffStepM);
    gl.uniform1i(loc.uDiffMaxSteps, Math.max(16, Math.min(384, Math.round(diffMaxSteps))));
    gl.uniform2f(loc.uOutSize, width, height);

    const arrA = this.glArrA;
    const arrB = this.glArrB;
    const arrC = this.glArrC;
    for (let i = 0; i < count; i++) {
      const s = sectors[i];
      const o = i * 4;
      arrA[o] = s.lng;
      arrA[o + 1] = s.lat;
      arrA[o + 2] = s.txAmslM;
      arrA[o + 3] = s.txAglM;

      arrB[o] = s.freqMHz;
      arrB[o + 1] = s.eirpBaseDbm;
      arrB[o + 2] = s.azimuthDeg;
      arrB[o + 3] = s.hpbwDeg;

      arrC[o] = s.vpbwDeg;
      arrC[o + 1] = s.totalTiltDeg;
      arrC[o + 2] = s.gammaR;
      arrC[o + 3] = s.rainD0;
    }

    gl.uniform4fv(loc.uSecA, arrA);
    gl.uniform4fv(loc.uSecB, arrB);
    gl.uniform4fv(loc.uSecC, arrC);

    const byteLen = width * height * 4;
    if (!this.glPixelsBuf || this.glPixelsBuf.length !== byteLen) {
      this.glPixelsBuf = new Uint8Array(byteLen);
    }
    const pixels = this.glPixelsBuf;

    // Work through the map in horizontal slices, sized by how long the last one took. One draw for
    // everything can run for seconds on an old laptop: the page freezes, and Windows may decide the
    // graphics chip has crashed and reset it, which takes the 3D map down with it.
    gl.enable(gl.SCISSOR_TEST);
    try {
      let rows = Math.min(FIRST_SLICE_ROWS, height);
      for (let y = 0; y < height; ) {
        const h = Math.min(rows, height - y);
        const t0 = performance.now();
        gl.scissor(0, y, width, h);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        const done = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        do {
          await nextTask();
          if (gl.isContextLost()) return null;
        } while (done && gl.clientWaitSync(done, 0, 0) === gl.TIMEOUT_EXPIRED);
        if (done) gl.deleteSync(done);
        if (isCancelled()) throw new SolveCancelledError();
        gl.readPixels(0, y, width, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels, y * width * 4);
        const factor = SLICE_TARGET_MS / Math.max(performance.now() - t0, 1);
        rows = Math.max(8, Math.round(h * Math.min(4, Math.max(0.25, factor))));
        y += h;
      }
    } finally {
      gl.disable(gl.SCISSOR_TEST);
    }
    if (gl.isContextLost()) return null;

    // Flip vertically so row 0 = maxLat (north), matching WebGPU and Canvas2D top-down orientation
    const rsrpGrid = new Float32Array(width * height);
    const scale = 130 / 65535;
    for (let y = 0; y < height; y++) {
      const srcRowOff = (height - 1 - y) * width * 4;
      const dstRowOff = y * width;
      for (let x = 0; x < width; x++) {
        const p = srcRowOff + x * 4;
        rsrpGrid[dstRowOff + x] = (pixels[p] * 256 + pixels[p + 1]) * scale - 160;
      }
    }
    return rsrpGrid;
  }

  private async runCpu(
    towers: ProposedTower[],
    dem: DemGrid,
    env: RFEnvironmentConfig,
    bounds: DemBounds,
    width: number,
    height: number,
    diffStepM: number,
    diffMaxSteps: number,
    isCancelled: () => boolean
  ): Promise<Float32Array> {
    const rsrpGrid = new Float32Array(width * height).fill(-160);
    const rainRate = getRainRateFromCondition(env.rainCondition, env.customRainRateMmHr);
    const maxRadiusM = env.coverageRadiusKm * 1000;
    const isSumMw = env.combineMode === 'sum-mw';

    const minClutter = env.overWaterBonus ? -1.5 : 0;

    // Hoist per-tower ground elevations and active sectors outside the pixel loop
    const preTowers = towers
      .filter((t) => t.enabled)
      .map((t) => {
        const txGround = sampleDemElevation(dem, t.lng, t.lat);
        const txAmsl = txGround + t.heightAglM;
        const activeSectors = t.sectors.filter((s) => s.enabled);
        return {
          tower: t,
          txGround,
          txAmsl,
          activeSectors,
          maxGainDbi: activeSectors.reduce((m, s) => Math.max(m, s.gainDbi), -100),
        };
      })
      .filter((pt) => pt.activeSectors.length > 0);

    const profBuf: number[] = [];
    const latSpan = bounds.maxLat - bounds.minLat;
    const lngSpan = bounds.maxLng - bounds.minLng;
    const invH = 1 / Math.max(height - 1, 1);
    const invW = 1 / Math.max(width - 1, 1);

    let sliceStart = performance.now();
    for (let row = 0; row < height; row++) {
      if (performance.now() - sliceStart > SLICE_TARGET_MS) {
        await nextTask();
        if (isCancelled()) throw new SolveCancelledError();
        sliceStart = performance.now();
      }
      const lat = bounds.maxLat - row * invH * latSpan;
      const rowOff = row * width;
      for (let col = 0; col < width; col++) {
        const lng = bounds.minLng + col * invW * lngSpan;
        const rxGround = sampleDemElevation(dem, lng, lat);
        const rxAmsl = rxGround + env.rxHeightAglM;
        const isWater = rxGround <= 0.6;
        let bestRsrp = -160;
        let sumMw = 0;

        for (let ti = 0; ti < preTowers.length; ti++) {
          const pt = preTowers[ti];
          const t = pt.tower;
          const distM = Math.max(haversineDistanceM(t.lng, t.lat, lng, lat), 25);
          if (distM > maxRadiusM) continue;
          const baseLoss = calcModelBaseLossDb(
            env.model,
            distM,
            t.frequencyMHz,
            t.heightAglM,
            env.rxHeightAglM,
            pt.txAmsl - rxGround,
            isWater
          );
          const rainLoss = calcRainFadeDb(distM / 1000, t.frequencyMHz, rainRate);

          // Exact upper-bound early-out before diffraction raymarch (diffLoss >= 0, clutter >= minClutter)
          const towerBestUpper = referenceSignalEirpDbm(t, pt.maxGainDbi) - (baseLoss + rainLoss + minClutter);
          if (!isSumMw && towerBestUpper <= bestRsrp) continue;
          if (isSumMw && towerBestUpper <= -155) continue;

          let diffLoss = 0;
          let waterFrac = isWater ? 1 : 0;
          let arrAngleRad = Math.atan(Math.max(0, (pt.txAmsl - rxAmsl) / distM));

          if (env.diffractionEnabled && distM > 120) {
            const steps = diffractionSampleCount(distM, diffStepM, diffMaxSteps);
            profBuf.length = steps + 1;
            const dLng = lng - t.lng;
            const dLat = lat - t.lat;
            profBuf[0] = pt.txGround;
            profBuf[steps] = rxGround;
            for (let k = 1; k < steps; k++) {
              const f = k / steps;
              profBuf[k] = sampleDemElevation(dem, t.lng + dLng * f, t.lat + dLat * f);
            }
            const diff = calcTerrainDiffractionDb(
              profBuf,
              pt.txAmsl,
              rxAmsl,
              distM,
              t.frequencyMHz,
              env.earthKFactor
            );
            diffLoss = diff.lossDb;
            waterFrac = diff.waterFraction;
            arrAngleRad = diff.arrivalAngleRad;
          }

          const clutter = calcSlantCanopyClutterDb(
            env.foliagePreset,
            t.frequencyMHz,
            env.rxHeightAglM,
            isWater,
            waterFrac,
            env.overWaterBonus,
            arrAngleRad
          );
          const totalLoss = baseLoss + rainLoss + clutter + diffLoss;
          const bearing = initialBearingDeg(t.lng, t.lat, lng, lat);
          const depression = (Math.atan2(pt.txAmsl - rxAmsl, distM) * 180) / Math.PI;

          for (let si = 0; si < pt.activeSectors.length; si++) {
            const sec = pt.activeSectors[si];
            const gain = calcSectorAntennaGainDb(sec, bearing, depression);
            const rsrp = referenceSignalEirpDbm(t, gain) - totalLoss;
            if (rsrp > bestRsrp) bestRsrp = rsrp;
            if (isSumMw && rsrp > -155) {
              sumMw += Math.pow(10, rsrp * 0.1);
            }
          }
        }
        rsrpGrid[rowOff + col] = isSumMw ? (sumMw > 0 ? 10 * Math.log10(sumMw) : -160) : bestRsrp;
      }
    }
    return rsrpGrid;
  }
}

/**
 * Single-allocation combination of N CoverageResults at matching dimensions.
 * Replaces N-1 intermediate Float32Array allocations from pairwise reduce().
 */
export function combineCoverageList(
  list: CoverageResult[],
  combineMode: RFEnvironmentConfig['combineMode'],
  skipDataUrl = true
): CoverageResult {
  if (list.length === 1) return list[0];
  const t0 = performance.now();
  const last = list[list.length - 1];
  const len = list[0].rsrpGrid.length;
  const out = new Float32Array(len);
  const grids = list.map((c) => c.rsrpGrid);
  const n = grids.length;

  if (combineMode === 'sum-mw') {
    for (let i = 0; i < len; i++) {
      let sum = 0;
      for (let g = 0; g < n; g++) {
        const v = grids[g][i];
        if (v > -155) sum += Math.pow(10, v * 0.1);
      }
      out[i] = sum > 0 ? 10 * Math.log10(sum) : -160;
    }
  } else {
    out.set(grids[0]);
    for (let g = 1; g < n; g++) {
      const src = grids[g];
      for (let i = 0; i < len; i++) {
        if (src[i] > out[i]) out[i] = src[i];
      }
    }
  }

  let totalSectors = 0;
  for (let g = 0; g < n; g++) totalSectors += list[g].sectorCount;

  return {
    backend: last.backend,
    width: last.width,
    height: last.height,
    bounds: last.bounds,
    rsrpGrid: out,
    imageDataUrl: skipDataUrl ? '' : renderRsrpToDataUrl(out, last.width, last.height, RSRP_TIERS.outdoorMin, last.landMask),
    computeMs: last.computeMs + (performance.now() - t0),
    sectorCount: totalSectors,
    landMask: last.landMask,
  };
}

/**
 * Exact combination of two CoverageResults (e.g. cached existing-baseline + proposed-only)
 * at matching dimensions. Eliminates redundant re-solving of static baseline towers on edits/drags.
 */
export function combineCoverageResults(
  base: CoverageResult,
  added: CoverageResult,
  combineMode: RFEnvironmentConfig['combineMode'],
  skipDataUrl = true
): CoverageResult {
  return combineCoverageList([base, added], combineMode, skipDataUrl);
}

export const sharedGpuSolver = new GpuRfSolver();

/** Sample RSRP (dBm) at an exact geographic coordinate from the latest GPU coverage result */
export function sampleCoverageRsrp(
  cov: CoverageResult | null,
  lng: number,
  lat: number
): number {
  if (!cov) return -160;
  const { minLng, maxLng, minLat, maxLat } = cov.bounds;
  const u = (lng - minLng) / (maxLng - minLng);
  const v = (maxLat - lat) / (maxLat - minLat);
  if (u < 0 || u > 1 || v < 0 || v > 1) return -160;
  const col = Math.min(cov.width - 1, Math.max(0, Math.round(u * (cov.width - 1))));
  const row = Math.min(cov.height - 1, Math.max(0, Math.round(v * (cov.height - 1))));
  return cov.rsrpGrid[row * cov.width + col];
}

/** Bilinearly interpolated RSRP (dBm) for smooth sub-cell cursor inspection */
export function sampleCoverageRsrpSmooth(
  cov: CoverageResult | null,
  lng: number,
  lat: number
): number {
  if (!cov) return -160;
  const { minLng, maxLng, minLat, maxLat } = cov.bounds;
  const u = (lng - minLng) / (maxLng - minLng);
  const v = (maxLat - lat) / (maxLat - minLat);
  if (u < 0 || u > 1 || v < 0 || v > 1) return -160;
  const fx = u * (cov.width - 1);
  const fy = v * (cov.height - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(cov.width - 1, x0 + 1);
  const y1 = Math.min(cov.height - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const g = cov.rsrpGrid;
  const w = cov.width;
  const top = g[y0 * w + x0] * (1 - tx) + g[y0 * w + x1] * tx;
  const bot = g[y1 * w + x0] * (1 - tx) + g[y1 * w + x1] * tx;
  return top * (1 - ty) + bot * ty;
}
