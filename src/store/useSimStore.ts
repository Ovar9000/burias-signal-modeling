import { create } from 'zustand';
import {
  CAMERA_PRESETS,
  createSectorPreset,
  createStandardSiteSectors,
  getBandPreset,
  STANDARD_SITE,
  type CameraPreset,
} from '../data/presets';
import { DEFAULT_K_FACTOR } from '../rf/constants';
import { isPhone, isShort } from '../ui/phoneLayout';
import type { DemGrid } from '../rf/demLoader';
import type { CoverageResult, SolverBackend } from '../rf/gpuSolver';
import type {
  CarrierName,
  ExistingTowerFeature,
  FeedNetwork,
  FeedSettings,
  PopulationServed,
  ProposedTower,
  RadioTech,
  RFEnvironmentConfig,
  SectorAntenna,
  SectorPresetType,
  VerificationStatus,
} from '../types/rf';

/**
 * Transient mutable drag state — mutated directly by MapLibre/Three.js pointer handlers
 * at 60 fps without triggering React reconciliation loops.
 */
export const transientDragState = {
  isDragging: false,
  draggingTowerId: null as string | null,
  lng: 0,
  lat: 0,
  groundElevationM: 0,
};

export interface TowerSpot {
  lng: number;
  lat: number;
  groundElevationM: number;
}

const spotOf = ({ lng, lat, groundElevationM }: TowerSpot): TowerSpot => ({ lng, lat, groundElevationM });

export type ComparisonMode = 'after' | 'before';
export type BasemapStyle = 'dark-topo' | 'relief' | 'satellite';
export type UiTheme = 'dark' | 'light';
export type InspectorPanel = 'none' | 'tower' | 'layers';

export interface ExistingTowerFilters {
  showLayer: boolean;
  carriers: Record<CarrierName, boolean>;
  radios: Record<RadioTech, boolean>;
  verification: Record<VerificationStatus, boolean>;
  showDistanceRings: boolean;
}

export interface SimState {
  uiTheme: UiTheme;
  inspectorPanel: InspectorPanel;
  leftPanelOpen: boolean;
  backhaulOpen: boolean;
  scorecardOpen: boolean;
  methodologyOpen: boolean;
  exportOpen: boolean;
  helpOpen: boolean;
  placementMode: boolean;

  // Map & comparison
  comparisonMode: ComparisonMode;
  basemapStyle: BasemapStyle;
  activeCameraPresetId: string;
  cameraRequest: (CameraPreset & { nonce: number }) | null;

  // DEM & Solver state
  demGrid: DemGrid | null;
  demStatus: 'loading' | 'ready' | 'error';
  solverBackend: SolverBackend;
  isSolving: boolean;
  lastComputeMs: number;
  afterCoverage: CoverageResult | null;
  beforeCoverage: CoverageResult | null;
  /** Who each tower serves, and the signal where people live in each barangay */
  populationServed: PopulationServed | null;

  // Proposed towers
  proposedTowers: ProposedTower[];
  selectedTowerId: string | null;
  highlightedBarangayId: string | null;
  /** The tower being set down exactly, under a cross in the middle of the screen */
  preciseTowerId: string | null;
  /** Where the cross is now */
  preciseSpot: TowerSpot | null;
  /** The last move made with a finger, for the notice that offers to undo it */
  lastMove: { towerId: string; from: TowerSpot; precise: boolean } | null;

  // Existing towers within 300 km (only for looking at) + the viewer's own list
  existingTowers: ExistingTowerFeature[];
  importedTowers: ExistingTowerFeature[];
  existingFilters: ExistingTowerFilters;
  towerDatasetMeta: { snapshotDate: string } | null;

  // RF environment settings
  rfEnv: RFEnvironmentConfig;

  // Where each tower gets its signal from
  feedSettings: FeedSettings;
  feedNetwork: FeedNetwork | null;
  /** Beam whose ground profile is open, by hop id */
  selectedHopId: string | null;
  showFeedLinks: boolean;
  /** Rain, clouds and rough sea on the map when the weather is bad */
  showWeather: boolean;
  /** Ask the map to frame these points */
  fitRequest: { points: [number, number][]; nonce: number } | null;

  // Actions
  setUiTheme: (theme: UiTheme) => void;
  toggleUiTheme: () => void;
  setInspectorPanel: (panel: InspectorPanel) => void;
  setLeftPanelOpen: (open: boolean) => void;
  setBackhaulOpen: (open: boolean) => void;
  setScorecardOpen: (open: boolean) => void;
  setMethodologyOpen: (open: boolean) => void;
  setExportOpen: (open: boolean) => void;
  setHelpOpen: (open: boolean) => void;
  setPlacementMode: (active: boolean) => void;
  setComparisonMode: (mode: ComparisonMode) => void;
  setBasemapStyle: (style: BasemapStyle) => void;
  flyToPreset: (presetId: string) => void;
  flyToCoords: (lng: number, lat: number, zoom?: number, pitch?: number, bearing?: number) => void;
  /** Low views: the ridge first, then the town towers, and back again */
  flyToNextEyeLevel: () => void;
  flyToEyeLevelTower: (towerId: string) => void;

  setDemGrid: (grid: DemGrid) => void;
  setDemStatus: (status: 'loading' | 'ready' | 'error') => void;
  setCoverageResults: (params: {
    after: CoverageResult;
    before?: CoverageResult;
    served: PopulationServed;
  }) => void;
  setSolving: (solving: boolean) => void;
  setHighlightedBarangayId: (id: string | null) => void;

  addTower: (lng: number, lat: number, groundElevationM: number) => void;
  updateTower: (id: string, patch: Partial<ProposedTower>) => void;
  moveTower: (id: string, lng: number, lat: number, groundElevationM: number) => void;
  startPreciseMove: (id: string) => void;
  setPreciseSpot: (spot: TowerSpot) => void;
  /** Put the tower under the cross, or leave it where it was */
  finishPreciseMove: (place: boolean) => void;
  noteMove: (towerId: string, from: TowerSpot) => void;
  undoLastMove: () => void;
  dismissLastMove: () => void;
  duplicateTower: (id: string) => void;
  deleteTower: (id: string) => void;
  selectTower: (id: string | null) => void;
  applyBandPreset: (towerId: string, bandId: string) => void;
  applySectorPreset: (towerId: string, preset: SectorPresetType) => void;
  addSector: (towerId: string) => void;
  updateSector: (towerId: string, sectorId: string, patch: Partial<SectorAntenna>) => void;
  removeSector: (towerId: string, sectorId: string) => void;

  setRfEnv: (patch: Partial<RFEnvironmentConfig>) => void;

  setExistingTowers: (
    towers: ExistingTowerFeature[],
    meta: { snapshotDate: string }
  ) => void;
  addImportedTowers: (towers: ExistingTowerFeature[]) => void;
  clearImportedTowers: () => void;
  setExistingFilters: (patch: Partial<ExistingTowerFilters>) => void;
  toggleCarrierFilter: (carrier: CarrierName) => void;
  toggleRadioFilter: (radio: RadioTech) => void;
  toggleVerificationFilter: (status: VerificationStatus) => void;

  setFeedSettings: (patch: Partial<Omit<FeedSettings, 'sourceByTower'>>) => void;
  /** Pick a tower's source by id, or null to let it find the best one itself */
  setTowerSource: (towerId: string, sourceId: string | null) => void;
  setFeedNetwork: (network: FeedNetwork) => void;
  setSelectedHop: (hopId: string | null) => void;
  setShowFeedLinks: (show: boolean) => void;
  setShowWeather: (show: boolean) => void;
  /** Select a tower without opening its settings */
  focusTower: (id: string) => void;
  /** Frame the whole path that feeds a tower */
  showFeedPath: (towerId: string) => void;
}

/** Standard radio fields shared by every proposed tower (same equipment as the existing sites). */
const STANDARD_RADIO = {
  bandId: STANDARD_SITE.bandId,
  frequencyMHz: STANDARD_SITE.frequencyMHz,
  txPowerDbm: STANDARD_SITE.txPowerDbm,
  feederLossDb: STANDARD_SITE.feederLossDb,
  mimoGainDb: 0,
  rxSensitivityDbm: STANDARD_SITE.rxSensitivityDbm,
  fadeMarginDb: STANDARD_SITE.fadeMarginDb,
} as const;

const INITIAL_TOWERS: ProposedTower[] = [
  {
    id: 'tower-alpha',
    name: 'Site Alpha — San Pascual North Ridge',
    lng: 123.0055,
    lat: 13.1165,
    groundElevationM: 101,
    heightAglM: STANDARD_SITE.heightAglM,
    structureType: 'lattice',
    ...STANDARD_RADIO,
    typhoonExposureNote: 'Coastal ridge >140 m AMSL: specify 240 kph (NSCP Zone 1) self-supporting lattice + hot-dip galvanized marine coating.',
    sectors: createStandardSiteSectors('alpha-sec'),
    enabled: true,
    show3DLobes: false,
    color: '#ffffff',
  },
  {
    id: 'tower-bravo',
    name: 'Site Bravo — Central Spine',
    lng: 123.0425,
    lat: 13.0385,
    groundElevationM: 41,
    heightAglM: STANDARD_SITE.heightAglM,
    structureType: 'monopole',
    ...STANDARD_RADIO,
    typhoonExposureNote: 'Inland spine crest: off-grid solar + LiFePO4 battery backup recommended due to MASELCO feeder outages.',
    sectors: createStandardSiteSectors('bravo-sec'),
    enabled: true,
    show3DLobes: false,
    color: '#38d9f5',
  },
];

const HELP_SEEN_KEY = 'burias-help-seen-v1';

function readHelpSeen(): boolean {
  try {
    return window.localStorage.getItem(HELP_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markHelpSeen() {
  try {
    window.localStorage.setItem(HELP_SEEN_KEY, '1');
  } catch {
    // storage unavailable (private window etc.) - the guide just shows again next time
  }
}

const TOWER_COLORS = ['#ffffff', '#d4d4d8', '#e4e4e7', '#a1a1aa', '#f4f4f5', '#fafafa'];

export const useSimStore = create<SimState>((set, get) => ({
  uiTheme: 'dark',
  inspectorPanel: 'none',
  leftPanelOpen: false,
  backhaulOpen: false,
  scorecardOpen: true,
  methodologyOpen: false,
  exportOpen: false,
  helpOpen: !readHelpSeen(),
  placementMode: false,

  comparisonMode: 'after',
  basemapStyle: 'relief',
  activeCameraPresetId: 'san-pascual',
  cameraRequest: null,

  demGrid: null,
  demStatus: 'loading',
  solverBackend: 'webgl2',
  isSolving: false,
  lastComputeMs: 0,
  afterCoverage: null,
  beforeCoverage: null,
  populationServed: null,

  proposedTowers: INITIAL_TOWERS,
  selectedTowerId: INITIAL_TOWERS[0].id,
  highlightedBarangayId: null,
  preciseTowerId: null,
  preciseSpot: null,
  lastMove: null,

  existingTowers: [],
  importedTowers: [],
  existingFilters: {
    showLayer: true,
    carriers: { Globe: true, Smart: true, DITO: true, Custom: true },
    radios: { '2G': true, '3G': true, '4G LTE': true, '5G NR': true },
    verification: { estimated: true, verified: true },
    showDistanceRings: true,
  },
  towerDatasetMeta: null,

  rfEnv: {
    model: 'terrain-empirical',
    rainCondition: 'clear',
    customRainRateMmHr: 0,
    foliagePreset: 'mixed-island',
    overWaterBonus: true,
    diffractionEnabled: true,
    combineMode: 'max-rsrp',
    rxHeightAglM: 1.5,
    earthKFactor: DEFAULT_K_FACTOR,
    coverageRadiusKm: 40,
    heatmapOpacity: 0.8,
    terrainExaggeration: 2.0,
    showContours: true,
    showRoads: true,
    showBarangayBoundaries: true,
    dramaticRelief: true,
    signalResolution: 'high',
  },

  feedSettings: {
    frequencyGHz: 6.0,
    bandwidthMHz: 56,
    kFactor: DEFAULT_K_FACTOR,
    rainCondition: 'clear',
    sourceDishHeightAglM: 40,
    sourceByTower: {},
  },
  feedNetwork: null,
  selectedHopId: null,
  showFeedLinks: true,
  showWeather: true,
  fitRequest: null,

  setUiTheme: (theme) => set({ uiTheme: theme }),
  toggleUiTheme: () => set((s) => ({ uiTheme: s.uiTheme === 'dark' ? 'light' : 'dark' })),
  setInspectorPanel: (panel) =>
    set((s) => ({
      inspectorPanel: panel,
      leftPanelOpen: panel !== 'none',
      backhaulOpen: panel === 'none' ? s.backhaulOpen : false,
      selectedTowerId:
        panel === 'tower' ? (s.selectedTowerId ?? s.proposedTowers[0]?.id ?? null) : s.selectedTowerId,
    })),
  setLeftPanelOpen: (open) =>
    set((s) => ({
      leftPanelOpen: open,
      inspectorPanel: open ? (s.inspectorPanel === 'none' ? 'tower' : s.inspectorPanel) : 'none',
    })),
  setBackhaulOpen: (open) => {
    const s = get();
    set({
      backhaulOpen: open,
      selectedHopId: null,
      selectedTowerId: s.selectedTowerId ?? s.proposedTowers[0]?.id ?? null,
      ...(open ? { inspectorPanel: 'none' as const, leftPanelOpen: false, placementMode: false } : {}),
    });
    const id = get().selectedTowerId;
    if (open && id) get().showFeedPath(id);
  },
  setScorecardOpen: (open) => set({ scorecardOpen: open }),
  setMethodologyOpen: (open) => set({ methodologyOpen: open }),
  setExportOpen: (open) => set({ exportOpen: open }),
  setHelpOpen: (open) => {
    if (!open) markHelpSeen();
    set({ helpOpen: open });
  },
  setPlacementMode: (active) =>
    // On a phone an open panel would cover the place to tap
    set({
      placementMode: active,
      ...(active && (isPhone() || isShort())
        ? { inspectorPanel: 'none' as const, leftPanelOpen: false, backhaulOpen: false }
        : {}),
    }),
  setComparisonMode: (mode) => set({ comparisonMode: mode }),
  setBasemapStyle: (style) => set({ basemapStyle: style }),

  flyToPreset: (presetId) => {
    const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    set({
      activeCameraPresetId: presetId,
      cameraRequest: { ...preset, nonce: Date.now() },
    });
  },

  flyToCoords: (lng, lat, zoom = 13.6, pitch = 74, bearing = -18) => {
    set({
      activeCameraPresetId: 'custom-fly',
      cameraRequest: {
        id: 'custom-fly',
        label: 'Custom Focus',
        shortLabel: 'Focus',
        center: [lng, lat],
        zoom,
        pitch,
        bearing,
        nonce: Date.now(),
      },
    });
  },

  flyToNextEyeLevel: () => {
    const onRidge = get().activeCameraPresetId === 'eye-level-ridge';
    get().flyToPreset(onRidge ? 'eye-level-town' : 'eye-level-ridge');
  },

  flyToEyeLevelTower: (towerId) => {
    const t = get().proposedTowers.find((x) => x.id === towerId);
    if (!t) return;
    // Aim along the primary directional sector if directional, otherwise sweep SE along Burias spine
    const primary = t.sectors.find((s) => s.enabled && s.horizontalBeamwidthDeg < 350);
    const bearing = primary ? primary.azimuthDeg : 142;
    set({
      activeCameraPresetId: 'eye-level-tower',
      cameraRequest: {
        id: 'eye-level-tower',
        label: `${t.name} Eye-Level`,
        shortLabel: 'Eye-level',
        center: [t.lng, t.lat],
        zoom: 16,
        pitch: 84,
        bearing,
        nonce: Date.now(),
      },
    });
  },

  setDemGrid: (grid) => set({ demGrid: grid, demStatus: 'ready' }),
  setDemStatus: (status) => set({ demStatus: status }),
  setCoverageResults: ({ after, before, served }) =>
    set((s) => ({
      solverBackend: after.backend,
      lastComputeMs: Math.round(after.computeMs * 10) / 10,
      afterCoverage: after,
      beforeCoverage: before ?? s.beforeCoverage,
      populationServed: served,
      isSolving: false,
    })),
  setSolving: (solving) => set({ isSolving: solving }),
  setHighlightedBarangayId: (id) => set({ highlightedBarangayId: id }),

  addTower: (lng, lat, groundElevationM) =>
    set((s) => {
      const idx = s.proposedTowers.length + 1;
      const id = `tower-${Date.now().toString(36)}`;
      const newTower: ProposedTower = {
        id,
        name: `Proposed Site ${idx}`,
        lng,
        lat,
        groundElevationM: Math.round(groundElevationM),
        heightAglM: STANDARD_SITE.heightAglM,
        structureType: 'lattice',
        ...STANDARD_RADIO,
        typhoonExposureNote:
          groundElevationM > 120
            ? 'Elevated ridge site: typhoon wind exposure (240 kph lattice spec recommended).'
            : 'Coastal / lowland site: check storm surge elevation & salt-spray galvanizing.',
        sectors: createStandardSiteSectors(`${id}-s`),
        enabled: true,
        show3DLobes: false,
        color: TOWER_COLORS[(idx - 1) % TOWER_COLORS.length],
      };
      return {
        proposedTowers: [...s.proposedTowers, newTower],
        selectedTowerId: id,
        inspectorPanel: 'tower',
        leftPanelOpen: true,
        backhaulOpen: false,
        placementMode: false,
      };
    }),

  updateTower: (id, patch) =>
    set((s) => ({
      proposedTowers: s.proposedTowers.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    })),

  moveTower: (id, lng, lat, groundElevationM) => {
    get().updateTower(id, {
      lng,
      lat,
      groundElevationM: Math.round(groundElevationM),
    });
  },

  startPreciseMove: (id) =>
    set({
      preciseTowerId: id,
      preciseSpot: null,
      lastMove: null,
      selectedTowerId: id,
      inspectorPanel: 'none',
      leftPanelOpen: false,
      backhaulOpen: false,
      placementMode: false,
    }),

  // A copy: the map keeps changing the one it hands over
  setPreciseSpot: (spot) => set({ preciseSpot: spotOf(spot) }),

  finishPreciseMove: (place) =>
    set((s) => {
      const tower = s.proposedTowers.find((t) => t.id === s.preciseTowerId);
      const spot = s.preciseSpot;
      const done = { preciseTowerId: null, preciseSpot: null };
      // A new list either way: the signal shown was worked out for the place under the cross
      if (!tower || !spot || !place) return { ...done, proposedTowers: [...s.proposedTowers] };
      return {
        ...done,
        lastMove: { towerId: tower.id, from: spotOf(tower), precise: true },
        proposedTowers: s.proposedTowers.map((t) =>
          t.id === tower.id ? { ...t, ...spot, groundElevationM: Math.round(spot.groundElevationM) } : t
        ),
      };
    }),

  noteMove: (towerId, from) => set({ lastMove: { towerId, from: spotOf(from), precise: false } }),

  undoLastMove: () => {
    const move = get().lastMove;
    if (move) get().updateTower(move.towerId, move.from);
    set({ lastMove: null });
  },

  dismissLastMove: () => set({ lastMove: null }),

  duplicateTower: (id) =>
    set((s) => {
      const src = s.proposedTowers.find((t) => t.id === id);
      if (!src) return s;
      const newId = `tower-${Date.now().toString(36)}`;
      const clone: ProposedTower = {
        ...src,
        id: newId,
        name: `${src.name} (Copy)`,
        lng: src.lng + 0.015,
        lat: src.lat - 0.012,
        sectors: src.sectors.map((sec, idx) => ({ ...sec, id: `${newId}-s${idx + 1}` })),
        color: TOWER_COLORS[s.proposedTowers.length % TOWER_COLORS.length],
      };
      return {
        proposedTowers: [...s.proposedTowers, clone],
        selectedTowerId: newId,
      };
    }),

  deleteTower: (id) =>
    set((s) => {
      const remaining = s.proposedTowers.filter((t) => t.id !== id);
      const fallback = remaining[0] ?? null;
      // Forget choices that pointed at or from the removed tower
      const sourceByTower = Object.fromEntries(
        Object.entries(s.feedSettings.sourceByTower).filter(([from, to]) => from !== id && to !== id)
      );
      return {
        proposedTowers: remaining,
        selectedTowerId:
          s.selectedTowerId === id ? (fallback?.id ?? null) : s.selectedTowerId,
        feedSettings: { ...s.feedSettings, sourceByTower },
        selectedHopId: null,
      };
    }),

  selectTower: (id) =>
    set((s) => ({
      selectedTowerId: id,
      inspectorPanel: id ? 'tower' : 'none',
      leftPanelOpen: Boolean(id),
      backhaulOpen: id ? false : s.backhaulOpen,
      placementMode: id ? false : s.placementMode,
    })),

  applyBandPreset: (towerId, bandId) => {
    const band = getBandPreset(bandId);
    get().updateTower(towerId, {
      bandId: band.id,
      frequencyMHz: band.frequencyMHz,
      txPowerDbm: band.defaultTxPowerDbm,
      feederLossDb: band.defaultFeederLossDb,
      rxSensitivityDbm: band.defaultRxSensitivityDbm,
    });
  },

  applySectorPreset: (towerId, preset) =>
    set((s) => {
      const t = s.proposedTowers.find((x) => x.id === towerId);
      if (!t) return s;
      const band = getBandPreset(t.bandId);
      // "All round" on the standard band restores the same antenna as the existing towers.
      const nextSectors =
        preset === 'omni' && t.bandId === STANDARD_SITE.bandId
          ? createStandardSiteSectors(`${towerId}-p`)
          : createSectorPreset(preset, band.defaultGainDbi, `${towerId}-p`);
      return {
        proposedTowers: s.proposedTowers.map((x) =>
          x.id === towerId ? { ...x, sectors: nextSectors } : x
        ),
      };
    }),

  addSector: (towerId) =>
    set((s) => ({
      proposedTowers: s.proposedTowers.map((t) => {
        if (t.id !== towerId) return t;
        const idx = t.sectors.length + 1;
        const az = (idx * 90) % 360;
        const newSec: SectorAntenna = {
          id: `${towerId}-s-${Date.now().toString(36)}`,
          label: `Sector ${idx} (${az}°)`,
          azimuthDeg: az,
          horizontalBeamwidthDeg: 65,
          verticalBeamwidthDeg: 10,
          gainDbi: 16.5,
          mechanicalTiltDeg: 1,
          electricalTiltDeg: 2,
          enabled: true,
        };
        return { ...t, sectors: [...t.sectors, newSec] };
      }),
    })),

  updateSector: (towerId, sectorId, patch) =>
    set((s) => ({
      proposedTowers: s.proposedTowers.map((t) =>
        t.id === towerId
          ? {
              ...t,
              sectors: t.sectors.map((sec) =>
                sec.id === sectorId ? { ...sec, ...patch } : sec
              ),
            }
          : t
      ),
    })),

  removeSector: (towerId, sectorId) =>
    set((s) => ({
      proposedTowers: s.proposedTowers.map((t) =>
        t.id === towerId
          ? { ...t, sectors: t.sectors.filter((sec) => sec.id !== sectorId) }
          : t
      ),
    })),

  setRfEnv: (patch) => set((s) => ({ rfEnv: { ...s.rfEnv, ...patch } })),

  setExistingTowers: (towers, meta) =>
    set({ existingTowers: towers, towerDatasetMeta: meta }),

  addImportedTowers: (towers) =>
    set((s) => ({ importedTowers: [...s.importedTowers, ...towers] })),

  clearImportedTowers: () => set({ importedTowers: [] }),

  setExistingFilters: (patch) =>
    set((s) => ({ existingFilters: { ...s.existingFilters, ...patch } })),

  toggleCarrierFilter: (carrier) =>
    set((s) => ({
      existingFilters: {
        ...s.existingFilters,
        carriers: {
          ...s.existingFilters.carriers,
          [carrier]: !s.existingFilters.carriers[carrier],
        },
      },
    })),

  toggleRadioFilter: (radio) =>
    set((s) => ({
      existingFilters: {
        ...s.existingFilters,
        radios: {
          ...s.existingFilters.radios,
          [radio]: !s.existingFilters.radios[radio],
        },
      },
    })),

  toggleVerificationFilter: (status) =>
    set((s) => ({
      existingFilters: {
        ...s.existingFilters,
        verification: {
          ...s.existingFilters.verification,
          [status]: !s.existingFilters.verification[status],
        },
      },
    })),

  setFeedSettings: (patch) => set((s) => ({ feedSettings: { ...s.feedSettings, ...patch } })),

  setTowerSource: (towerId, sourceId) =>
    set((s) => {
      const sourceByTower = { ...s.feedSettings.sourceByTower };
      if (sourceId) sourceByTower[towerId] = sourceId;
      else delete sourceByTower[towerId];
      return { feedSettings: { ...s.feedSettings, sourceByTower }, selectedHopId: null };
    }),

  setFeedNetwork: (network) => set({ feedNetwork: network }),
  setSelectedHop: (hopId) => set({ selectedHopId: hopId }),
  setShowFeedLinks: (show) => set({ showFeedLinks: show }),
  setShowWeather: (show) => set({ showWeather: show }),
  focusTower: (id) => set({ selectedTowerId: id, selectedHopId: null }),

  showFeedPath: (towerId) => {
    const feed = get().feedNetwork?.feeds[towerId];
    if (!feed) return;
    const points = feed.hops.flatMap((h): [number, number][] => [
      [h.from.lng, h.from.lat],
      [h.to.lng, h.to.lat],
    ]);
    set({ fitRequest: { points, nonce: Date.now() } });
  },
}));
