import type { RainConditionId } from '../../types/rf';

/**
 * What each weather setting looks like on the map. Only the picture: how rain weakens the signal is
 * worked out in src/rf/propagation.ts and does not read anything here.
 */
export interface WeatherLook {
  /** Share of the raindrops this device can afford, 0 to 1. */
  drops: number;
  /** Where the wind blows to, in metres per second east and north. */
  wind: readonly [east: number, north: number];
  /** How much the wind surges and drops, 0 to 1. */
  gusts: number;
  /** Speed of the falling rain, in metres per second. */
  fall: number;
  /** Sheets of blown mist crossing the view. */
  mist: number;
  /** Share of the sky covered by cloud, 0 to 1. */
  clouds: number;
  cloudPattern: 'scattered' | 'bands' | 'spiral';
  /** 0 = calm sea, 1 = storm waves with whitecaps. */
  sea: number;
  /** How far the sky turns grey, 0 to 1. */
  gloom: number;
  /** Seconds in which one soft lightning glow may appear; 0 = none. */
  lightningEvery: number;
}

/**
 * Where the typhoon turns: over Bicol, north-east of the island, on the side most of them come from. The
 * island then lies under its outer bands and not under the eye, so the signal colours stay readable.
 */
export const STORM_CENTER = { lng: 123.8, lat: 13.95 } as const;

export const WEATHER_LOOKS: Record<RainConditionId, WeatherLook> = {
  clear: {
    drops: 0,
    wind: [0, 0],
    gusts: 0,
    fall: 9,
    mist: 0,
    clouds: 0,
    cloudPattern: 'scattered',
    sea: 0,
    gloom: 0,
    lightningEvery: 0,
  },
  shower: {
    drops: 0.4,
    wind: [-1.6, -1.2],
    gusts: 0.15,
    fall: 9,
    mist: 0,
    clouds: 0.42,
    cloudPattern: 'scattered',
    sea: 0.2,
    gloom: 0.35,
    lightningEvery: 0,
  },
  // The habagat: steady heavy rain from the south-west
  monsoon: {
    drops: 0.75,
    wind: [5.5, 4.5],
    gusts: 0.25,
    fall: 10,
    mist: 3,
    clouds: 0.6,
    cloudPattern: 'bands',
    sea: 0.55,
    gloom: 0.65,
    lightningEvery: 13,
  },
  // North of the equator the wind circles a storm counterclockwise, so south-west of its centre it blows
  // to the south-east
  typhoon: {
    drops: 1,
    wind: [13, -11.5],
    gusts: 0.4,
    fall: 11,
    mist: 6,
    clouds: 0.8,
    cloudPattern: 'spiral',
    sea: 1,
    gloom: 0.9,
    lightningEvery: 17,
  },
};

export const smoothstep = (from: number, to: number, v: number): number => {
  const t = Math.max(0, Math.min(1, (v - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** Streaks of rain make no sense seen from 300 km up: there the clouds tell the story. */
export const rainShareAtZoom = (zoom: number): number => smoothstep(7.8, 10.6, zoom);

/**
 * Speed of the rain as the viewer sees it: [to the right, up the screen, away from the viewer].
 * Looking straight down it falls away from you; at eye level it falls down the screen.
 */
export function rainInView(
  east: number,
  north: number,
  fall: number,
  bearingDeg: number,
  pitchDeg: number
): [right: number, up: number, away: number] {
  const b = (bearingDeg * Math.PI) / 180;
  const p = (pitchDeg * Math.PI) / 180;
  const ahead = east * Math.sin(b) + north * Math.cos(b);
  const right = east * Math.cos(b) - north * Math.sin(b);
  return [right, ahead * Math.cos(p) - fall * Math.sin(p), ahead * Math.sin(p) + fall * Math.cos(p)];
}

const scatter = (n: number) => {
  const s = Math.imul(n ^ 0x5bd1e995, 0x27d4eb2d);
  return ((s ^ (s >>> 15)) >>> 0) / 4294967296;
};

/**
 * Lightning at a moment in time: one soft glow that swells and fades, never a flicker. There is at most one
 * in every `every` seconds, far below the three flashes a second that can harm people with epilepsy.
 * The rain and the clouds both ask this, so they light up together.
 */
export function lightningAt(seconds: number, every: number): { glow: number; place: number } {
  if (every <= 0) return { glow: 0, place: 0 };
  const turn = Math.floor(seconds / every);
  const since = seconds - turn * every - scatter(turn) * every * 0.5;
  if (since < 0 || since > 1.4) return { glow: 0, place: 0 };
  const glow = since < 0.12 ? since / 0.12 : Math.exp(-(since - 0.12) * 3.4);
  return { glow, place: scatter(turn + 7919) };
}

const mixHex = (a: string, b: string, t: number): string => {
  const at = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) => Math.round(at(a, i) + (at(b, i) - at(a, i)) * t).toString(16).padStart(2, '0'))
    .join('')}`;
};

const SKIES = {
  dark: {
    clear: { sky: '#050e19', horizon: '#385f7c', fog: '#142c40' },
    storm: { sky: '#10171e', horizon: '#48545d', fog: '#212c34' },
    fogGroundBlend: 0.64,
    horizonBlend: 0.68,
  },
  light: {
    clear: { sky: '#5c9cd1', horizon: '#f4efe6', fog: '#cde0ed' },
    storm: { sky: '#6d7a87', horizon: '#c2c9ce', fog: '#aab5bd' },
    fogGroundBlend: 0.62,
    horizonBlend: 0.6,
  },
} as const;

/** Sky and haze for the map, from fair (0) to storm (1). */
export function skyFor(theme: 'dark' | 'light', gloom: number) {
  const { clear, storm, fogGroundBlend, horizonBlend } = SKIES[theme];
  return {
    'sky-color': mixHex(clear.sky, storm.sky, gloom),
    'sky-horizon-blend': horizonBlend,
    'horizon-color': mixHex(clear.horizon, storm.horizon, gloom),
    'horizon-fog-blend': 0.78,
    'fog-color': mixHex(clear.fog, storm.fog, gloom),
    'fog-ground-blend': fogGroundBlend,
  };
}
