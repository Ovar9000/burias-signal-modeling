import { create } from 'zustand';
import {
  CAMERA_PRESETS,
  createSectorPreset,
  DONOR_SITE_PRESETS,
  getBandPreset,
  type CameraPreset,
} from '../data/presets';
import { DEFAULT_K_FACTOR } from '../rf/constants';
import type { DemGrid } from '../rf/demLoader';
import type { CoverageResult, SolverBackend } from '../rf/gpuSolver';
import type {
  AppMode,
  BackhaulConfig,
  BackhaulLinkAnalysis,
  BarangayCoverageScore,
  CarrierName,
  ExistingTowerFeature,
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

export type ComparisonMode = 'after' | 'before' | 'split';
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

export interface CursorTelemetry {
  lng: number;
  lat: number;
  elevationM: number;
  rsrpDbm: number;
  beforeRsrpDbm: number;
}

export interface SimState {
  appMode: AppMode;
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
  splitPercent: number;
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
  barangayScoresAfter: BarangayCoverageScore[];
  barangayScoresBefore: BarangayCoverageScore[];
  cursorTelemetry: CursorTelemetry | null;

  // Proposed towers
  proposedTowers: ProposedTower[];
  selectedTowerId: string | null;

  // Existing 300 km MCC 515 towers + imported verified sites
  existingTowers: ExistingTowerFeature[];
  importedTowers: ExistingTowerFeature[];
  existingFilters: ExistingTowerFilters;
  towerDatasetMeta: {
    snapshotDate: string;
    datasetMode: string;
    towerCount: number;
  } | null;

  // RF environment settings
  rfEnv: RFEnvironmentConfig;

  // Backhaul & Fresnel planner
  backhaul: BackhaulConfig;
  backhaulAnalysisPrimary: BackhaulLinkAnalysis | null;
  backhaulAnalysisHop2: BackhaulLinkAnalysis | null;

  // Actions
  setAppMode: (mode: AppMode) => void;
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
  setSplitPercent: (pct: number) => void;
  setBasemapStyle: (style: BasemapStyle) => void;
  flyToPreset: (presetId: string) => void;
  flyToCoords: (lng: number, lat: number, zoom?: number, pitch?: number) => void;

  setDemGrid: (grid: DemGrid) => void;
  setDemStatus: (status: 'loading' | 'ready' | 'error') => void;
  setCoverageResults: (params: {
    after: CoverageResult;
    before?: CoverageResult;
    scoresAfter: BarangayCoverageScore[];
    scoresBefore?: BarangayCoverageScore[];
  }) => void;
  setSolving: (solving: boolean) => void;
  setCursorTelemetry: (telemetry: CursorTelemetry | null) => void;

  addTower: (lng: number, lat: number, groundElevationM: number) => void;
  updateTower: (id: string, patch: Partial<ProposedTower>) => void;
  moveTower: (id: string, lng: number, lat: number, groundElevationM: number) => void;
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
    meta: { snapshotDate: string; datasetMode: string; towerCount: number }
  ) => void;
  addImportedTowers: (towers: ExistingTowerFeature[]) => void;
  clearImportedTowers: () => void;
  setExistingFilters: (patch: Partial<ExistingTowerFilters>) => void;
  toggleCarrierFilter: (carrier: CarrierName) => void;
  toggleRadioFilter: (radio: RadioTech) => void;
  toggleVerificationFilter: (status: VerificationStatus) => void;

  setBackhaul: (patch: Partial<BackhaulConfig>) => void;
  selectDonorPreset: (presetId: string) => void;
  setBackhaulAnalyses: (
    primary: BackhaulLinkAnalysis | null,
    hop2: BackhaulLinkAnalysis | null
  ) => void;
}

const INITIAL_TOWERS: ProposedTower[] = [
  {
    id: 'tower-alpha',
    name: 'Site Alpha — San Pascual North Ridge',
    lng: 123.0055,
    lat: 13.1165,
    groundElevationM: 148,
    heightAglM: 45,
    structureType: 'lattice',
    bandId: 'lte-b28-700',
    frequencyMHz: 700,
    txPowerDbm: 43,
    feederLossDb: 1.5,
    mimoGainDb: 3.0,
    rxSensitivityDbm: -115,
    fadeMarginDb: 10,
    typhoonExposureNote: 'Coastal ridge >140 m AMSL: specify 240 kph (NSCP Zone 1) self-supporting lattice + hot-dip galvanized marine coating.',
    sectors: [
      {
        id: 'alpha-sec-1',
        label: 'NW Poblacion / Sombrero',
        azimuthDeg: 290,
        horizontalBeamwidthDeg: 65,
        verticalBeamwidthDeg: 10,
        gainDbi: 16.0,
        mechanicalTiltDeg: 1,
        electricalTiltDeg: 3,
        enabled: true,
      },
      {
        id: 'alpha-sec-2',
        label: 'NE Laurente / Animasola / Cueva',
        azimuthDeg: 45,
        horizontalBeamwidthDeg: 65,
        verticalBeamwidthDeg: 10,
        gainDbi: 16.0,
        mechanicalTiltDeg: 1,
        electricalTiltDeg: 3,
        enabled: true,
      },
      {
        id: 'alpha-sec-3',
        label: 'South San Pedro / Dangcalan',
        azimuthDeg: 165,
        horizontalBeamwidthDeg: 65,
        verticalBeamwidthDeg: 10,
        gainDbi: 16.0,
        mechanicalTiltDeg: 1,
        electricalTiltDeg: 2,
        enabled: true,
      },
    ],
    enabled: true,
    show3DLobes: true,
    color: '#ffffff',
  },
  {
    id: 'tower-bravo',
    name: 'Site Bravo — Central Spine',
    lng: 123.0425,
    lat: 13.0385,
    groundElevationM: 210,
    heightAglM: 50,
    structureType: 'monopole',
    bandId: 'lte-b28-700',
    frequencyMHz: 700,
    txPowerDbm: 43,
    feederLossDb: 1.5,
    mimoGainDb: 3.0,
    rxSensitivityDbm: -115,
    fadeMarginDb: 10,
    typhoonExposureNote: 'Inland spine crest: off-grid solar + LiFePO4 battery backup recommended due to MASELCO feeder outages.',
    sectors: createSectorPreset('macro-3x120', 16.0, 'bravo-sec'),
    enabled: true,
    show3DLobes: false,
    color: '#38d9f5',
  },
];

const DEFAULT_DONOR = DONOR_SITE_PRESETS[0]; // Balatan Ridge, Camarines Sur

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
  appMode: 'engineer',
  uiTheme: 'dark',
  inspectorPanel: 'tower',
  leftPanelOpen: true,
  backhaulOpen: false,
  scorecardOpen: true,
  methodologyOpen: false,
  exportOpen: false,
  helpOpen: !readHelpSeen(),
  placementMode: false,

  comparisonMode: 'after',
  splitPercent: 50,
  basemapStyle: 'dark-topo',
  activeCameraPresetId: 'san-pascual',
  cameraRequest: null,

  demGrid: null,
  demStatus: 'loading',
  solverBackend: 'webgl2',
  isSolving: false,
  lastComputeMs: 0,
  afterCoverage: null,
  beforeCoverage: null,
  barangayScoresAfter: [],
  barangayScoresBefore: [],
  cursorTelemetry: null,

  proposedTowers: INITIAL_TOWERS,
  selectedTowerId: INITIAL_TOWERS[0].id,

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
    coverageRadiusKm: 28,
    heatmapOpacity: 0.62,
    terrainExaggeration: 2.4,
    showContours: true,
  },

  backhaul: {
    mode: 'ptp-microwave',
    donor: { ...DEFAULT_DONOR },
    targetTowerId: INITIAL_TOWERS[0].id,
    receiver: {
      id: 'rx-san-pascual',
      name: INITIAL_TOWERS[0].name,
      lng: INITIAL_TOWERS[0].lng,
      lat: INITIAL_TOWERS[0].lat,
      groundElevationM: INITIAL_TOWERS[0].groundElevationM,
      dishHeightAglM: 42,
      dishGainDbi: 34,
      txPowerDbm: 28,
      cableLossDb: 1.5,
    },
    useRepeater: false,
    repeater: {
      id: 'rep-burias-ridge',
      name: 'Burias Central Ridge Repeater (Mt. Engano Crest)',
      lng: 123.0485,
      lat: 13.0920,
      groundElevationM: 285,
      dishHeightAglM: 35,
      dishGainDbi: 32,
      txPowerDbm: 27,
      cableLossDb: 1.5,
    },
    frequencyGHz: 6.0,
    bandwidthMHz: 56,
    kFactor: DEFAULT_K_FACTOR,
    rainCondition: 'clear',
  },
  backhaulAnalysisPrimary: null,
  backhaulAnalysisHop2: null,

  setAppMode: (mode) =>
    set((s) => ({
      appMode: mode,
      inspectorPanel: mode === 'lgu' ? 'none' : s.inspectorPanel,
      leftPanelOpen: mode === 'lgu' ? false : s.leftPanelOpen,
      backhaulOpen: mode === 'lgu' ? false : s.backhaulOpen,
      placementMode: mode === 'lgu' ? false : s.placementMode,
      scorecardOpen: true,
    })),
  setUiTheme: (theme) => set({ uiTheme: theme }),
  toggleUiTheme: () => set((s) => ({ uiTheme: s.uiTheme === 'dark' ? 'light' : 'dark' })),
  setInspectorPanel: (panel) =>
    set((s) => ({
      inspectorPanel: panel,
      leftPanelOpen: panel !== 'none',
      selectedTowerId:
        panel === 'tower' ? (s.selectedTowerId ?? s.proposedTowers[0]?.id ?? null) : s.selectedTowerId,
    })),
  setLeftPanelOpen: (open) =>
    set((s) => ({
      leftPanelOpen: open,
      inspectorPanel: open ? (s.inspectorPanel === 'none' ? 'tower' : s.inspectorPanel) : 'none',
    })),
  setBackhaulOpen: (open) => set({ backhaulOpen: open }),
  setScorecardOpen: (open) => set({ scorecardOpen: open }),
  setMethodologyOpen: (open) => set({ methodologyOpen: open }),
  setExportOpen: (open) => set({ exportOpen: open }),
  setHelpOpen: (open) => {
    if (!open) markHelpSeen();
    set({ helpOpen: open });
  },
  setPlacementMode: (active) => set({ placementMode: active }),
  setComparisonMode: (mode) => set({ comparisonMode: mode }),
  setSplitPercent: (pct) => set({ splitPercent: Math.max(5, Math.min(95, pct)) }),
  setBasemapStyle: (style) => set({ basemapStyle: style }),

  flyToPreset: (presetId) => {
    const preset = CAMERA_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    set({
      activeCameraPresetId: presetId,
      cameraRequest: { ...preset, nonce: Date.now() },
    });
  },

  flyToCoords: (lng, lat, zoom = 13.2, pitch = 58) => {
    set({
      cameraRequest: {
        id: 'custom-fly',
        label: 'Custom Focus',
        shortLabel: 'Focus',
        center: [lng, lat],
        zoom,
        pitch,
        bearing: -12,
        nonce: Date.now(),
      },
    });
  },

  setDemGrid: (grid) => set({ demGrid: grid, demStatus: 'ready' }),
  setDemStatus: (status) => set({ demStatus: status }),
  setCoverageResults: ({ after, before, scoresAfter, scoresBefore }) =>
    set((s) => ({
      solverBackend: after.backend,
      lastComputeMs: Math.round(after.computeMs * 10) / 10,
      afterCoverage: after,
      beforeCoverage: before ?? s.beforeCoverage,
      barangayScoresAfter: scoresAfter,
      barangayScoresBefore: scoresBefore ?? s.barangayScoresBefore,
      isSolving: false,
    })),
  setSolving: (solving) => set({ isSolving: solving }),
  setCursorTelemetry: (telemetry) => set({ cursorTelemetry: telemetry }),

  addTower: (lng, lat, groundElevationM) =>
    set((s) => {
      const idx = s.proposedTowers.length + 1;
      const id = `tower-${Date.now().toString(36)}`;
      const band = getBandPreset('lte-b28-700');
      const newTower: ProposedTower = {
        id,
        name: `Proposed Site ${idx}`,
        lng,
        lat,
        groundElevationM: Math.round(groundElevationM),
        heightAglM: 45,
        structureType: 'lattice',
        bandId: band.id,
        frequencyMHz: band.frequencyMHz,
        txPowerDbm: band.defaultTxPowerDbm,
        feederLossDb: band.defaultFeederLossDb,
        mimoGainDb: 3.0,
        rxSensitivityDbm: band.defaultRxSensitivityDbm,
        fadeMarginDb: 10,
        typhoonExposureNote:
          groundElevationM > 120
            ? 'Elevated ridge site: typhoon wind exposure (240 kph lattice spec recommended).'
            : 'Coastal / lowland site: check storm surge elevation & salt-spray galvanizing.',
        sectors: createSectorPreset('macro-3x120', band.defaultGainDbi, `${id}-s`),
        enabled: true,
        show3DLobes: true,
        color: TOWER_COLORS[(idx - 1) % TOWER_COLORS.length],
      };
      return {
        proposedTowers: [...s.proposedTowers, newTower],
        selectedTowerId: id,
        inspectorPanel: 'tower',
        leftPanelOpen: true,
        placementMode: false,
      };
    }),

  updateTower: (id, patch) =>
    set((s) => {
      const nextTowers = s.proposedTowers.map((t) => (t.id === id ? { ...t, ...patch } : t));
      const updated = nextTowers.find((t) => t.id === id);
      // Keep backhaul receiver synced if linked to this tower
      let nextBackhaul = s.backhaul;
      if (updated && s.backhaul.targetTowerId === id) {
        nextBackhaul = {
          ...s.backhaul,
          receiver: {
            ...s.backhaul.receiver,
            name: updated.name,
            lng: updated.lng,
            lat: updated.lat,
            groundElevationM: updated.groundElevationM,
          },
        };
      }
      return { proposedTowers: nextTowers, backhaul: nextBackhaul };
    }),

  moveTower: (id, lng, lat, groundElevationM) => {
    get().updateTower(id, {
      lng,
      lat,
      groundElevationM: Math.round(groundElevationM),
    });
  },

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
      let nextBackhaul = s.backhaul;
      if (s.backhaul.targetTowerId === id) {
        nextBackhaul = fallback
          ? {
              ...s.backhaul,
              targetTowerId: fallback.id,
              receiver: {
                ...s.backhaul.receiver,
                name: fallback.name,
                lng: fallback.lng,
                lat: fallback.lat,
                groundElevationM: fallback.groundElevationM,
              },
            }
          : { ...s.backhaul, targetTowerId: null };
      }
      return {
        proposedTowers: remaining,
        selectedTowerId:
          s.selectedTowerId === id ? (fallback?.id ?? null) : s.selectedTowerId,
        backhaul: nextBackhaul,
      };
    }),

  selectTower: (id) =>
    set((s) => ({
      selectedTowerId: id,
      inspectorPanel: id ? 'tower' : 'none',
      leftPanelOpen: Boolean(id),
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
      const nextSectors = createSectorPreset(preset, band.defaultGainDbi, `${towerId}-p`);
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

  setBackhaul: (patch) =>
    set((s) => {
      const next = { ...s.backhaul, ...patch };
      if (patch.targetTowerId) {
        const t = s.proposedTowers.find((x) => x.id === patch.targetTowerId);
        if (t) {
          next.receiver = {
            ...next.receiver,
            name: t.name,
            lng: t.lng,
            lat: t.lat,
            groundElevationM: t.groundElevationM,
          };
        }
      }
      return { backhaul: next };
    }),

  selectDonorPreset: (presetId) => {
    const preset = DONOR_SITE_PRESETS.find((d) => d.id === presetId);
    if (!preset) return;
    set((s) => ({
      backhaul: {
        ...s.backhaul,
        donor: { ...preset },
      },
    }));
  },

  setBackhaulAnalyses: (primary, hop2) =>
    set({ backhaulAnalysisPrimary: primary, backhaulAnalysisHop2: hop2 }),
}));
