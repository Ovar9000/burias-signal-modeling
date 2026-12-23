import { create } from 'zustand';
import { probeGpu } from './gpuProbe';
import {
  detectTier,
  profileFor,
  QUALITY_TIERS,
  resolveTier,
  stepDownTier,
  type QualityChoice,
  type QualityProfile,
  type QualityTier,
} from './quality';

const STORAGE_KEY = 'burias-picture-quality-v1';
/** A slow day (updates running, battery saver) should not lower the picture forever. */
const LEARNED_FOR_MS = 14 * 24 * 60 * 60 * 1000;

interface Saved {
  choice: QualityChoice;
  learned?: { tier: QualityTier; renderer: string; at: number };
}

interface QualityState {
  /** False when the browser cannot show 3D graphics at all. */
  supported: boolean;
  renderer: string;
  detected: QualityTier;
  learned: QualityTier | null;
  choice: QualityChoice;
  tier: QualityTier;
  profile: QualityProfile;
  /** Set from the address bar (?quality=low) to try a level on purpose: nothing overrides it. */
  forced: boolean;
  setChoice: (choice: QualityChoice) => void;
  /** Called when the map stutters or the graphics chip gives up. Returns false at the bottom. */
  stepDown: () => boolean;
}

function readSaved(): Saved {
  try {
    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Saved | null;
    const choice = raw?.choice;
    return {
      choice: choice === 'smooth' || choice === 'sharp' ? choice : 'auto',
      learned: raw?.learned && QUALITY_TIERS.includes(raw.learned.tier) ? raw.learned : undefined,
    };
  } catch {
    return { choice: 'auto' };
  }
}

function writeSaved(saved: Saved): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // Private windows may refuse storage: the level is then worked out again next time
  }
}

export function isMobileDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  if (uaData?.mobile) return true;
  if (/android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent)) return true;
  // iPads introduce themselves as Macs, but no Mac has a touch screen
  return /macintosh/i.test(navigator.userAgent) && navigator.maxTouchPoints > 1;
}

function publish(tier: QualityTier): QualityProfile {
  document.documentElement.dataset.quality = tier;
  return profileFor(tier, window.devicePixelRatio);
}

function initialState() {
  const probe = probeGpu();
  const renderer = probe?.renderer ?? '';
  const nav = navigator as Navigator & { deviceMemory?: number };
  const detected = detectTier({
    renderer,
    cores: nav.hardwareConcurrency ?? null,
    memoryGb: nav.deviceMemory ?? null,
    mobile: isMobileDevice(),
  });
  const saved = readSaved();
  const stillValid =
    saved.learned !== undefined &&
    saved.learned.renderer === renderer &&
    Date.now() - saved.learned.at < LEARNED_FOR_MS;
  const learned = stillValid ? saved.learned!.tier : null;
  const asked = new URLSearchParams(window.location.search).get('quality') as QualityTier | null;
  const forced = asked !== null && QUALITY_TIERS.includes(asked);
  const tier = forced ? asked : resolveTier(saved.choice, detected, learned);
  return {
    supported: probe !== null,
    renderer,
    detected,
    learned,
    choice: saved.choice,
    tier,
    profile: publish(tier),
    forced,
  };
}

export const useQualityStore = create<QualityState>((set, get) => ({
  ...initialState(),

  setChoice: (choice) => {
    const { detected } = get();
    // Choosing again is also how someone asks for a fresh look after the level was lowered
    writeSaved({ choice });
    const tier = resolveTier(choice, detected, null);
    set({ choice, learned: null, forced: false, tier, profile: publish(tier) });
  },

  stepDown: () => {
    const { tier, choice, renderer, forced } = get();
    const next = stepDownTier(tier);
    if (next === tier) return false;
    if (!forced) writeSaved({ choice, learned: { tier: next, renderer, at: Date.now() } });
    set({ learned: next, tier: next, profile: publish(next) });
    return true;
  },
}));
