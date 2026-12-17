import { RSRP_TIERS } from '../rf/constants';
import { SIGNAL_LEVEL_COLORS } from '../rf/gpuSolver';

export type SignalLevel = keyof typeof SIGNAL_LEVEL_COLORS;

const rgb = (c: readonly [number, number, number]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

/** Map wash for areas with no signal. Barangay scores keep red for 0% coverage. */
export const NO_SIGNAL_MAP_COLOR = [104, 114, 122] as const;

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
    description: 'Grey ground: blocked by hills or too far',
    // On the map, places without signal are a quiet grey wash over the ground
    // (red over green terrain turns brown and reads like "Weak").
    color: rgb(NO_SIGNAL_MAP_COLOR),
  },
];

export const SIGNAL_COLOR: Record<SignalLevel, string> = {
  strong: rgb(SIGNAL_LEVEL_COLORS.strong),
  usable: rgb(SIGNAL_LEVEL_COLORS.usable),
  outdoor: rgb(SIGNAL_LEVEL_COLORS.outdoor),
  dead: rgb(SIGNAL_LEVEL_COLORS.dead),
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
