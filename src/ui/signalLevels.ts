import { RSRP_TIERS } from '../rf/constants';
import { SIGNAL_LEVEL_COLORS } from '../rf/gpuSolver';

export type SignalLevel = keyof typeof SIGNAL_LEVEL_COLORS;

const rgb = (c: readonly [number, number, number]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

/** Plain-language signal levels, in display order (best first). */
export const SIGNAL_LEVELS: ReadonlyArray<{
  id: SignalLevel;
  label: string;
  description: string;
  color: string;
}> = [
  {
    id: 'strong',
    label: 'Strong',
    description: 'Video calls and fast internet',
    color: rgb(SIGNAL_LEVEL_COLORS.strong),
  },
  {
    id: 'usable',
    label: 'OK',
    description: 'Calls, texts and browsing',
    color: rgb(SIGNAL_LEVEL_COLORS.usable),
  },
  {
    id: 'outdoor',
    label: 'Weak',
    description: 'Works outdoors only',
    color: rgb(SIGNAL_LEVEL_COLORS.outdoor),
  },
  {
    id: 'dead',
    label: 'No signal',
    description: 'Blocked by hills or too far',
    color: rgb(SIGNAL_LEVEL_COLORS.dead),
  },
];

export const SIGNAL_COLOR: Record<SignalLevel, string> = {
  strong: SIGNAL_LEVELS[0].color,
  usable: SIGNAL_LEVELS[1].color,
  outdoor: SIGNAL_LEVELS[2].color,
  dead: SIGNAL_LEVELS[3].color,
};

/** Signal level for a single RSRP reading (dBm). */
export function levelForRsrp(rsrpDbm: number): SignalLevel {
  if (rsrpDbm >= RSRP_TIERS.strongMin) return 'strong';
  if (rsrpDbm >= RSRP_TIERS.usableMin) return 'usable';
  if (rsrpDbm >= RSRP_TIERS.outdoorMin) return 'outdoor';
  return 'dead';
}

/** Color for an area whose "OK or better" coverage share is `pct` percent. */
export function colorForCoveragePct(pct: number): string {
  if (pct >= 75) return SIGNAL_COLOR.strong;
  if (pct >= 40) return SIGNAL_COLOR.usable;
  if (pct >= 15) return SIGNAL_COLOR.outdoor;
  return SIGNAL_COLOR.dead;
}
