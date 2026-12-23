export type CarrierName = 'Globe' | 'Smart' | 'DITO' | 'Custom';
export type RadioTech = '2G' | '3G' | '4G LTE' | '5G NR';
export type VerificationStatus = 'estimated' | 'verified';

export type TowerStructureType = 'lattice' | 'monopole' | 'guyed';
export type SectorPresetType = 'omni' | 'macro-3x120' | 'highcap-4x90' | 'narrow-30' | 'narrow-60';

export type PropagationModelId = 'fspl' | 'hata-rural' | 'cost231-hata' | 'terrain-empirical';
export type RainConditionId = 'clear' | 'shower' | 'monsoon' | 'typhoon';
export type FoliagePresetId = 'open-shore' | 'mixed-island' | 'dense-coconut';
export type CombineMode = 'max-rsrp' | 'sum-mw';
export type SignalResolutionPreset = 'standard' | 'high' | 'ultra';

export interface RFBandPreset {
  id: string;
  label: string;
  shortLabel: string;
  frequencyMHz: number;
  category: 'cellular' | 'wisp-backhaul';
  defaultTxPowerDbm: number;
  defaultFeederLossDb: number;
  defaultGainDbi: number;
  defaultRxSensitivityDbm: number;
  typicalBandwidthMHz: number;
  notes: string;
}

export interface SectorAntenna {
  id: string;
  label: string;
  azimuthDeg: number; // 0 = North, clockwise 0..360
  horizontalBeamwidthDeg: number; // 3 dB HPBW; 360 = omni
  verticalBeamwidthDeg: number; // 3 dB VPBW
  gainDbi: number;
  mechanicalTiltDeg: number; // positive = downtilt
  electricalTiltDeg: number; // positive = downtilt
  enabled: boolean;
}

export interface ProposedTower {
  id: string;
  name: string;
  lng: number;
  lat: number;
  groundElevationM: number; // AMSL sampled from DEM
  heightAglM: number; // 15..80 m
  structureType: TowerStructureType;
  bandId: string;
  frequencyMHz: number;
  txPowerDbm: number;
  feederLossDb: number;
  mimoGainDb: number;
  rxSensitivityDbm: number;
  fadeMarginDb: number;
  typhoonExposureNote: string;
  sectors: SectorAntenna[];
  enabled: boolean;
  show3DLobes: boolean;
  color: string;
}

export interface ExistingTowerFeature {
  id: string;
  lng: number;
  lat: number;
  /** 'Custom' when the operator is not known */
  carrier: CarrierName;
  /** Left out when nobody recorded it */
  radio?: RadioTech;
  distanceKm: number;
  locality: string;
  verification: VerificationStatus;
  /** Who says the tower is there, as shown to the viewer */
  source: string;
}

export interface RFEnvironmentConfig {
  model: PropagationModelId;
  rainCondition: RainConditionId;
  customRainRateMmHr: number;
  foliagePreset: FoliagePresetId;
  overWaterBonus: boolean;
  diffractionEnabled: boolean;
  combineMode: CombineMode;
  rxHeightAglM: number;
  earthKFactor: number; // default 4/3 = 1.3333
  coverageRadiusKm: number;
  heatmapOpacity: number;
  terrainExaggeration: number;
  showContours: boolean;
  /** Real OpenStreetMap road & rural track network draped across Burias Island */
  showRoads?: boolean;
  /** Indicative NAMRIA/PSA barangay & municipal boundary borders */
  showBarangayBoundaries?: boolean;
  /** Low sun, long ridge shadows and rock-toned steep slopes, to show how rugged the land is */
  dramaticRelief: boolean;
  /** RF modeling grid & diffraction raymarch precision (optional for backwards compatibility; defaults to 'high') */
  signalResolution?: SignalResolutionPreset;
}

export interface BackhaulEndpoint {
  id: string;
  name: string;
  lng: number;
  lat: number;
  groundElevationM: number;
  dishHeightAglM: number;
  dishGainDbi: number;
  txPowerDbm: number;
  cableLossDb: number;
}

/** Who a point in the feed network is: a mainland hill, a tower already on air, a relay, or a new tower. */
export type FeedNodeKind = 'source' | 'existing' | 'relay' | 'tower';

export interface FeedNode extends BackhaulEndpoint {
  kind: FeedNodeKind;
  shortName: string;
  notes: string;
}

/** Settings shared by every dish link. */
export interface FeedSettings {
  frequencyGHz: number;
  bandwidthMHz: number;
  kFactor: number;
  rainCondition: RainConditionId;
  sourceDishHeightAglM: number;
  /** Chosen source per tower id. Towers not listed here pick their own best source. */
  sourceByTower: Record<string, string>;
}

/** One dish-to-dish beam. */
export interface FeedHop {
  id: string;
  from: FeedNode;
  to: FeedNode;
  analysis: BackhaulLinkAnalysis;
  /** True for the likely mainland route of a tower already on air. Operators do not publish these. */
  assumed: boolean;
}

/** The full path that brings the network to one tower, listed from the source outward. */
export interface TowerFeed {
  towerId: string;
  hops: FeedHop[];
  status: BackhaulLinkAnalysis['status'];
  relay: FeedNode | null;
  throughputMbps: [number, number];
  availabilityPct: number;
  /** Tower height (m) that would give a clear direct beam, when it does not have one now. */
  directHeightM: number | null;
  /** The chosen source itself depends on this tower, so another was used. */
  overrideIgnored: boolean;
}

export interface FeedNetwork {
  /** Every beam once, shared hops included. */
  hops: FeedHop[];
  nodes: FeedNode[];
  feeds: Record<string, TowerFeed>;
}

export interface PathProfileSample {
  distanceKm: number;
  d1M: number;
  d2M: number;
  lng: number;
  lat: number;
  terrainAmslM: number;
  earthBulgeM: number;
  effectiveTerrainM: number;
  losHeightM: number;
  fresnelRadiusM: number;
  fresnel60RadiusM: number;
  fresnelLowerM: number;
  fresnelUpperM: number;
  fresnel60LowerM: number;
  clearanceRatio: number; // (los - effectiveTerrain) / fresnelRadiusM
  diffractionParameterV: number;
}

export interface BackhaulLinkAnalysis {
  distanceKm: number;
  bearingDeg: number;
  fsplDb: number;
  diffractionLossDb: number;
  rainFadeDb: number;
  totalPathLossDb: number;
  eirpDbm: number;
  receivedSignalDbm: number;
  fadeMarginDb: number;
  minClearanceRatio: number; // >= 0.6 green, 0..0.6 amber, < 0 red
  status: 'clear' | 'marginal' | 'blocked';
  maxBulgeM: number;
  midFresnelM: number;
  midFresnel60M: number;
  worstObstructionKm: number;
  worstObstructionDeficitM: number;
  recommendedDonorAglM: number;
  recommendedReceiverAglM: number;
  needsHilltopCpe: boolean;
  /** 0..1 share of the path over open water */
  seaShare: number;
  /** Percent of the worst month the link holds, multipath fading only */
  availabilityPct: number;
  estimatedThroughputMbps: [number, number];
  modulationSummary: string;
  samples: PathProfileSample[];
}

export interface BarangayInfo {
  id: string;
  name: string;
  municipality: 'San Pascual' | 'Claveria';
  /** Main settlement */
  lng: number;
  lat: number;
  /** 2020 census */
  people: number;
}

/** Share of a barangay's people at each signal level, where they live. */
export interface BarangayCoverageScore {
  barangay: BarangayInfo;
  /** People inside the mapped area; the rest of a barangay may lie past its southern edge */
  people: number;
  /** People with usable signal or better */
  usablePeople: number;
  strongPct: number; // > -82 dBm
  usablePct: number; // -82..-100 dBm
  outdoorPct: number; // -100..-110 dBm
  deadPct: number; // < -110 dBm
  avgRsrpDbm: number;
  bestRsrpDbm: number;
}

/** The people one tower site serves. */
export interface SiteService {
  siteId: string;
  name: string;
  existing: boolean;
  /** People whose strongest usable signal comes from this site, new towers included */
  serves: number;
  /** The same with only the towers already on air */
  servesToday: number;
  /** Of `serves`, people with no usable signal today */
  newlyServed: number;
  /** Of `serves`, people with strong signal (> -82 dBm) */
  strong: number;
  /** Of `serves`, people likely to keep usable indoor + uplink signal (>= -88 dBm outdoors, ~12 dB wall loss) */
  indoorServes: number;
  /** People where this site is strongest but only reaches weak outdoor-only signal (-100..-110 dBm) */
  outdoorOnly: number;
  /** Everyone with usable signal from this site, even if another site is stronger */
  reach: number;
  /** People-weighted average effective downlink SINR (dB) across served homes */
  avgSinrDb: number;
  /** SINR- & sector-load-aware radio busy-hour capacity (Mbps across active sectors) */
  estimatedRadioMbps: number;
  /** People the site's radio antennas can carry at the busiest hour given actual SINR & sector loading */
  radioBusyHourPeople: number;
  /** Highest share [0..1] of served people falling on a single sector (1.0 for omni) */
  peakSectorShare: number;
  towers: { id: string; name: string; reach: number }[];
  /** Barangays served, most people first */
  places: { name: string; people: number }[];
}

export interface PopulationServed {
  sites: SiteService[];
  scoresBefore: BarangayCoverageScore[];
  scoresAfter: BarangayCoverageScore[];
  /** People living past the edge of the mapped area, not counted anywhere above */
  outsidePeople: number;
}

export interface BenchmarkCheckResult {
  id: string;
  name: string;
  expected: string;
  actual: string;
  tolerance: string;
  passed: boolean;
  formulaRef: string;
}
