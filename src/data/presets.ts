import type {
  BackhaulEndpoint,
  RFBandPreset,
  SectorAntenna,
  SectorPresetType,
} from '../types/rf';

export const RF_BAND_PRESETS: RFBandPreset[] = [
  {
    id: 'lte-b28-700',
    label: '700 MHz (LTE B28)',
    shortLabel: '700 MHz B28',
    frequencyMHz: 700,
    category: 'cellular',
    defaultTxPowerDbm: 43, // 20 W
    defaultFeederLossDb: 1.5,
    defaultGainDbi: 15.5,
    defaultRxSensitivityDbm: -115,
    typicalBandwidthMHz: 10,
    notes: 'Best rural island penetration across ridges and coconut canopy; ideal for wide San Pascual coverage.',
  },
  {
    id: 'lte-b5-850',
    label: '850 MHz (LTE B5 / 3G)',
    shortLabel: '850 MHz B5',
    frequencyMHz: 850,
    category: 'cellular',
    defaultTxPowerDbm: 43,
    defaultFeederLossDb: 1.8,
    defaultGainDbi: 16.0,
    defaultRxSensitivityDbm: -114,
    typicalBandwidthMHz: 10,
    notes: 'Strong low-band propagation used by Smart/Globe for rural municipalities.',
  },
  {
    id: 'lte-b3-1800',
    label: '1800 MHz (LTE B3)',
    shortLabel: '1800 MHz B3',
    frequencyMHz: 1800,
    category: 'cellular',
    defaultTxPowerDbm: 46, // 40 W
    defaultFeederLossDb: 2.2,
    defaultGainDbi: 17.5,
    defaultRxSensitivityDbm: -112,
    typicalBandwidthMHz: 20,
    notes: 'Primary Philippine mid-band LTE workhorse balancing town capacity and coastal reach.',
  },
  {
    id: 'lte-b1-2100',
    label: '2100 MHz (LTE B1)',
    shortLabel: '2100 MHz B1',
    frequencyMHz: 2100,
    category: 'cellular',
    defaultTxPowerDbm: 46,
    defaultFeederLossDb: 2.4,
    defaultGainDbi: 18.0,
    defaultRxSensitivityDbm: -111,
    typicalBandwidthMHz: 15,
    notes: 'High-capacity mid-band layer for Poblacion / Laurente / Bolod clusters.',
  },
  {
    id: 'lte-b41-2600',
    label: '2600 MHz (LTE B41 TDD)',
    shortLabel: '2600 MHz B41',
    frequencyMHz: 2600,
    category: 'cellular',
    defaultTxPowerDbm: 46,
    defaultFeederLossDb: 2.6,
    defaultGainDbi: 18.5,
    defaultRxSensitivityDbm: -110,
    typicalBandwidthMHz: 20,
    notes: 'Fixed Wireless Access (FWA) and dense town broadband; sensitive to coconut canopy.',
  },
  {
    id: 'nr-n78-3500',
    label: '3.5 GHz (5G NR n78)',
    shortLabel: '3.5 GHz n78',
    frequencyMHz: 3500,
    category: 'cellular',
    defaultTxPowerDbm: 49, // Active AAU / massive MIMO equivalent
    defaultFeederLossDb: 0.5,
    defaultGainDbi: 21.0,
    defaultRxSensitivityDbm: -108,
    typicalBandwidthMHz: 100,
    notes: 'High-throughput 5G; +13.98 dB higher FSPL than 700 MHz and sharper ridge/rain attenuation.',
  },
  {
    id: 'wisp-5800',
    label: '5.8 GHz (WISP / Unlicensed PtP)',
    shortLabel: '5.8 GHz WISP',
    frequencyMHz: 5800,
    category: 'wisp-backhaul',
    defaultTxPowerDbm: 27,
    defaultFeederLossDb: 1.0,
    defaultGainDbi: 23.0,
    defaultRxSensitivityDbm: -92,
    typicalBandwidthMHz: 40,
    notes: 'License-exempt municipal Wi-Fi / WISP distribution and medium-range island relays.',
  },
  {
    id: 'mw-6000',
    label: '6 GHz (Licensed Long-Haul MW)',
    shortLabel: '6 GHz MW',
    frequencyMHz: 6000,
    category: 'wisp-backhaul',
    defaultTxPowerDbm: 30,
    defaultFeederLossDb: 1.5,
    defaultGainDbi: 34.0,
    defaultRxSensitivityDbm: -86,
    typicalBandwidthMHz: 56,
    notes: 'Carrier-grade 30–50 km over-water backhaul across Burias Pass; resilient in heavy monsoon rain.',
  },
  {
    id: 'mw-11000',
    label: '11 GHz (Licensed Backhaul)',
    shortLabel: '11 GHz MW',
    frequencyMHz: 11000,
    category: 'wisp-backhaul',
    defaultTxPowerDbm: 26,
    defaultFeederLossDb: 1.5,
    defaultGainDbi: 38.0,
    defaultRxSensitivityDbm: -84,
    typicalBandwidthMHz: 56,
    notes: 'High-capacity licensed microwave; experiences significant rain fade during Philippine typhoons.',
  },
  {
    id: 'mw-18000',
    label: '18 GHz (Short-Hop High Capacity)',
    shortLabel: '18 GHz MW',
    frequencyMHz: 18000,
    category: 'wisp-backhaul',
    defaultTxPowerDbm: 22,
    defaultFeederLossDb: 1.5,
    defaultGainDbi: 41.0,
    defaultRxSensitivityDbm: -82,
    typicalBandwidthMHz: 80,
    notes: 'Multi-gigabit intra-island short hop (<10 km); severe typhoon rain attenuation over long water paths.',
  },
];

/**
 * Radio setup of a standard rural macro site, matching the towers already operating in Poblacion.
 * Used for the existing-tower baseline AND as the default for every proposed tower, so "new tower"
 * predictions assume ordinary LTE equipment, not premium 5G or high-power gear.
 *
 * - LTE 1800 MHz (band 3), 20 MHz carrier, 40 W (46 dBm) per port, 2 dB jumper loss.
 * - Three ~17 dBi sector panels in reality; drawn as one all-round antenna at the gain averaged
 *   over direction (13.5 dBi), since sector directions of the real sites are unknown.
 * - 6 dB planning margin: signal at the edge of the drawn area is good about 75% of the time
 *   (location spread ~8 dB), the usual basis for published coverage maps.
 * - 30 m tower, similar to the existing Poblacion structures.
 */
export const STANDARD_SITE = {
  bandId: 'lte-b3-1800',
  frequencyMHz: 1800,
  txPowerDbm: 46,
  feederLossDb: 2,
  fadeMarginDb: 6,
  heightAglM: 30,
  rxSensitivityDbm: -110,
  antenna: {
    horizontalBeamwidthDeg: 360,
    verticalBeamwidthDeg: 7,
    gainDbi: 13.5,
    mechanicalTiltDeg: 1,
    electricalTiltDeg: 2,
  },
} as const;

/** The single all-round antenna of a standard site. */
export function createStandardSiteSectors(idPrefix: string): SectorAntenna[] {
  return [
    {
      id: `${idPrefix}-omni`,
      label: 'All-round antenna',
      azimuthDeg: 0,
      ...STANDARD_SITE.antenna,
      enabled: true,
    },
  ];
}

export function getBandPreset(bandId: string): RFBandPreset {
  return RF_BAND_PRESETS.find((b) => b.id === bandId) ?? RF_BAND_PRESETS[0];
}

export function createSectorPreset(
  preset: SectorPresetType,
  baseGainDbi = 16.5,
  idPrefix = 'sec'
): SectorAntenna[] {
  switch (preset) {
    case 'omni':
      return [
        {
          id: `${idPrefix}-omni`,
          label: 'Omni 360°',
          azimuthDeg: 0,
          horizontalBeamwidthDeg: 360,
          verticalBeamwidthDeg: 14,
          gainDbi: Math.min(baseGainDbi, 11),
          mechanicalTiltDeg: 0,
          electricalTiltDeg: 2,
          enabled: true,
        },
      ];
    case 'macro-3x120':
      return [0, 120, 240].map((az, idx) => ({
        id: `${idPrefix}-${idx + 1}`,
        label: `Sector ${idx + 1} (${az}°)`,
        azimuthDeg: az,
        horizontalBeamwidthDeg: 65,
        verticalBeamwidthDeg: 10,
        gainDbi: baseGainDbi,
        mechanicalTiltDeg: 1,
        electricalTiltDeg: 3,
        enabled: true,
      }));
    case 'highcap-4x90':
      return [30, 120, 210, 300].map((az, idx) => ({
        id: `${idPrefix}-${idx + 1}`,
        label: `Sector ${idx + 1} (${az}°)`,
        azimuthDeg: az,
        horizontalBeamwidthDeg: 48,
        verticalBeamwidthDeg: 8,
        gainDbi: baseGainDbi + 1.5,
        mechanicalTiltDeg: 2,
        electricalTiltDeg: 3,
        enabled: true,
      }));
    case 'narrow-60':
      return [
        {
          id: `${idPrefix}-1`,
          label: 'Coastal Panel 60°',
          azimuthDeg: 285,
          horizontalBeamwidthDeg: 60,
          verticalBeamwidthDeg: 10,
          gainDbi: baseGainDbi + 2.0,
          mechanicalTiltDeg: 1,
          electricalTiltDeg: 2,
          enabled: true,
        },
      ];
    case 'narrow-30':
      return [
        {
          id: `${idPrefix}-1`,
          label: 'Island Beam 30°',
          azimuthDeg: 280,
          horizontalBeamwidthDeg: 30,
          verticalBeamwidthDeg: 8,
          gainDbi: baseGainDbi + 4.0,
          mechanicalTiltDeg: 0,
          electricalTiltDeg: 1,
          enabled: true,
        },
      ];
  }
}

export interface DonorSitePreset extends BackhaulEndpoint {
  region: string;
  approxDistanceFromSanPascualKm: number;
  notes: string;
}

/** Curated mainland & island elevated microwave donor ridges around Burias Pass */
export const DONOR_SITE_PRESETS: DonorSitePreset[] = [
  {
    id: 'donor-balatan',
    name: 'Balatan Ridge (Camarines Sur)',
    region: 'Bicol Mainland (NE across Burias Pass)',
    lng: 123.2404,
    lat: 13.3169,
    groundElevationM: 185,
    dishHeightAglM: 45,
    dishGainDbi: 34,
    txPowerDbm: 28,
    cableLossDb: 1.5,
    approxDistanceFromSanPascualKm: 35,
    notes: 'Primary Bicol fiber-fed donor ridge (~35 km NE across Burias Pass); clear over-water path to northern Burias peaks.',
  },
  {
    id: 'donor-san-andres',
    name: 'San Andres Coastal Ridge (Quezon)',
    region: 'Bondoc Peninsula (NW across Ragay Gulf)',
    lng: 122.6761,
    lat: 13.3231,
    groundElevationM: 140,
    dishHeightAglM: 45,
    dishGainDbi: 34,
    txPowerDbm: 28,
    cableLossDb: 1.5,
    approxDistanceFromSanPascualKm: 39,
    notes: 'Alternate Luzon Bondoc Peninsula donor (~39 km NW); useful for route diversity during Bicol power/fiber outages.',
  },
  {
    id: 'donor-pasacao',
    name: 'Pasacao Hilltop (Camarines Sur)',
    region: 'Ragay Gulf North Coast (N)',
    lng: 123.0419,
    lat: 13.5103,
    groundElevationM: 165,
    dishHeightAglM: 50,
    dishGainDbi: 35,
    txPowerDbm: 30,
    cableLossDb: 1.5,
    approxDistanceFromSanPascualKm: 43,
    notes: 'High-capacity Bicol backbone corridor (~43 km N); requires 6 GHz licensed dish and elevated Burias ridge receiver.',
  },
  {
    id: 'donor-claveria',
    name: 'Claveria Ridge (Southern Burias)',
    region: 'Burias Island Intra-Island Relay (SE)',
    lng: 123.2457,
    lat: 12.9029,
    groundElevationM: 120,
    dishHeightAglM: 45,
    dishGainDbi: 32,
    txPowerDbm: 27,
    cableLossDb: 1.5,
    approxDistanceFromSanPascualKm: 38,
    notes: 'Intra-island microwave cascade (~38 km SE); often obstructed by central Burias spine without a ridge repeater.',
  },
];

export interface FeedSitePreset {
  id: string;
  name: string;
  shortName: string;
  lng: number;
  lat: number;
  notes: string;
}

/**
 * Candidate mainland hills a dish could beam from. Each is the nearest real high ground to its
 * town in the elevation data; ground height is always read from that data, never typed in here.
 * That fiber reaches these hills is a planning assumption to confirm with the network operator.
 */
export const FEED_SOURCE_PRESETS: FeedSitePreset[] = [
  {
    id: 'source-balatan',
    name: 'Balatan hill, Camarines Sur',
    shortName: 'Balatan hill',
    lng: 123.2489,
    lat: 13.3244,
    notes: 'Northeast across Burias Pass',
  },
  {
    id: 'source-san-andres',
    name: 'San Andres hill, Quezon',
    shortName: 'San Andres hill',
    lng: 122.6611,
    lat: 13.3296,
    notes: 'Northwest across Ragay Gulf',
  },
  {
    id: 'source-pasacao',
    name: 'Pasacao hill, Camarines Sur',
    shortName: 'Pasacao hill',
    lng: 123.0364,
    lat: 13.5088,
    notes: 'North across Ragay Gulf',
  },
];

/** Towers already on air, so already connected somehow. A new tower can share their connection. */
export const EXISTING_FEED_SITES: (FeedSitePreset & { heightAglM: number })[] = [
  {
    id: 'existing-poblacion',
    name: 'Poblacion town tower',
    shortName: 'Poblacion',
    lng: 122.98409,
    lat: 13.12852,
    heightAglM: 30,
    notes: 'Already on air',
  },
  {
    id: 'existing-claveria',
    name: 'Claveria town tower',
    shortName: 'Claveria',
    lng: 123.2457,
    lat: 12.9029,
    heightAglM: 32,
    notes: 'Already on air',
  },
];

/** Dish hardware assumed on every link. Power per band follows RF_BAND_PRESETS. */
export const FEED_DISH = {
  diameterM: 1.2,
  cableLossDb: 1.5,
  /** Dishes hang just below the phone antennas, so a dish can never sit higher than its tower. */
  belowTopM: 3,
  relayMastM: 20,
} as const;

export function feedTxPowerDbm(frequencyGHz: number): number {
  const band = RF_BAND_PRESETS.find(
    (b) => b.category === 'wisp-backhaul' && Math.abs(b.frequencyMHz - frequencyGHz * 1000) < 100
  );
  return band?.defaultTxPowerDbm ?? 28;
}

export interface CameraPreset {
  id: string;
  label: string;
  shortLabel: string;
  center: [number, number];
  zoom: number;
  pitch: number;
  bearing: number;
}

export const CAMERA_PRESETS: CameraPreset[] = [
  {
    id: 'san-pascual',
    label: 'San Pascual Overview',
    shortLabel: 'San Pascual',
    center: [123.005, 13.088],
    zoom: 11.7,
    pitch: 58,
    bearing: -22,
  },
  {
    id: 'barangay-closeup',
    label: 'Poblacion / Laurente Close-Up',
    shortLabel: 'Barangay Close-Up',
    center: [122.995, 13.124],
    zoom: 13.4,
    pitch: 60,
    bearing: 18,
  },
  {
    id: 'burias-pass',
    label: 'Burias Pass Backhaul',
    shortLabel: 'Burias Pass',
    center: [123.11, 13.19],
    zoom: 9.8,
    pitch: 56,
    bearing: -28,
  },
  {
    id: 'burias-claveria',
    label: 'Full Burias Island (to Claveria)',
    shortLabel: 'Full Burias',
    center: [123.11, 12.98],
    zoom: 10.0,
    pitch: 46,
    bearing: -10,
  },
  {
    id: 'regional-300km',
    label: '300 km Regional Context',
    shortLabel: '300 km Macro',
    center: [122.9821, 13.1267],
    zoom: 6.8,
    pitch: 24,
    bearing: 0,
  },
];
