/**
 * Decides how much drawing work this device can handle, so the same map runs on a gaming PC,
 * an eight-year-old office laptop and a phone.
 *
 * Only the picture changes between levels. The signal numbers never do: every device works them
 * out on the same elevation data and the same grid.
 */

/** From weakest to strongest. `floor` is for computers that draw 3D without a graphics chip. */
export const QUALITY_TIERS = ['floor', 'low', 'medium', 'high'] as const;
export type QualityTier = (typeof QUALITY_TIERS)[number];

/** What the viewer picked in Map settings. */
export type QualityChoice = 'auto' | 'smooth' | 'sharp';

export interface DeviceInfo {
  /** Name of the graphics chip as the browser reports it, or '' when it hides it. */
  renderer: string;
  /** Logical processor count, or null when unknown. */
  cores: number | null;
  /** Approximate memory in GB (browsers cap this at 8), or null when unknown. */
  memoryGb: number | null;
  mobile: boolean;
}

export interface QualityProfile {
  tier: QualityTier;
  /** 4x edge smoothing. Fixed when the map is created. */
  antialias: boolean;
  /** Canvas pixels per CSS pixel are capped by both of these. */
  maxPixelRatio: number;
  maxCanvasPixels: number;
  /** Squares per side in each 3D ground tile. */
  terrainMeshSize: number;
  /** Size of the picture painted on each ground tile: 2 = 1024 px, 1 = 512 px. */
  terrainTextureScale: number;
  /** Repaints per second while nobody touches the map (moving water, pulses). 0 = stay still. */
  idleFps: number;
  /** Wave sizes layered on the sea. */
  oceanOctaves: number;
  /** The ground picture is drawn from the elevation data at 1/n of its size per side. */
  groundDivisor: 1 | 2;
  /** Mainland hill shading behind the island. */
  hillshade: boolean;
  /** Shortest gap between two passes that hide overlapping place names. */
  declutterMs: number;
  /** Raindrops in the heaviest weather, and how often the rain is redrawn. It has its own light canvas. */
  rainDrops: number;
  rainFps: number;
  /** Clouds in bad weather: with small detail, without it, or not at all. */
  clouds: 'fine' | 'plain' | 'none';
}

const PROFILES: Record<QualityTier, QualityProfile> = {
  high: {
    tier: 'high',
    antialias: true,
    maxPixelRatio: 2,
    maxCanvasPixels: 6_000_000,
    terrainMeshSize: 128,
    terrainTextureScale: 2,
    idleFps: 40,
    oceanOctaves: 3,
    groundDivisor: 1,
    hillshade: true,
    declutterMs: 0,
    rainDrops: 1500,
    rainFps: 60,
    clouds: 'fine',
  },
  medium: {
    tier: 'medium',
    antialias: true,
    maxPixelRatio: 1.75,
    maxCanvasPixels: 2_400_000,
    terrainMeshSize: 64,
    terrainTextureScale: 2,
    idleFps: 20,
    oceanOctaves: 3,
    groundDivisor: 2,
    hillshade: true,
    declutterMs: 60,
    rainDrops: 900,
    rainFps: 40,
    clouds: 'fine',
  },
  low: {
    tier: 'low',
    antialias: false,
    maxPixelRatio: 1.5,
    maxCanvasPixels: 1_300_000,
    terrainMeshSize: 64,
    terrainTextureScale: 1,
    idleFps: 0,
    oceanOctaves: 2,
    groundDivisor: 2,
    hillshade: true,
    declutterMs: 120,
    rainDrops: 480,
    rainFps: 30,
    clouds: 'plain',
  },
  floor: {
    tier: 'floor',
    antialias: false,
    maxPixelRatio: 1,
    maxCanvasPixels: 600_000,
    terrainMeshSize: 32,
    terrainTextureScale: 1,
    idleFps: 0,
    oceanOctaves: 2,
    groundDivisor: 2,
    hillshade: false,
    declutterMs: 200,
    rainDrops: 220,
    rainFps: 15,
    clouds: 'none',
  },
};

/** Dense screens hide jagged edges by themselves, so the costly smoothing is skipped there. */
export function profileFor(tier: QualityTier, devicePixelRatio = 1): QualityProfile {
  const base = PROFILES[tier];
  if (tier === 'medium' && devicePixelRatio >= 1.5) return { ...base, antialias: false };
  return base;
}

/** Canvas pixels per CSS pixel for a map of this size, never above what the screen can show. */
export function pixelRatioFor(
  profile: QualityProfile,
  devicePixelRatio: number,
  cssWidth: number,
  cssHeight: number
): number {
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const area = Math.max(1, cssWidth * cssHeight);
  const byArea = Math.sqrt(profile.maxCanvasPixels / area);
  const ratio = Math.min(dpr, profile.maxPixelRatio, byArea);
  return Math.round(Math.max(0.5, ratio) * 100) / 100;
}

function weaker(a: QualityTier, b: QualityTier): QualityTier {
  return QUALITY_TIERS.indexOf(a) <= QUALITY_TIERS.indexOf(b) ? a : b;
}

export function stepDownTier(tier: QualityTier): QualityTier {
  return QUALITY_TIERS[Math.max(0, QUALITY_TIERS.indexOf(tier) - 1)];
}

/** What the graphics chip can do, judged by its name alone. Null when the name says nothing. */
function tierFromRenderer(renderer: string, mobile: boolean): QualityTier | null {
  const r = renderer.toLowerCase();
  if (!r) return null;

  if (/swiftshader|llvmpipe|softpipe|basic render|software|\bwarp\b/.test(r)) return 'floor';

  if (/apple/.test(r) && !/intel|amd|radeon/.test(r)) return /apple m\d/.test(r) ? 'high' : 'medium';

  // Phone and tablet chips
  const adreno = /adreno[^\d]*(\d{3})/.exec(r);
  if (adreno) return Number(adreno[1]) >= 630 ? 'medium' : 'low';
  if (/adreno/.test(r)) return 'medium';
  if (/immortalis|xclipse/.test(r)) return 'medium';
  if (/mali/.test(r)) return /mali-g(7\d|[6-9]\d\d)/.test(r) ? 'medium' : 'low';
  if (/powervr|tegra|videocore|v3d|vivante/.test(r)) return 'low';

  if (/nvidia|geforce|quadro/.test(r)) {
    if (/rtx/.test(r)) return 'high';
    const gtx = /gtx\s*(\d{3,4})/.exec(r);
    if (gtx) return Number(gtx[1]) >= 950 ? 'high' : 'medium';
    if (/\bgt\s*\d{3}|\b(8|9)\d{2}m\b|\bgeforce \d{3}m?x?\b/.test(r)) return 'low';
    return 'medium';
  }

  if (/amd|radeon|\bati\b/.test(r)) {
    if (/vega|graphics/.test(r)) return /radeon(\(tm\))?\s*(r[2-7]|hd)\b/.test(r) ? 'low' : 'medium';
    if (/\brx\s*\d{3,4}|radeon pro/.test(r)) return 'high';
    if (/\br9\b/.test(r)) return 'medium';
    if (/\bhd\b|\br[2-7]\b/.test(r)) return 'low';
    return 'medium';
  }

  if (/intel/.test(r)) {
    if (/\barc\b/.test(r)) return /\b[ab]\d{3}/.test(r) ? 'high' : 'medium';
    if (/iris.*xe/.test(r)) return 'medium';
    if (/iris/.test(r)) return 'low';
    // UHD 6xx is the 2017-2020 laptop chip; UHD 7xx and the unnumbered ones are newer
    if (/uhd/.test(r)) return /uhd graphics\s*6\d{2}/.test(r) ? 'low' : 'medium';
    return 'low';
  }

  return mobile ? 'low' : null;
}

/** Best guess for a device nobody has measured yet. The frame governor corrects it if it is wrong. */
export function detectTier(info: DeviceInfo): QualityTier {
  let tier = tierFromRenderer(info.renderer, info.mobile) ?? (info.mobile ? 'low' : 'medium');
  if (info.mobile) tier = weaker(tier, 'medium');
  const cores = info.cores ?? 8;
  const memoryGb = info.memoryGb ?? 8;
  if (cores <= 2 || memoryGb <= 2) tier = weaker(tier, 'low');
  else if (cores <= 4 && memoryGb <= 4) tier = weaker(tier, 'medium');
  return tier;
}

/** The level actually used, from what was detected, what was learned and what the viewer asked for. */
export function resolveTier(
  choice: QualityChoice,
  detected: QualityTier,
  learned: QualityTier | null
): QualityTier {
  if (choice === 'sharp') return 'high';
  const auto = learned ? weaker(learned, detected) : detected;
  return choice === 'smooth' ? weaker(auto, 'low') : auto;
}

export interface GovernorOptions {
  /** Median gap between frames, in ms, above which the map counts as stuttering. */
  slowFrameMs?: number;
  /** Shortest stretch of movement that says anything about speed. */
  windowMs?: number;
  minFrames?: number;
  /** Quiet time after a change, while the map redraws itself at the new level. */
  cooldownMs?: number;
}

/**
 * Watches real frame times and calls `onSlow` when the map stutters. It never raises the level
 * again by itself: a picture that keeps switching back and forth is worse than a simple one.
 */
export class FrameGovernor {
  private readonly slowFrameMs: number;
  private readonly windowMs: number;
  private readonly minFrames: number;
  private readonly cooldownMs: number;
  private gaps: number[] = [];
  private total = 0;
  private last: number | null = null;
  private slowWindows = 0;
  private quietUntil = 0;

  constructor(
    private readonly onSlow: () => void,
    opts: GovernorOptions = {}
  ) {
    this.slowFrameMs = opts.slowFrameMs ?? 42;
    this.windowMs = opts.windowMs ?? 1200;
    this.minFrames = opts.minFrames ?? 6;
    this.cooldownMs = opts.cooldownMs ?? 2000;
  }

  /** Ignore everything up to this time (loading, or a change that was just made). */
  pauseUntil(timeMs: number): void {
    this.quietUntil = Math.max(this.quietUntil, timeMs);
    this.reset();
  }

  private reset(): void {
    this.gaps = [];
    this.total = 0;
    this.last = null;
  }

  /**
   * Call once per drawn frame.
   * @param expectedMs planned gap between frames: 0 while moving, 1000 / fps for the idle animation
   */
  frame(nowMs: number, active: boolean, expectedMs = 0): void {
    if (!active || nowMs < this.quietUntil) {
      this.reset();
      return;
    }
    const prev = this.last;
    this.last = nowMs;
    if (prev === null) return;
    const gap = nowMs - prev;
    // The tab was hidden, or the computer was busy with something else entirely
    if (gap <= 0 || gap > 1500) return;
    this.gaps.push(gap);
    this.total += gap;
    if (this.total < this.windowMs || this.gaps.length < this.minFrames) return;

    const sorted = [...this.gaps].sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const slow = median > Math.max(this.slowFrameMs, expectedMs * 1.9);
    this.gaps = [];
    this.total = 0;
    this.slowWindows = slow ? this.slowWindows + 1 : 0;
    // One bad stretch can be a hiccup, unless it is bad enough to be obvious
    if (this.slowWindows >= 2 || (slow && median > 120)) {
      this.slowWindows = 0;
      this.pauseUntil(nowMs + this.cooldownMs);
      this.onSlow();
    }
  }
}
