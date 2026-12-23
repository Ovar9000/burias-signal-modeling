import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { BURIAS_BARANGAYS, BURIAS_ISLANDS, POPULATION_CELLS } from '../data/barangays';
import { buildExistingBaselineTowers, existingSiteOf } from '../data/existingTowers';
import { CAMERA_PRESETS } from '../data/presets';
import { BURIAS_CENTER } from '../rf/constants';
import {
  BURIAS_ISLAND_HIRES_BOUNDS,
  BURIAS_REGIONAL_DEM_BOUNDS,
  loadDemGrid,
  sampleDemElevation,
  type DemGrid,
} from '../rf/demLoader';
import { solveFeedNetwork, type LinkCache } from '../rf/feedNetwork';
import { computePopulationServed } from '../rf/servedPopulation';
import {
  combineCoverageList,
  getSignalResolutionProfile,
  renderRsrpToDataUrl,
  sharedGpuSolver,
  SolveCancelledError,
  type CoverageResult,
} from '../rf/gpuSolver';
import {
  loadInitialRfSnapshot,
  type DecodedInitialRfSnapshot,
} from '../rf/initialRfLoader';
import {
  transientDragState,
  useSimStore,
} from '../store/useSimStore';
import type { ExistingTowerFeature, ProposedTower, RFEnvironmentConfig } from '../types/rf';
import { GpuTerrainRenderer } from './gpuTerrainRenderer';
import {
  buildTerrainField,
  buildTopographicContours,
  renderSignalTint,
  renderTerrainBase,
  renderTerrainShading,
  type TerrainField,
  type TerrainLook,
} from './terrainVisuals';
import type { ThreeTowerLayer } from './ThreeTowerLayer';
import { loadBarangayOutlines } from '../data/barangayAt';
import { attachHoldToMove, horizonRow, keepMiddleSteady } from './touchControls';
import { skyFor, WEATHER_LOOKS } from './weather/weatherLook';
import type { WeatherScene } from './weather/weatherScene';
import { applyPixelRatio, applyTerrain, shrinkDemForDrawing, TERRAIN_SOURCE_ID } from './mapQuality';
import { attachEnhancedMapControls, type CameraControlHandle } from './mapControls';
import { MapUnavailable } from '../components/MapUnavailable';
import { aimAt, clearView, type ClearView } from '../ui/phoneLayout';
import { FrameGovernor, pixelRatioFor } from '../perf/quality';
import { useQualityStore } from '../perf/useQualityStore';
import { CameraControlDock } from '../components/CameraControlDock';
import { shortTowerName } from '../ui/feedText';
import { colorForCoveragePct } from '../ui/signalLevels';

declare global {
  interface Window {
    __captureBuriasMapPng?: () => Promise<string | null>;
    __BURIAS_MARK__?: (name: string) => void;
    /** Only with ?capture in the address: what scripts/build_first_look.mjs takes its pictures from */
    __BURIAS_CAPTURE__?: { map: maplibregl.Map; ground: () => HTMLCanvasElement[] };
    __BURIAS_BOOT__?: {
      visualDem?: Promise<DemGrid | null>;
      initialRf?: Promise<DecodedInitialRfSnapshot | null>;
      decodeBdem?: (url: string) => Promise<DemGrid | null>;
    };
  }
}

let protocolRegistered = false;

/** Tile ranges present in public/data/dem-pack/manifest.json so we skip futile local 404s. */
const LOCAL_DEM_ZONES: ReadonlyArray<{
  z: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}> = [
  { z: 10, xMin: 860, xMax: 863, yMin: 472, yMax: 475 },
  { z: 11, xMin: 1721, xMax: 1725, yMin: 946, yMax: 950 },
  { z: 12, xMin: 3443, xMax: 3451, yMin: 1892, yMax: 1901 },
  { z: 13, xMin: 6892, xMax: 6901, yMin: 3792, yMax: 3801 },
];

function isInLocalDemPack(rel: string): boolean {
  const m = /^(\d+)\/(\d+)\/(\d+)\.png$/.exec(rel);
  if (!m) return false;
  const z = Number(m[1]);
  const x = Number(m[2]);
  const y = Number(m[3]);
  for (const zone of LOCAL_DEM_ZONES) {
    if (zone.z === z && x >= zone.xMin && x <= zone.xMax && y >= zone.yMin && y <= zone.yMax) {
      return true;
    }
  }
  return false;
}

const terrariumTileCache = new Map<string, Promise<ArrayBuffer>>();
let emptyTerrariumPngPromise: Promise<ArrayBuffer> | null = null;

function getEmptyTerrariumPng(): Promise<ArrayBuffer> {
  if (!emptyTerrariumPngPromise) {
    emptyTerrariumPngPromise = new Promise<ArrayBuffer>((resolve) => {
      const canvas = document.createElement('canvas');
      // Same size as real tiles: MapLibre refuses to join the edges of tiles that differ in size
      canvas.width = 256;
      canvas.height = 256;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = 'rgb(128,0,0)';
      ctx.fillRect(0, 0, 256, 256);
      canvas.toBlob(async (blob) => {
        resolve(blob ? await blob.arrayBuffer() : new ArrayBuffer(0));
      }, 'image/png');
    });
  }
  return emptyTerrariumPngPromise;
}

/**
 * Register a hybrid MapLibre tile protocol that serves pre-cached local AWS Terrarium
 * DEM PNG tiles from `/data/dem-pack/{z}/{x}/{y}.png` first (offline LGU demo ready),
 * deduplicating concurrent/repeated requests between `terrarium-dem` and `terrarium-hillshade`,
 * and falling back to AWS S3 with a timeout for tiles outside the local pack.
 */
function ensureTerrariumProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;
  maplibregl.setWorkerUrl(maplibreWorkerUrl);

  maplibregl.addProtocol('terrarium-hybrid', async (params) => {
    const rel = params.url.replace('terrarium-hybrid://', '');
    let bufPromise = terrariumTileCache.get(rel);
    if (!bufPromise) {
      bufPromise = (async (): Promise<ArrayBuffer> => {
        if (isInLocalDemPack(rel)) {
          try {
            const localResp = await fetch(`/data/dem-pack/${rel}`);
            if (localResp.ok) {
              const ct = localResp.headers.get('content-type') ?? '';
              if (ct.includes('image')) {
                return await localResp.arrayBuffer();
              }
            }
          } catch {
            // Fall through to AWS live
          }
        }
        try {
          const ac = new AbortController();
          const timer = window.setTimeout(() => ac.abort(), 3000);
          try {
            const awsResp = await fetch(
              `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${rel}`,
              { signal: ac.signal }
            );
            if (awsResp.ok) {
              return await awsResp.arrayBuffer();
            }
          } finally {
            window.clearTimeout(timer);
          }
        } catch {
          // Offline/timeout fallback outside pre-cached region
        }
        return getEmptyTerrariumPng();
      })();
      terrariumTileCache.set(rel, bufPromise);
    }
    const buf = await bufPromise;
    // Clone ArrayBuffer so MapLibre can transfer it to its Web Worker without detaching our cache
    return { data: buf.slice(0) };
  });
}

/** The newest picture asked for on each map layer. */
const latestPicture = new Map<string, unknown>();

/**
 * Same as upsertCanvasLayer, for a picture that still has to be unpacked. MapLibre can do that too, but
 * on a slow device its unpacking may finish after a newer picture was put up, and then replace it.
 */
async function upsertUrlLayer(
  map: maplibregl.Map,
  srcId: string,
  layerId: string,
  url: string,
  beforeId: () => string | undefined,
  opacity = 1
): Promise<void> {
  const image = new Image();
  latestPicture.set(srcId, image);
  image.src = url;
  await image.decode();
  if (latestPicture.get(srcId) !== image || !map.style) return;
  upsertCanvasLayer(map, srcId, layerId, image, beforeId(), opacity);
}

/**
 * Push an updated HTMLCanvasElement into a MapLibre ImageSource using v6's native
 * `updateImage({ image })` fast path: zero PNG encode/decode AND fires MapSourceDataEvent
 * so MapLibre's 3D Terrain RTT drape cache invalidates immediately.
 */
function upsertCanvasLayer(
  map: maplibregl.Map,
  srcId: string,
  layerId: string,
  canvas: HTMLCanvasElement | HTMLImageElement,
  beforeId: string | undefined,
  opacity = 1
): void {
  latestPicture.set(srcId, canvas);
  let src = map.getSource(srcId) as maplibregl.ImageSource | undefined;
  if (!src) {
    map.addSource(srcId, {
      type: 'image',
      coordinates: RF_IMAGE_COORDS,
    } as maplibregl.ImageSourceSpecification);
    src = map.getSource(srcId) as maplibregl.ImageSource;
    map.addLayer(
      {
        id: layerId,
        type: 'raster',
        source: srcId,
        paint: {
          'raster-opacity': opacity,
          'raster-fade-duration': 0,
          'raster-resampling': 'linear',
        },
      },
      beforeId && map.getLayer(beforeId) ? beforeId : undefined
    );
  } else if (map.getLayer(layerId)) {
    map.setLayoutProperty(layerId, 'visibility', 'visible');
    map.setPaintProperty(layerId, 'raster-opacity', opacity);
  }
  src.updateImage({ image: canvas, coordinates: RF_IMAGE_COORDS });
  map.triggerRepaint();
}

function buildCirclePolygon(
  centerLng: number,
  centerLat: number,
  radiusKm: number,
  steps = 96
): [number, number][] {
  const coords: [number, number][] = [];
  const dLat = radiusKm / 110.54;
  const dLng = radiusKm / (111.32 * Math.cos((centerLat * Math.PI) / 180));
  for (let i = 0; i <= steps; i++) {
    const ang = (i / steps) * Math.PI * 2;
    coords.push([centerLng + Math.cos(ang) * dLng, centerLat + Math.sin(ang) * dLat]);
  }
  return coords;
}

function buildDistanceRingsGeoJson(): GeoJSON.FeatureCollection {
  const ringsKm = [25, 50, 100, 300];
  const features: GeoJSON.Feature[] = [];
  for (const r of ringsKm) {
    const line = buildCirclePolygon(BURIAS_CENTER.lng, BURIAS_CENTER.lat, r);
    features.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: line },
      properties: { radiusKm: r, label: `${r} km` },
    });
    // Place north label anchor
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [BURIAS_CENTER.lng, BURIAS_CENTER.lat + r / 110.54],
      },
      properties: { radiusKm: r, label: `${r} km`, isLabel: true },
    });
  }
  return { type: 'FeatureCollection', features };
}

/** Stable signature of RF physics inputs (ignores display-only flags & cached groundElevationM). */
function buildRfSolveSignature(towers: ProposedTower[], env: RFEnvironmentConfig): string {
  return JSON.stringify([
    towers.map((t) => [
      t.id,
      t.lng,
      t.lat,
      t.heightAglM,
      t.bandId,
      t.frequencyMHz,
      t.txPowerDbm,
      t.feederLossDb,
      t.fadeMarginDb,
      t.enabled,
      t.sectors,
    ]),
    env.model,
    env.rainCondition,
    env.customRainRateMmHr,
    env.foliagePreset,
    env.overWaterBonus,
    env.diffractionEnabled,
    env.combineMode,
    env.rxHeightAglM,
    env.earthKFactor,
    env.coverageRadiusKm,
    env.signalResolution ?? 'high',
  ]);
}

/** Map style -> terrain look used by the draped terrain, signal and shading rasters. */
function lookForBasemap(style: string): TerrainLook {
  return style === 'satellite' ? 'satellite' : style === 'dark-topo' ? 'night' : 'terrain';
}

/** Detailed elevation grid used only for drawing (~24 m per pixel over the coverage area). */
const VISUAL_DEM_SIZE = { width: 2600, height: 2150 };

const RF_COVERAGE_BOUNDS = {
  minLng: 122.74,
  minLat: 12.82,
  maxLng: 123.32,
  maxLat: 13.30,
};

const RF_IMAGE_COORDS: [[number, number], [number, number], [number, number], [number, number]] = [
  [RF_COVERAGE_BOUNDS.minLng, RF_COVERAGE_BOUNDS.maxLat],
  [RF_COVERAGE_BOUNDS.maxLng, RF_COVERAGE_BOUNDS.maxLat],
  [RF_COVERAGE_BOUNDS.maxLng, RF_COVERAGE_BOUNDS.minLat],
  [RF_COVERAGE_BOUNDS.minLng, RF_COVERAGE_BOUNDS.minLat],
];

/** The island as it looks at first: ground, signal colours and shading painted into one small picture. */
const FIRST_LOOK_URL = '/data/first-look.webp';

const OVERLAY_URLS = {
  'burias-contours': '/data/burias-contours.json',
  'burias-barangays': '/data/burias-barangays.geojson',
  'burias-roads': '/data/burias-roads.geojson',
} as const;

/** What has to outlive the map itself when it is rebuilt after a graphics reset. */
const keepAcrossRebuild: {
  camera: { center: [number, number]; zoom: number; pitch: number; bearing: number } | null;
  /** Inputs behind the coverage now in the store, so an unchanged map is not worked out twice. */
  coverageSignature: string | null;
} = { camera: null, coverageSignature: null };

/** The picture is only true for the view people start with. */
function isStartingLook(): boolean {
  const st = useSimStore.getState();
  const start = useSimStore.getInitialState();
  return (
    st.basemapStyle === start.basemapStyle &&
    st.uiTheme === start.uiTheme &&
    st.comparisonMode === start.comparisonMode &&
    st.rfEnv.dramaticRelief === start.rfEnv.dramaticRelief &&
    st.rfEnv.heatmapOpacity === start.rfEnv.heatmapOpacity &&
    // Not the towers themselves: loading the elevation data corrects their ground height a little
    buildRfSolveSignature(st.proposedTowers, st.rfEnv) === buildRfSolveSignature(start.proposedTowers, start.rfEnv)
  );
}

/** The signal colors make way for the satellite picture while a tower is set down exactly. */
const signalOpacity = (s: { rfEnv: { heatmapOpacity: number }; preciseTowerId: string | null }) =>
  s.preciseTowerId ? Math.min(0.2, s.rfEnv.heatmapOpacity) : s.rfEnv.heatmapOpacity;

/** Close enough for a fingertip to cover only some twenty meters of ground. */
const PRECISE_ZOOM = 15.4;

/** On a phone: the part of the map an open panel leaves in view, and how far off the middle to aim for it. */
function besidePanel(map: maplibregl.Map, pitchDeg: number): { view: ClearView; aim: [number, number] } | null {
  const { inspectorPanel, backhaulOpen } = useSimStore.getState();
  const panelWidth = backhaulOpen ? 408 : inspectorPanel !== 'none' ? 312 : 0;
  const { clientWidth: w, clientHeight: h } = map.getContainer();
  const view = clearView(w, h, panelWidth);
  if (!view) return null;
  if (panelWidth === 0) return { view, aim: [0, 0] };
  return { view, aim: aimAt(view, w, h, horizonRow(pitchDeg, map.getVerticalFieldOfView(), h)) };
}

/** Take away the still picture index.html shows while the map loads. */
function dismissPoster(): void {
  document.getElementById('poster')?.classList.add('is-done');
}

/** Keeps a map error from blanking the whole page: the map is rebuilt and everything else stays up. */
class MapErrorBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    console.warn('The map stopped:', error);
    this.props.onError();
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/**
 * The map, rebuilt from scratch when the graphics chip resets. That happens on older laptops when a
 * driver runs out of memory or time, and MapLibre cannot bring back our own layers by itself.
 */
export function MapViewport() {
  const supported = useQualityStore((s) => s.supported);
  const [build, setBuild] = useState(0);
  const [restarting, setRestarting] = useState(false);
  const [gaveUp, setGaveUp] = useState(false);
  const failuresRef = useRef<number[]>([]);
  const restartTimerRef = useRef<number | null>(null);

  const onMapFailed = useCallback(() => {
    if (restartTimerRef.current !== null) return;
    const now = Date.now();
    failuresRef.current = [...failuresRef.current.filter((t) => now - t < 90_000), now];
    if (failuresRef.current.length > 3) {
      setGaveUp(true);
      return;
    }
    setRestarting(true);
    // The browser needs a moment before it hands out a working surface again
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = null;
      useQualityStore.getState().stepDown();
      setBuild((n) => n + 1);
      setRestarting(false);
    }, 350);
  }, []);

  if (!supported || gaveUp) return <MapUnavailable stopped={supported} />;
  if (restarting) return null;
  return (
    <MapErrorBoundary key={build} onError={onMapFailed}>
      <MapCanvas onFailed={onMapFailed} />
    </MapErrorBoundary>
  );
}

function MapCanvas({ onFailed }: { onFailed: () => void }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const controlsRef = useRef<CameraControlHandle | null>(null);
  const compassNeedleRef = useRef<SVGSVGElement | null>(null);
  const tiltBadgeRef = useRef<HTMLSpanElement | null>(null);
  const threeLayerRef = useRef<ThreeTowerLayer | null>(null);
  const weatherRef = useRef<WeatherScene | null>(null);
  const towerMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const barangayMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const feedMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const linkCacheRef = useRef<LinkCache>(new Map());
  const solveTimerRef = useRef<number | null>(null);
  const refineTimerRef = useRef<number | null>(null);
  const solveSeqRef = useRef(0);
  const mapLoadedRef = useRef(false);
  const [mapLoaded, setMapLoaded] = useState(false);
  const gpuTerrainRef = useRef<GpuTerrainRenderer | null>(null);
  const terrainFieldRef = useRef<TerrainField | null>(null);
  const visualDemRef = useRef<DemGrid | null>(null);
  const [visualDemVersion, setVisualDemVersion] = useState(0);
  const [contoursMissing, setContoursMissing] = useState(false);
  const [terrainFieldVersion, setTerrainFieldVersion] = useState(0);
  const declutterFnRef = useRef<(() => void) | null>(null);
  const beforeCacheRef = useRef<{ layers: CoverageResult[]; result: CoverageResult } | null>(null);
  const hasSolvedOnceRef = useRef(false);
  const initialRfSigRef = useRef<string | null>(null);
  const startSecondaryLoadsRef = useRef<(() => void) | null>(null);
  const drawnDivisorRef = useRef<1 | 2 | null>(null);
  /** When the frame governor may start judging speed: loading is always choppy. */
  const settledAtRef = useRef(Infinity);
  /** True once something real is on screen, so heavier work no longer delays it. */
  const [firstLook, setFirstLook] = useState(false);
  const [threeVersion, setThreeVersion] = useState(0);
  const profile = useQualityStore((s) => s.profile);
  // Fast devices do everything at once; the others show the first picture before the heavy work
  const [allAtOnce] = useState(() => profile.tier === 'high');
  const mayWork = allAtOnce || firstLook;

  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const selectedTowerId = useSimStore((s) => s.selectedTowerId);
  const inspectorPanel = useSimStore((s) => s.inspectorPanel);
  const preciseTowerId = useSimStore((s) => s.preciseTowerId);
  const highlightedBarangayId = useSimStore((s) => s.highlightedBarangayId);
  const rfEnv = useSimStore((s) => s.rfEnv);
  const demGrid = useSimStore((s) => s.demGrid);
  const existingTowers = useSimStore((s) => s.existingTowers);
  const importedTowers = useSimStore((s) => s.importedTowers);
  const existingFilters = useSimStore((s) => s.existingFilters);
  const feedSettings = useSimStore((s) => s.feedSettings);
  const feedNetwork = useSimStore((s) => s.feedNetwork);
  const selectedHopId = useSimStore((s) => s.selectedHopId);
  const showFeedLinks = useSimStore((s) => s.showFeedLinks);
  const showWeather = useSimStore((s) => s.showWeather);
  const fitRequest = useSimStore((s) => s.fitRequest);
  const backhaulOpen = useSimStore((s) => s.backhaulOpen);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const basemapStyle = useSimStore((s) => s.basemapStyle);
  const uiTheme = useSimStore((s) => s.uiTheme);
  // A night chart stays dark, whichever theme the panels use
  const mapTheme = basemapStyle === 'dark-topo' ? 'dark' : uiTheme;
  const cameraRequest = useSimStore((s) => s.cameraRequest);
  const placementMode = useSimStore((s) => s.placementMode);
  const afterCoverage = useSimStore((s) => s.afterCoverage);
  const beforeCoverage = useSimStore((s) => s.beforeCoverage);
  const populationServed = useSimStore((s) => s.populationServed);

  // 1. Load the ready-made elevation and signal data (index.html already started fetching both)
  useEffect(() => {
    let cancelled = false;
    useSimStore.getState().setDemStatus('loading');
    const mountRfSig = buildRfSolveSignature(
      useSimStore.getState().proposedTowers,
      useSimStore.getState().rfEnv
    );
    // Only once: after a rebuild the store already holds the coverage, perhaps for edited towers
    const rebuilt = useSimStore.getState().afterCoverage !== null;
    if (rebuilt) {
      hasSolvedOnceRef.current = true;
      if (keepAcrossRebuild.coverageSignature === mountRfSig) initialRfSigRef.current = mountRfSig;
    }
    sharedGpuSolver.setGentle(!allAtOnce);

    if (allAtOnce) {
      // Build the painter's programs in the background while the data is still on its way
      gpuTerrainRef.current ??= GpuTerrainRenderer.create();
      void import('./ThreeTowerLayer');
    }

    // Critical path A: pre-baked 1024^2 High-Res RF snapshot + exact PopulationServed (zero cold GPU RF stalls)
    loadInitialRfSnapshot()
      .then((snap) => {
        if (cancelled || !snap || rebuilt) return;
        const st = useSimStore.getState();
        const curSig = buildRfSolveSignature(st.proposedTowers, st.rfEnv);
        // Only apply snapshot if the user hasn't already changed towers/settings or run a live solve
        if (hasSolvedOnceRef.current || curSig !== mountRfSig) return;

        const proposedSectorCount = st.proposedTowers.reduce(
          (acc, t) => acc + (t.enabled ? t.sectors.filter((s) => s.enabled).length : 0),
          0
        );
        const beforeRes: CoverageResult = {
          backend: 'webgl2',
          width: snap.width,
          height: snap.height,
          bounds: snap.bounds,
          rsrpGrid: snap.beforeGrid,
          imageDataUrl: '',
          computeMs: 0,
          sectorCount: 12,
          landMask: new Uint8Array(0),
        };
        const afterRes: CoverageResult = {
          backend: 'webgl2',
          width: snap.width,
          height: snap.height,
          bounds: snap.bounds,
          rsrpGrid: snap.afterGrid,
          imageDataUrl: '',
          computeMs: 0,
          sectorCount: 12 + proposedSectorCount,
          landMask: new Uint8Array(0),
        };
        initialRfSigRef.current = curSig;
        keepAcrossRebuild.coverageSignature = curSig;
        hasSolvedOnceRef.current = true;
        st.setCoverageResults({ after: afterRes, before: beforeRes, served: snap.served });
        window.__BURIAS_MARK__?.('rfSolved');
        if (mapRef.current && mapLoadedRef.current) {
          const cur = useSimStore.getState();
          updateHeatmapSource(
            mapRef.current,
            beforeRes,
            afterRes,
            cur.comparisonMode,
            cur.rfEnv.heatmapOpacity
          );
        }
      })
      .catch(() => {
        // Automatic fallback to live GPU solver once DEM loads
      });

    // Secondary regional assets (mainland backhaul DEM + 300km MCC515 crowd dataset): right after the
    // visual DEM on fast devices, elsewhere once the detailed ground is on the map, so they never
    // compete with what people are waiting to see.
    let secondaryStarted = false;
    const startSecondaryLoads = () => {
      if (cancelled || secondaryStarted) return;
      secondaryStarted = true;

      loadDemGrid(BURIAS_REGIONAL_DEM_BOUNDS, 2048, 2048, 12, {
        bounds: BURIAS_ISLAND_HIRES_BOUNDS,
        zoom: 13,
      })
        .then((grid) => {
          if (cancelled) return;
          window.__BURIAS_MARK__?.('regionalDemReady');
          useSimStore.setState({ demGrid: grid, demStatus: 'ready' });
        })
        .catch(() => {
          if (!cancelled && !visualDemRef.current) useSimStore.getState().setDemStatus('error');
        });

      fetch('/data/regional-towers.geojson')
        .then((r) => r.json())
        .then((fc: { metadata: { snapshotDate: string }; features: GeoJSON.Feature<GeoJSON.Point>[] }) => {
          if (cancelled) return;
          const list = fc.features.map(
            (f) =>
              ({
                ...f.properties,
                lng: f.geometry.coordinates[0],
                lat: f.geometry.coordinates[1],
              }) as ExistingTowerFeature
          );
          useSimStore.getState().setExistingTowers(list, { snapshotDate: fc.metadata.snapshotDate });
        })
        .catch((err) => console.warn('Failed to load the regional towers:', err));
    };

    startSecondaryLoadsRef.current = startSecondaryLoads;

    // Critical path B: 24 m visual DEM (pre-decoded in early-boot worker from <head>)
    loadDemGrid(RF_COVERAGE_BOUNDS, VISUAL_DEM_SIZE.width, VISUAL_DEM_SIZE.height, 12, {
      bounds: BURIAS_ISLAND_HIRES_BOUNDS,
      zoom: 13,
    })
      .then((vDem) => {
        if (cancelled) return;
        window.__BURIAS_MARK__?.('visualDemReady');
        visualDemRef.current = vDem;
        threeLayerRef.current?.setOceanCoastline(vDem);

        // Snap proposed tower ground elevations immediately against the higher-res 24 m visual DEM
        const st = useSimStore.getState();
        let towersChanged = false;
        const snappedTowers = st.proposedTowers.map((t) => {
          const elev = Math.round(sampleDemElevation(vDem, t.lng, t.lat));
          if (Math.abs(elev - t.groundElevationM) > 1) {
            towersChanged = true;
            return { ...t, groundElevationM: elev };
          }
          return t;
        });
        if (towersChanged) {
          useSimStore.setState({ proposedTowers: snappedTowers });
        }

        setVisualDemVersion((v) => v + 1);
        if (allAtOnce) startSecondaryLoads();
      })
      .catch((err) => {
        console.warn('Failed to load visual DEM:', err);
        startSecondaryLoads();
      });

    return () => {
      cancelled = true;
    };
  }, [allAtOnce]);

  // 2. Initialize MapLibre GL JS v6 3D terrain + Three.js Custom Layer
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    ensureTerrariumProtocol();

    const container = containerRef.current;
    const initCam = keepAcrossRebuild.camera ?? CAMERA_PRESETS[0];
    const { profile: startProfile } = useQualityStore.getState();
    const lean = startProfile.tier === 'low' || startProfile.tier === 'floor';
    const showFirstLook = useSimStore.getState().afterCoverage === null && isStartingLook();
    const options: maplibregl.MapOptions = {
      container,
      pixelRatio: pixelRatioFor(
        startProfile,
        window.devicePixelRatio,
        container.clientWidth,
        container.clientHeight
      ),
      // Tiles that fade in keep the whole map redrawing while they do
      fadeDuration: lean ? 0 : 300,
      center: initCam.center,
      zoom: initCam.zoom,
      pitch: initCam.pitch,
      bearing: initCam.bearing,
      minZoom: 7.4,
      maxZoom: 17.6,
      maxPitch: 85,
      maxBounds: [
        [121.2, 11.4],
        [125.0, 14.9],
      ],
      bearingSnap: 0,
      pitchWithRotate: true,
      boxZoom: false,
      keyboard: false,
      // The studio credit sits with the data credits, behind the same (i) button.
      attributionControl: {
        compact: true,
        customAttribution: '<a href="https://masba.tech" target="_blank" rel="noopener">Made by masba.tech</a>',
      },
      canvasContextAttributes: {
        antialias: startProfile.antialias,
        preserveDrawingBuffer: false,
      },
      style: {
        version: 8,
        glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
        sources: {
          'carto-dark': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 16,
            attribution: 'Esri Dark Gray Canvas · AWS Terrarium DEM · © OpenStreetMap contributors · NAMRIA/PSA',
          },
          'esri-satellite': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 17,
            attribution: 'Esri World Imagery · AWS Terrarium DEM · © OpenStreetMap contributors · NAMRIA/PSA',
          },
          'terrarium-dem': {
            type: 'raster-dem',
            tiles: ['terrarium-hybrid://{z}/{x}/{y}.png'],
            encoding: 'terrarium',
            tileSize: 256,
            maxzoom: 13,
          },
          'terrarium-hillshade': {
            type: 'raster-dem',
            tiles: ['terrarium-hybrid://{z}/{x}/{y}.png'],
            encoding: 'terrarium',
            tileSize: 256,
            maxzoom: 13,
          },
          'burias-contours': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          },
          'burias-barangays': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          },
          'burias-roads': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
          },
          ...(showFirstLook
            ? {
                'first-look': {
                  type: 'image' as const,
                  url: FIRST_LOOK_URL,
                  coordinates: RF_IMAGE_COORDS,
                },
              }
            : {}),
          'distance-rings': {
            type: 'geojson',
            data: buildDistanceRingsGeoJson(),
          },
          'existing-towers': {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
            cluster: true,
            clusterMaxZoom: 9,
            clusterRadius: 42,
          },
        },
        layers: [
          {
            id: 'ocean-bg',
            type: 'background',
            paint: { 'background-color': '#071018' },
          },
          {
            id: 'dark-topo-layer',
            type: 'raster',
            source: 'carto-dark',
            layout: { visibility: 'none' },
            paint: {
              'raster-fade-duration': lean ? 0 : 300,
              'raster-brightness-max': 0.78,
              'raster-contrast': 0.22,
              'raster-saturation': -0.2,
            },
          },
          {
            id: 'satellite-layer',
            type: 'raster',
            source: 'esri-satellite',
            layout: { visibility: 'visible' },
            paint: {
              'raster-fade-duration': lean ? 0 : 300,
              'raster-brightness-max': 0.5,
              'raster-saturation': -0.35,
              'raster-contrast': 0,
            },
          },
          {
            id: 'terrain-hillshade',
            type: 'hillshade',
            source: 'terrarium-hillshade',
            paint: {
              'hillshade-exaggeration': 0.2,
              'hillshade-shadow-color': '#040a10',
              'hillshade-highlight-color': '#9fb4c2',
              'hillshade-accent-color': '#132636',
            },
          },
          ...(showFirstLook
            ? [
                {
                  id: 'first-look-layer',
                  type: 'raster' as const,
                  source: 'first-look',
                  paint: { 'raster-fade-duration': 0 },
                },
              ]
            : []),
          {
            id: 'distance-rings-line',
            type: 'line',
            source: 'distance-rings',
            filter: ['!=', ['get', 'isLabel'], true],
            paint: {
              'line-color': 'rgba(130, 195, 224, 0.18)',
              'line-width': 1,
              'line-dasharray': [4, 6],
            },
          },
          {
            id: 'burias-coastline-line',
            type: 'line',
            source: 'burias-contours',
            filter: ['==', ['get', 'kind'], 'coast'],
            paint: {
              'line-color': 'rgba(130, 224, 248, 0.85)',
              'line-width': 1.75,
            },
          },
          {
            id: 'burias-contours-minor',
            type: 'line',
            source: 'burias-contours',
            minzoom: 10.2,
            filter: ['==', ['get', 'kind'], 'minor'],
            paint: {
              'line-color': 'rgba(226, 240, 250, 0.30)',
              'line-width': 0.8,
            },
          },
          {
            id: 'burias-contours-major',
            type: 'line',
            source: 'burias-contours',
            minzoom: 9.4,
            filter: ['==', ['get', 'kind'], 'major'],
            paint: {
              'line-color': 'rgba(242, 206, 126, 0.72)',
              'line-width': 1.4,
            },
          },
          // Indicative NAMRIA/PSA Barangay & Municipal Boundaries (44 barangays of San Pascual & Claveria)
          {
            id: 'burias-barangay-highlight-fill',
            type: 'fill',
            source: 'burias-barangays',
            filter: ['all', ['==', ['get', 'kind'], 'barangay'], ['==', ['get', 'id'], '']],
            paint: {
              'fill-color': '#ecc058',
              'fill-opacity': 0.16,
            },
          },
          {
            id: 'burias-barangay-outer-line',
            type: 'line',
            source: 'burias-barangays',
            minzoom: 8.8,
            filter: ['==', ['get', 'kind'], 'barangay'],
            paint: {
              'line-color': 'rgba(255, 255, 255, 0.24)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.6, 13, 1.15, 16, 1.6],
            },
          },
          {
            id: 'burias-barangay-seam-casing',
            type: 'line',
            source: 'burias-barangays',
            minzoom: 8.5,
            filter: ['==', ['get', 'kind'], 'barangay-seam'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(6, 14, 22, 0.72)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2.6, 12, 3.6, 15, 4.8],
            },
          },
          {
            id: 'burias-barangay-seam-line',
            type: 'line',
            source: 'burias-barangays',
            minzoom: 8.5,
            filter: ['==', ['get', 'kind'], 'barangay-seam'],
            layout: {
              'line-cap': 'butt',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(252, 250, 240, 0.92)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.1, 12, 1.65, 15, 2.3],
              'line-dasharray': [5, 3],
            },
          },
          {
            id: 'burias-municipality-casing',
            type: 'line',
            source: 'burias-barangays',
            minzoom: 8.0,
            filter: ['==', ['get', 'kind'], 'municipality-divider'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(6, 14, 22, 0.85)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 8.5, 3.8, 12, 5.2, 15, 6.4],
            },
          },
          {
            id: 'burias-municipality-line',
            type: 'line',
            source: 'burias-barangays',
            minzoom: 8.0,
            filter: ['==', ['get', 'kind'], 'municipality-divider'],
            layout: {
              'line-cap': 'butt',
              'line-join': 'round',
            },
            paint: {
              'line-color': '#f5cc6a',
              'line-width': ['interpolate', ['linear'], ['zoom'], 8.5, 1.9, 12, 2.7, 15, 3.4],
              'line-dasharray': [8, 3, 2, 3],
            },
          },
          {
            id: 'burias-barangay-highlight-casing',
            type: 'line',
            source: 'burias-barangays',
            filter: ['all', ['==', ['get', 'kind'], 'barangay'], ['==', ['get', 'id'], '']],
            layout: {
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(255, 255, 255, 0.9)',
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 4.2, 13, 5.6, 16, 6.8],
            },
          },
          {
            id: 'burias-barangay-highlight-line',
            type: 'line',
            source: 'burias-barangays',
            filter: ['all', ['==', ['get', 'kind'], 'barangay'], ['==', ['get', 'id'], '']],
            layout: {
              'line-join': 'round',
            },
            paint: {
              'line-color': '#f5cc6a',
              'line-width': ['interpolate', ['linear'], ['zoom'], 9, 2.2, 13, 3.2, 16, 4.0],
            },
          },
          // Real OpenStreetMap Road Network (rural tracks, local town streets, inter-barangay collectors & highways)
          {
            id: 'burias-tracks-casing',
            type: 'line',
            source: 'burias-roads',
            minzoom: 11.3,
            filter: ['==', ['get', 'class'], 'track'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(10, 18, 26, 0.52)',
              'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 11.3, 1.4, 14, 2.6, 16, 4.0],
            },
          },
          {
            id: 'burias-tracks-line',
            type: 'line',
            source: 'burias-roads',
            minzoom: 11.3,
            filter: ['==', ['get', 'class'], 'track'],
            layout: {
              'line-cap': 'butt',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(232, 218, 192, 0.82)',
              'line-width': ['interpolate', ['exponential', 1.4], ['zoom'], 11.3, 0.7, 14, 1.35, 16, 2.1],
              'line-dasharray': [2.4, 2.0],
            },
          },
          {
            id: 'burias-roads-local-casing',
            type: 'line',
            source: 'burias-roads',
            minzoom: 10.6,
            filter: ['==', ['get', 'class'], 'local'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(10, 18, 28, 0.72)',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 10.6, 1.7, 13, 3.2, 16, 6.2],
            },
          },
          {
            id: 'burias-roads-local-line',
            type: 'line',
            source: 'burias-roads',
            minzoom: 10.6,
            filter: ['==', ['get', 'class'], 'local'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': '#e8eff5',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 10.6, 0.85, 13, 1.75, 16, 3.8],
            },
          },
          {
            id: 'burias-roads-collector-casing',
            type: 'line',
            source: 'burias-roads',
            minzoom: 9.0,
            filter: ['==', ['get', 'class'], 'collector'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(9, 16, 24, 0.82)',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 9, 2.1, 12, 3.7, 15, 6.2],
            },
          },
          {
            id: 'burias-roads-collector-line',
            type: 'line',
            source: 'burias-roads',
            minzoom: 9.0,
            filter: ['==', ['get', 'class'], 'collector'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': '#f9f2df',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 9, 1.0, 12, 2.1, 15, 3.8],
            },
          },
          {
            id: 'burias-roads-arterial-casing',
            type: 'line',
            source: 'burias-roads',
            minzoom: 8.4,
            filter: ['==', ['get', 'class'], 'arterial'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': 'rgba(9, 16, 24, 0.88)',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 8.4, 2.6, 12, 4.6, 15, 7.6],
            },
          },
          {
            id: 'burias-roads-arterial-line',
            type: 'line',
            source: 'burias-roads',
            minzoom: 8.4,
            filter: ['==', ['get', 'class'], 'arterial'],
            layout: {
              'line-cap': 'round',
              'line-join': 'round',
            },
            paint: {
              'line-color': '#fde293',
              'line-width': ['interpolate', ['exponential', 1.45], ['zoom'], 8.4, 1.35, 12, 2.7, 15, 4.8],
            },
          },
          // Labels come after every ground layer: one in between makes MapLibre paint the ground in two
          // separate passes, which doubles the work and the memory of the 3D terrain
          {
            id: 'distance-rings-label',
            type: 'symbol',
            source: 'distance-rings',
            filter: ['==', ['get', 'isLabel'], true],
            layout: {
              'text-field': ['get', 'label'],
              'text-size': 10.5,
              'text-anchor': 'bottom',
              'text-offset': [0, -0.4],
            },
            paint: {
              'text-color': '#9bb8cc',
              'text-halo-color': '#071018',
              'text-halo-width': 1.5,
            },
          },
          {
            id: 'burias-road-labels',
            type: 'symbol',
            source: 'burias-roads',
            minzoom: 12.2,
            filter: ['has', 'name'],
            layout: {
              'symbol-placement': 'line',
              'symbol-spacing': 320,
              'text-field': ['get', 'name'],
              'text-size': ['interpolate', ['linear'], ['zoom'], 12.2, 9.5, 15, 11.5],
              'text-max-angle': 32,
              'text-padding': 4,
            },
            paint: {
              'text-color': '#f8fafc',
              'text-halo-color': '#09131d',
              'text-halo-width': 1.6,
            },
          },
          {
            id: 'burias-peak-labels',
            type: 'symbol',
            source: 'burias-contours',
            minzoom: 10.6,
            filter: ['==', ['get', 'kind'], 'peak-label'],
            layout: {
              'text-field': ['get', 'label'],
              'text-size': 10,
              'text-anchor': 'bottom',
              'text-offset': [0, -0.35],
              'text-allow-overlap': false,
            },
            paint: {
              'text-color': '#f5d990',
              'text-halo-color': '#071018',
              'text-halo-width': 1.5,
            },
          },
          // Existing towers standing close together share one circle with their number
          {
            id: 'existing-clusters',
            type: 'circle',
            source: 'existing-towers',
            filter: ['has', 'point_count'],
            paint: {
              'circle-color': [
                'step',
                ['get', 'point_count'],
                'rgba(24, 27, 34, 0.90)',
                25,
                'rgba(39, 42, 50, 0.92)',
                80,
                'rgba(244, 244, 245, 0.92)',
              ],
              'circle-radius': ['step', ['get', 'point_count'], 13, 25, 17, 80, 22],
              'circle-stroke-width': 1.25,
              'circle-stroke-color': 'rgba(255, 255, 255, 0.45)',
            },
          },
          {
            id: 'existing-cluster-count',
            type: 'symbol',
            source: 'existing-towers',
            filter: ['has', 'point_count'],
            layout: {
              'text-field': '{point_count_abbreviated}',
              'text-size': 10.5,
            },
            paint: {
              'text-color': [
                'step',
                ['get', 'point_count'],
                '#fafafa',
                80,
                '#090b0f',
              ],
            },
          },
          // Approximate range hint circle when zoomed into Burias
          {
            id: 'existing-range-hint',
            type: 'circle',
            source: 'existing-towers',
            minzoom: 10.5,
            filter: ['!', ['has', 'point_count']],
            paint: {
              'circle-radius': ['interpolate', ['linear'], ['zoom'], 10.5, 8, 13.5, 32],
              'circle-color': 'rgba(255, 255, 255, 0.04)',
              'circle-stroke-width': 1,
              'circle-stroke-color': 'rgba(255, 255, 255, 0.22)',
            },
          },
          // Individual existing tower pins
          {
            id: 'existing-unclustered-point',
            type: 'circle',
            source: 'existing-towers',
            filter: ['!', ['has', 'point_count']],
            paint: {
              'circle-color': '#e4e4e7',
              'circle-radius': [
                'case',
                ['==', ['get', 'verification'], 'verified'],
                6,
                4,
              ],
              'circle-stroke-width': [
                'case',
                ['==', ['get', 'verification'], 'verified'],
                2,
                1.25,
              ],
              'circle-stroke-color': '#090b0f',
            },
          },
          {
            id: 'existing-point-label',
            type: 'symbol',
            source: 'existing-towers',
            minzoom: 12.6,
            filter: ['!', ['has', 'point_count']],
            layout: {
              'text-field': ['get', 'label'],
              'text-size': 9.5,
              'text-offset': [0, 1.3],
              'text-anchor': 'top',
            },
            paint: {
              'text-color': '#d4d4d8',
              'text-halo-color': '#090b0f',
              'text-halo-width': 1.25,
            },
          },
        ],
      },
    };

    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map(options);
    } catch (err) {
      console.warn('The 3D map could not start:', err);
      onFailed();
      return;
    }

    map.addControl(new maplibregl.ScaleControl({ maxWidth: 100, unit: 'metric' }), 'bottom-right');
    // Start with the map credits folded behind their (i) button; they unfold on click. MapLibre opens
    // them when the control is made, and on a phone they then lie across the buttons below the map.
    const credits = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
    credits?.classList.add('maplibregl-compact');
    credits?.classList.remove('maplibregl-compact-show');
    credits?.setAttribute('open', '');

    // Enhanced 3D controls: horizon-safe eye-level pan, middle/right/Shift-drag orbit, WASD glide, & compass sync
    const camControls = attachEnhancedMapControls(map, (bearingDeg, pitchDeg) => {
      if (compassNeedleRef.current) {
        compassNeedleRef.current.style.transform = `rotate(${-bearingDeg}deg)`;
      }
      if (tiltBadgeRef.current) {
        const nextLabel = pitchDeg >= 14 ? '3D' : '2D';
        if (tiltBadgeRef.current.textContent !== nextLabel) {
          tiltBadgeRef.current.textContent = nextLabel;
        }
      }
    });
    controlsRef.current = camControls;

    // Swap the still picture for the live map once the map has something to show: the first look on the
    // ground and the tiles around it, or whatever is there after a short wait, or as soon as someone
    // starts moving it.
    let shown = false;
    const showMap = () => {
      if (shown) return;
      shown = true;
      container.classList.add('is-shown');
      dismissPoster();
      window.__BURIAS_MARK__?.('mapShown');
    };
    let firstLookDrawn = false;
    const firstLookDone = () => {
      if (firstLookDrawn || mapRef.current !== map) return;
      firstLookDrawn = true;
      window.__BURIAS_MARK__?.('firstLook');
      setFirstLook(true);
      // With the live ground already up there is nothing left worth waiting for
      if (map.getLayer('burias-relief-layer')) showMap();
      else window.setTimeout(showMap, 600);
    };
    // The picture may be missing or the network slow; the real thing must not wait for it forever
    const firstLookTimer = window.setTimeout(firstLookDone, 5000);
    map.on('error', (e) => {
      const { sourceId } = e as unknown as { sourceId?: string };
      if (sourceId === 'first-look') firstLookDone();
      if (sourceId === 'burias-contours') setContoursMissing(true);
    });
    map.on('movestart', showMap);

    // Lower the picture quality when this device turns out to be slower than its graphics chip suggested
    const governor = new FrameGovernor(() => useQualityStore.getState().stepDown());
    map.on('render', () => {
      if (!firstLookDrawn && mapLoadedRef.current) {
        // No such layer: it was not needed, or the live ground was ready first and took its place
        if (!map.getLayer('first-look-layer') || map.isSourceLoaded('first-look')) firstLookDone();
      }
      if (!shown && firstLookDrawn && map.areTilesLoaded()) showMap();
      const now = performance.now();
      const { choice, forced } = useQualityStore.getState();
      const watching =
        now > settledAtRef.current &&
        choice !== 'sharp' &&
        !forced &&
        !transientDragState.isDragging &&
        !useSimStore.getState().isSolving;
      const moving = map.isMoving();
      const idleMs = threeLayerRef.current?.idleFrameMs() ?? 0;
      governor.frame(now, watching && (moving || idleMs > 0), moving ? 0 : idleMs);
    });

    map.on('webglcontextlost', () => {
      const c = map.getCenter();
      keepAcrossRebuild.camera = {
        center: [c.lng, c.lat],
        zoom: map.getZoom(),
        pitch: map.getPitch(),
        bearing: map.getBearing(),
      };
      if (useSimStore.getState().preciseTowerId) useSimStore.getState().finishPreciseMove(false);
      // This map is dead: nothing may touch it any more while it waits to be replaced
      mapRef.current = null;
      mapLoadedRef.current = false;
      onFailed();
    });

    const initStyleOnce = () => {
      if (mapLoadedRef.current) return;
      mapLoadedRef.current = true;
      window.__BURIAS_MARK__?.('mapStyleLoaded');
      setMapLoaded(true);
      const st = useSimStore.getState();
      applyTerrain(map, st.rfEnv.terrainExaggeration, useQualityStore.getState().profile);

      // Deep maritime twilight sky dome + cohesive NW directional sun for eye-level vistas
      try {
        map.setSky({
          'sky-color': '#050e19',
          'sky-horizon-blend': 0.68,
          'horizon-color': '#385f7c',
          'horizon-fog-blend': 0.74,
          'fog-color': '#142c40',
          'fog-ground-blend': 0.48,
        });
        map.setLight({
          anchor: 'map',
          position: [1.15, 315, 28],
          color: '#ffe9cc',
          intensity: 0.42,
        });
      } catch {
        // Ignore if environment lacks sky/light shader support
      }

      // On-demand PNG snapshot helper (no preserveDrawingBuffer overhead during normal rendering)
      window.__captureBuriasMapPng = () =>
        new Promise<string | null>((resolve) => {
          try {
            // Reports show the signal, so clouds stay out of the picture
            threeLayerRef.current?.showClouds(false);
            map.once('render', () => {
              try {
                resolve(map.getCanvas().toDataURL('image/png'));
              } catch {
                resolve(null);
              }
              if (!useSimStore.getState().preciseTowerId) threeLayerRef.current?.showClouds(true);
            });
            map.triggerRepaint();
          } catch {
            resolve(null);
          }
        });
    };

    map.once('style.load', initStyleOnce);
    map.once('load', initStyleOnce);

    // Click existing tower cluster to zoom in
    map.on('click', 'existing-clusters', async (e) => {
      if (useSimStore.getState().preciseTowerId) return;
      const features = map.queryRenderedFeatures(e.point, {
        layers: ['existing-clusters'],
      });
      const clusterId = features[0]?.properties?.cluster_id;
      const src = map.getSource('existing-towers') as maplibregl.GeoJSONSource | undefined;
      if (src && clusterId !== undefined) {
        const zoom = await src.getClusterExpansionZoom(clusterId);
        const coords = (features[0].geometry as GeoJSON.Point).coordinates as [number, number];
        map.easeTo({ center: coords, zoom: zoom + 0.5, duration: 500 });
      }
    });

    // Tap an existing tower: whose it is and who says it is there (built from text nodes, imports are not trusted)
    map.on('click', 'existing-unclustered-point', (e) => {
      const feat = e.features?.[0];
      if (!feat || useSimStore.getState().preciseTowerId) return;
      const p = feat.properties ?? {};
      const coords = (feat.geometry as GeoJSON.Point).coordinates as [number, number];
      const isVerified = p.verification === 'verified';

      const root = document.createElement('div');
      root.style.fontSize = '12px';
      root.style.lineHeight = '1.45';

      const title = document.createElement('div');
      title.style.fontWeight = '700';
      title.style.fontSize = '13px';
      title.style.marginBottom = '3px';
      title.textContent = [p.label, p.radio].filter(Boolean).join(' · ');

      const badge = document.createElement('div');
      badge.style.marginBottom = '4px';
      badge.style.fontWeight = '600';
      badge.style.color = isVerified ? '#facc15' : '#94a3b8';
      badge.textContent = p.source === 'OpenStreetMap' ? 'Mapped by volunteers (OpenStreetMap)' : String(p.source);

      const loc = document.createElement('div');
      loc.style.color = '#cbd5e1';
      loc.textContent = String(p.locality ?? '');

      const meta = document.createElement('div');
      meta.style.color = '#94a3b8';
      meta.style.marginTop = '4px';
      meta.style.fontSize = '11px';
      meta.textContent = `${coords[1].toFixed(4)}° N, ${coords[0].toFixed(4)}° E · ${String(p.distanceKm ?? '?')} km from San Pascual`;

      root.append(title, badge, loc, meta);

      new maplibregl.Popup({ closeButton: true, maxWidth: '280px' })
        .setLngLat(coords)
        .setDOMContent(root)
        .addTo(map);
    });

    // Click on terrain to place a tower OR click directly on a 3D proposed tower spire to select & edit it
    map.on('click', (e) => {
      const st = useSimStore.getState();
      if (st.preciseTowerId) return;
      if (st.placementMode) {
        const elev = sampleDemElevation(visualDemRef.current ?? st.demGrid, e.lngLat.lng, e.lngLat.lat);
        st.addTower(e.lngLat.lng, e.lngLat.lat, elev);
        return;
      }
      // Tight screen-space hit-test around each proposed tower's base & vertical 3D spire silhouette
      // (avoids stealing nearby terrain clicks while remaining easy to tap at eye level)
      const zoomScale = Math.max(1, Math.pow(1.3, map.getZoom() - 12));
      const spireHitTop = Math.min(165, 76 * zoomScale);
      const spireHitWidth = Math.min(30, 20 * Math.sqrt(zoomScale));
      let hitId: string | null = null;
      let bestDist = Infinity;
      for (const t of st.proposedTowers) {
        const pt = map.project([t.lng, t.lat]);
        const dx = Math.abs(e.point.x - pt.x);
        const dy = pt.y - e.point.y; // positive when clicking upward along the spire
        if (dx <= spireHitWidth && dy >= -24 && dy <= spireHitTop) {
          const score = dx + Math.abs(dy - spireHitTop * 0.35) * 0.35;
          if (score < bestDist) {
            bestDist = score;
            hitId = t.id;
          }
        }
      }
      if (hitId) {
        st.selectTower(hitId);
      } else if (st.highlightedBarangayId) {
        st.setHighlightedBarangayId(null);
      }
    });

    // Declutter barangay labels: hide them when zoomed out to the region, and hide any
    // label that would overlap a tower pin or a label already placed.
    let declutterQueued = false;
    let lastDeclutterMs = 0;
    const declutterLabels = () => {
      declutterQueued = false;
      if (mapRef.current !== map) return;
      lastDeclutterMs = performance.now();
      const showPins = map.getZoom() >= 9.4;
      const placed: DOMRect[] = [];
      const pad = 3;
      const overlaps = (r: DOMRect) =>
        placed.some(
          (p) =>
            r.left - pad < p.right && r.right + pad > p.left && r.top - pad < p.bottom && r.bottom + pad > p.top
        );

      for (const m of towerMarkersRef.current.values()) {
        const callout = m.getElement().querySelector('.spatial-pin-callout');
        if (callout) placed.push(callout.getBoundingClientRect());
        const foot = m.getElement().querySelector('.spatial-pin-anchor');
        if (foot) placed.push(foot.getBoundingClientRect());
      }
      for (const m of feedMarkersRef.current.values()) placed.push(m.getElement().getBoundingClientRect());
      const pitch = map.getPitch();
      const horizonTopCut = pitch >= 72 ? 84 : 52;
      for (const m of barangayMarkersRef.current.values()) {
        const el = m.getElement();
        const pill = el.querySelector('.spatial-brgy-pill');
        let visible = showPins;
        if (visible && pill) {
          const r = pill.getBoundingClientRect();
          // Keep distant labels from crowding the sky/horizon band in eye-level vistas
          if (r.top < horizonTopCut || overlaps(r)) visible = false;
          else placed.push(r);
        }
        // Not opacity: MapLibre writes that itself to fade markers behind hills
        el.style.visibility = visible ? 'visible' : 'hidden';
      }
    };
    const queueDeclutter = () => {
      if (declutterQueued) return;
      declutterQueued = true;
      // Measuring every label is slow on weak devices, so there it happens less often while moving
      const wait = useQualityStore.getState().profile.declutterMs - (performance.now() - lastDeclutterMs);
      if (wait > 0) window.setTimeout(() => requestAnimationFrame(declutterLabels), wait);
      else requestAnimationFrame(declutterLabels);
    };
    const scheduleDeclutterAfterRender = () => {
      map.once('render', queueDeclutter);
    };
    declutterFnRef.current = scheduleDeclutterAfterRender;
    // Run declutter on camera movement, resize, terrain DEM tile load, and once after marker updates (NEVER on idle animation frames!)
    map.on('move', queueDeclutter);
    // Once someone moves the map themselves, no named view is the current one
    map.on('movestart', (e) => {
      if ('originalEvent' in e && e.originalEvent) useSimStore.setState({ activeCameraPresetId: 'free' });
    });
    map.on('resize', () => {
      applyPixelRatio(map, useQualityStore.getState().profile);
      queueDeclutter();
    });
    map.on('sourcedata', (ev) => {
      if (ev.sourceId === TERRAIN_SOURCE_ID) {
        map.once('render', queueDeclutter);
      }
    });
    map.once('render', queueDeclutter);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (mapRef.current) queueDeclutter();
      });
    }

    mapRef.current = map;
    if (new URLSearchParams(window.location.search).has('capture')) {
      window.__BURIAS_CAPTURE__ = {
        map,
        ground: () => {
          const gpu = gpuTerrainRef.current;
          return gpu ? [gpu.baseCanvas, gpu.tintCanvas, gpu.shadeCanvas] : [];
        },
      };
    }

    return () => {
      window.clearTimeout(firstLookTimer);
      window.__captureBuriasMapPng = undefined;
      declutterFnRef.current = null;
      controlsRef.current?.dispose();
      controlsRef.current = null;
      gpuTerrainRef.current?.dispose();
      gpuTerrainRef.current = null;
      for (const m of towerMarkersRef.current.values()) m.remove();
      towerMarkersRef.current.clear();
      for (const m of barangayMarkersRef.current.values()) m.remove();
      barangayMarkersRef.current.clear();
      for (const m of feedMarkersRef.current.values()) m.remove();
      feedMarkersRef.current.clear();
      try {
        map.remove();
      } catch (err) {
        // After a graphics reset MapLibre has already thrown away part of what it now tries to tidy up
        console.warn('Map clean-up was incomplete:', err);
      }
      weatherRef.current?.destroy();
      weatherRef.current = null;
      threeLayerRef.current?.onRemove();
      threeLayerRef.current = null;
      mapRef.current = null;
      mapLoadedRef.current = false;
      drawnDivisorRef.current = null;
      setMapLoaded(false);
      setFirstLook(false);
    };
  }, [onFailed]);

  // 2b. Towers, beams and moving sea: a separate download, fetched once the first picture is up
  useEffect(() => {
    if (!mapLoaded || !mayWork || threeLayerRef.current) return;
    let cancelled = false;
    import('./ThreeTowerLayer')
      .then(({ ThreeTowerLayer }) => {
        const map = mapRef.current;
        if (cancelled || !map || threeLayerRef.current) return;
        const layer = new ThreeTowerLayer(useQualityStore.getState().profile);
        threeLayerRef.current = layer;
        if (visualDemRef.current) layer.setOceanCoastline(visualDemRef.current);
        map.addLayer(layer);
        setThreeVersion((v) => v + 1);
        window.__BURIAS_MARK__?.('towersReady');
      })
      .catch((err) => console.warn('The 3D towers could not be loaded:', err));
    return () => {
      cancelled = true;
    };
  }, [mapLoaded, mayWork]);

  // 2c. Follow the quality level: it changes when the viewer picks another or the map stutters
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    applyPixelRatio(map, profile);
    applyTerrain(map, useSimStore.getState().rfEnv.terrainExaggeration, profile);
    if (map.getLayer('terrain-hillshade')) {
      map.setLayoutProperty('terrain-hillshade', 'visibility', profile.hillshade ? 'visible' : 'none');
    }
    threeLayerRef.current?.setMotion(profile);
    sharedGpuSolver.setGentle(profile.tier !== 'high');
    declutterFnRef.current?.();
  }, [mapLoaded, profile]);

  // Update cursor style during placement mode
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    map.getCanvas().style.cursor = placementMode ? 'crosshair' : 'grab';
  }, [placementMode]);

  // 3. Camera fly-to presets
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraRequest) return;
    controlsRef.current?.stopCoast();
    map.flyTo({
      center: cameraRequest.center,
      zoom: cameraRequest.zoom,
      pitch: cameraRequest.pitch,
      bearing: cameraRequest.bearing,
      offset: besidePanel(map, cameraRequest.pitch)?.aim ?? [0, 0],
      duration: 1100,
      essential: true,
    });
  }, [cameraRequest]);

  // 3b. On a phone the tower settings cover half of the map: keep the chosen tower in the other half
  useEffect(() => {
    const map = mapRef.current;
    if (!map || inspectorPanel !== 'tower' || !selectedTowerId) return;
    const beside = besidePanel(map, map.getPitch());
    if (!beside) return;
    // Something else is already moving the camera to where it should be
    if (map.isMoving()) return;
    const tower = useSimStore.getState().proposedTowers.find((t) => t.id === selectedTowerId);
    if (!tower) return;
    const { left, top, right, bottom } = beside.view;
    const { x, y } = map.project([tower.lng, tower.lat]);
    // Its label stands above it and reaches about 70 pixels to either side
    if (y > top + 55 && y < bottom - 16 && x > left + 60 && x < right - 60) return;
    map.easeTo({
      center: [tower.lng, tower.lat],
      offset: beside.aim,
      duration: 500,
      essential: true,
    });
  }, [inspectorPanel, selectedTowerId]);

  // 4. Sync terrain exaggeration, basemap (Dark Topo / Relief / Satellite) & Light/Dark sky
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    applyTerrain(map, rfEnv.terrainExaggeration, useQualityStore.getState().profile);

    const isLight = mapTheme === 'light';
    const look = lookForBasemap(basemapStyle);
    threeLayerRef.current?.setOceanMode(look === 'night' ? 'night' : isLight ? 'light' : 'dark');
    const setVis = (id: string, on: boolean) => {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    };
    const setPaint = (id: string, prop: Parameters<maplibregl.Map['setPaintProperty']>[1], value: Parameters<maplibregl.Map['setPaintProperty']>[2]) => {
      if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
    };

    // Base imagery. Terrain look: dimmed satellite gives real surroundings (mainland, open
    // sea) around the drawn island. Night chart: Esri gray canvas. Satellite: full imagery.
    setVis('dark-topo-layer', look === 'night');
    setVis('satellite-layer', look !== 'night');
    if (look === 'satellite') {
      setPaint('satellite-layer', 'raster-brightness-max', 0.96);
      setPaint('satellite-layer', 'raster-saturation', 0.05);
      setPaint('satellite-layer', 'raster-contrast', 0.08);
    } else {
      setPaint('satellite-layer', 'raster-brightness-max', isLight ? 0.82 : 0.5);
      setPaint('satellite-layer', 'raster-saturation', -0.35);
      setPaint('satellite-layer', 'raster-contrast', 0);
    }

    // MapLibre's tile hillshade gives distant mainland ridges depth across the horizon at eye level.
    setPaint('terrain-hillshade', 'hillshade-exaggeration', look === 'night' ? 0.52 : 0.34);
    setPaint('terrain-hillshade', 'hillshade-highlight-color', isLight ? '#ffffff' : '#a9c2d4');
    setPaint('terrain-hillshade', 'hillshade-shadow-color', isLight ? '#4b6478' : '#040a10');

    const contourVis = rfEnv.showContours;
    setVis('burias-contours-minor', contourVis);
    setVis('burias-contours-major', contourVis);
    setVis('burias-peak-labels', contourVis);
    const contourStyle =
      look === 'terrain'
        ? {
            minor: isLight ? 'rgba(70, 52, 30, 0.22)' : 'rgba(236, 226, 200, 0.16)',
            major: isLight ? 'rgba(92, 58, 26, 0.5)' : 'rgba(246, 226, 178, 0.42)',
            peak: isLight ? '#5b3a12' : '#f6e6c0',
            halo: isLight ? '#f6f2e6' : '#0b1418',
            coast: isLight ? 'rgba(255, 255, 255, 0.7)' : 'rgba(236, 248, 242, 0.5)',
          }
        : look === 'night'
        ? {
            minor: 'rgba(226, 240, 250, 0.22)',
            major: 'rgba(242, 206, 126, 0.6)',
            peak: '#f5d990',
            halo: '#071018',
            coast: 'rgba(130, 224, 248, 0.75)',
          }
        : {
            minor: 'rgba(255, 255, 255, 0.16)',
            major: 'rgba(255, 236, 190, 0.45)',
            peak: '#fff3d6',
            halo: '#0b0f12',
            coast: 'rgba(255, 255, 255, 0.35)',
          };
    setPaint('burias-contours-minor', 'line-color', contourStyle.minor);
    setPaint('burias-contours-minor', 'line-width', 0.7);
    setPaint('burias-contours-major', 'line-color', contourStyle.major);
    setPaint('burias-contours-major', 'line-width', 1.1);
    setPaint('burias-peak-labels', 'text-color', contourStyle.peak);
    setPaint('burias-peak-labels', 'text-halo-color', contourStyle.halo);
    setPaint('burias-coastline-line', 'line-color', contourStyle.coast);
    setPaint('burias-coastline-line', 'line-width', look === 'night' ? 1.4 : 0.9);

    // Sync Barangay Boundary layers (visibility + look/theme contrast)
    const bgyVis = rfEnv.showBarangayBoundaries ?? true;
    for (const id of [
      'burias-barangay-highlight-fill',
      'burias-barangay-outer-line',
      'burias-barangay-seam-casing',
      'burias-barangay-seam-line',
      'burias-municipality-casing',
      'burias-municipality-line',
      'burias-barangay-highlight-casing',
      'burias-barangay-highlight-line',
    ]) {
      setVis(id, bgyVis);
    }
    const bgyStyle =
      look === 'night'
        ? {
            outer: 'rgba(186, 224, 245, 0.28)',
            seamCasing: 'rgba(5, 12, 20, 0.78)',
            seamLine: 'rgba(235, 246, 255, 0.92)',
            muniCasing: 'rgba(5, 12, 20, 0.88)',
            muniLine: '#f5cc6a',
            hiColor: '#f5cc6a',
          }
        : isLight
        ? {
            outer: 'rgba(15, 36, 54, 0.24)',
            seamCasing: 'rgba(255, 255, 255, 0.82)',
            seamLine: 'rgba(15, 36, 54, 0.88)',
            muniCasing: 'rgba(255, 255, 255, 0.9)',
            muniLine: '#9a4f06',
            hiColor: '#b45309',
          }
        : {
            outer: 'rgba(255, 255, 255, 0.24)',
            seamCasing: 'rgba(6, 14, 22, 0.76)',
            seamLine: 'rgba(254, 252, 242, 0.94)',
            muniCasing: 'rgba(6, 14, 22, 0.88)',
            muniLine: '#f5cc6a',
            hiColor: '#f5cc6a',
          };
    setPaint('burias-barangay-outer-line', 'line-color', bgyStyle.outer);
    setPaint('burias-barangay-seam-casing', 'line-color', bgyStyle.seamCasing);
    setPaint('burias-barangay-seam-line', 'line-color', bgyStyle.seamLine);
    setPaint('burias-municipality-casing', 'line-color', bgyStyle.muniCasing);
    setPaint('burias-municipality-line', 'line-color', bgyStyle.muniLine);
    setPaint('burias-barangay-highlight-fill', 'fill-color', bgyStyle.hiColor);
    setPaint(
      'burias-barangay-highlight-casing',
      'line-color',
      isLight ? 'rgba(255, 255, 255, 0.92)' : 'rgba(6, 14, 22, 0.9)'
    );
    setPaint('burias-barangay-highlight-line', 'line-color', bgyStyle.hiColor);

    // Sync OSM Road Network layers (visibility + look/theme contrast)
    const roadVis = rfEnv.showRoads ?? true;
    for (const id of [
      'burias-tracks-casing',
      'burias-tracks-line',
      'burias-roads-local-casing',
      'burias-roads-local-line',
      'burias-roads-collector-casing',
      'burias-roads-collector-line',
      'burias-roads-arterial-casing',
      'burias-roads-arterial-line',
      'burias-road-labels',
    ]) {
      setVis(id, roadVis);
    }
    const roadStyle =
      look === 'night'
        ? {
            casing: 'rgba(4, 10, 18, 0.88)',
            trackCasing: 'rgba(4, 10, 18, 0.6)',
            arterial: '#fde293',
            collector: '#dde8f2',
            local: '#b9cad8',
            track: 'rgba(182, 198, 212, 0.72)',
            label: '#eef5f8',
            halo: '#07111a',
          }
        : isLight
        ? {
            casing: 'rgba(18, 30, 42, 0.78)',
            trackCasing: 'rgba(18, 30, 42, 0.45)',
            arterial: '#ffcf66',
            collector: '#ffffff',
            local: '#f1f5f9',
            track: 'rgba(248, 240, 222, 0.9)',
            label: '#102436',
            halo: '#f8fafc',
          }
        : {
            casing: 'rgba(8, 16, 24, 0.85)',
            trackCasing: 'rgba(8, 16, 24, 0.56)',
            arterial: '#fde293',
            collector: '#faf3e2',
            local: '#e5edf4',
            track: 'rgba(232, 218, 192, 0.84)',
            label: '#f8fafc',
            halo: '#08131d',
          };
    setPaint('burias-tracks-casing', 'line-color', roadStyle.trackCasing);
    setPaint('burias-tracks-line', 'line-color', roadStyle.track);
    setPaint('burias-roads-local-casing', 'line-color', roadStyle.casing);
    setPaint('burias-roads-local-line', 'line-color', roadStyle.local);
    setPaint('burias-roads-collector-casing', 'line-color', roadStyle.casing);
    setPaint('burias-roads-collector-line', 'line-color', roadStyle.collector);
    setPaint('burias-roads-arterial-casing', 'line-color', roadStyle.casing);
    setPaint('burias-roads-arterial-line', 'line-color', roadStyle.arterial);
    setPaint('burias-road-labels', 'text-color', roadStyle.label);
    setPaint('burias-road-labels', 'text-halo-color', roadStyle.halo);
    setPaint('ocean-bg', 'background-color', look === 'night' ? '#071018' : isLight ? '#bdd4e3' : '#112536');
    setPaint('burias-relief-layer', 'raster-opacity', 1);
    setPaint('burias-microrelief-layer', 'raster-opacity', 1);
    if (map.getLayer('rf-coverage-layer')) {
      map.setPaintProperty('rf-coverage-layer', 'raster-opacity', signalOpacity({ rfEnv, preciseTowerId }));
    }
    try {
      map.setLight({
        anchor: 'map',
        position: [1.15, 315, 28],
        color: isLight ? '#fff6e5' : '#d8e9f8',
        intensity: isLight ? 0.45 : 0.38,
      });
    } catch {
      // ignore
    }
  }, [
    mapLoaded,
    rfEnv.terrainExaggeration,
    rfEnv.showContours,
    rfEnv.showRoads,
    rfEnv.showBarangayBoundaries,
    rfEnv.heatmapOpacity,
    basemapStyle,
    mapTheme,
    threeVersion,
  ]);

  // 4b-1. Weather: a sky that greys over, and rain, clouds and waves (downloaded once they are needed)
  const weather = WEATHER_LOOKS[showWeather ? rfEnv.rainCondition : 'clear'];
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    try {
      map.setSky(skyFor(mapTheme, weather.gloom));
    } catch {
      // ignore
    }
  }, [mapLoaded, mapTheme, weather]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || (weather === WEATHER_LOOKS.clear && !weatherRef.current)) return;
    let cancelled = false;
    const show = () => {
      weatherRef.current?.set(threeLayerRef.current, {
        look: weather,
        profile,
        oceanMode: basemapStyle === 'dark-topo' ? 'night' : mapTheme,
        brightMap: mapTheme === 'light' && basemapStyle === 'relief',
        hidden: preciseTowerId !== null,
      });
    };
    if (weatherRef.current) show();
    else {
      import('./weather/weatherScene')
        .then(({ WeatherScene }) => {
          if (cancelled || mapRef.current !== map) return;
          weatherRef.current ??= new WeatherScene(map);
          show();
        })
        .catch((err) => console.warn('The weather could not be loaded:', err));
    }
    return () => {
      cancelled = true;
    };
  }, [mapLoaded, threeVersion, weather, profile, basemapStyle, mapTheme, preciseTowerId]);

  // 4b-2. Contours, barangay borders and roads. MapLibre downloads and reads them on its own worker,
  // so these large files never hold up the page.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !mayWork) return;
    for (const [id, url] of Object.entries(OVERLAY_URLS)) {
      (map.getSource(id) as maplibregl.GeoJSONSource | undefined)?.setData(url);
    }
    const onData = (e: maplibregl.MapSourceDataEvent) => {
      if (e.sourceId !== 'burias-contours' || !e.isSourceLoaded) return;
      map.off('sourcedata', onData);
      window.__BURIAS_MARK__?.('contoursReady');
    };
    map.on('sourcedata', onData);
    return () => {
      map.off('sourcedata', onData);
    };
  }, [mapLoaded, mayWork]);

  // 4b-3. Highlight focused/hovered barangay polygon outline on the 3D terrain
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    const filter: maplibregl.FilterSpecification = [
      'all',
      ['==', ['get', 'kind'], 'barangay'],
      ['==', ['get', 'id'], highlightedBarangayId ?? ''],
    ];
    if (map.getLayer('burias-barangay-highlight-fill')) {
      map.setFilter('burias-barangay-highlight-fill', filter);
    }
    if (map.getLayer('burias-barangay-highlight-casing')) {
      map.setFilter('burias-barangay-highlight-casing', filter);
    }
    if (map.getLayer('burias-barangay-highlight-line')) {
      map.setFilter('burias-barangay-highlight-line', filter);
    }
  }, [mapLoaded, highlightedBarangayId]);

  // 4b. Draw the contours from the elevation data if their file could not be read
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !contoursMissing || !visualDemRef.current) return;
    const contours = buildTopographicContours(visualDemRef.current, RF_COVERAGE_BOUNDS, 860, 712);
    (map.getSource('burias-contours') as maplibregl.GeoJSONSource | undefined)?.setData(contours);
    window.__BURIAS_MARK__?.('contoursReady');
  }, [mapLoaded, contoursMissing, visualDemVersion]);

  // 4c. Work out slopes, shadows and sea distances for the ground picture. Fast devices start as soon as
  // the elevation data arrives, even before the map is up; the others once the first look is showing.
  useEffect(() => {
    const visualDem = visualDemRef.current;
    if (!visualDem || !mayWork) return;
    // Stepping down later keeps the finer picture: it is already painted, so it costs nothing more
    const divisor = profile.groundDivisor;
    if (drawnDivisorRef.current !== null && drawnDivisorRef.current <= divisor) return;
    drawnDivisorRef.current = divisor;

    gpuTerrainRef.current ??= GpuTerrainRenderer.create();
    if (!gpuTerrainRef.current?.prepareField(shrinkDemForDrawing(visualDem, divisor))) {
      // This graphics chip cannot do it, so the processor does, at the smaller size to stay responsive
      gpuTerrainRef.current?.dispose();
      gpuTerrainRef.current = null;
      terrainFieldRef.current = buildTerrainField(shrinkDemForDrawing(visualDem, 2));
    }
    window.__BURIAS_MARK__?.('terrainFieldReady');
    setTerrainFieldVersion((v) => v + 1);
  }, [visualDemVersion, mayWork, profile.groundDivisor]);

  /** The live ground is up: retire the first look and let the remaining downloads begin. */
  function onGroundDrawn(map: maplibregl.Map) {
    removeFirstLook(map);
    if (settledAtRef.current === Infinity) settledAtRef.current = performance.now() + 2500;
    startSecondaryLoadsRef.current?.();
    startSecondaryLoadsRef.current = null;
  }

  /** The first look has the signal colours painted in, so it goes only when both live layers are there. */
  function removeFirstLook(map: maplibregl.Map) {
    if (!map.getLayer('first-look-layer')) return;
    if (!map.getLayer('burias-microrelief-layer') || !map.getLayer('rf-coverage-layer')) return;
    if (!map.isSourceLoaded('burias-microrelief-src') || !map.isSourceLoaded('rf-coverage-src')) {
      // Added a moment ago and not painted yet: taking the picture away now would leave a gap
      map.once('render', () => removeFirstLook(map));
      return;
    }
    map.removeLayer('first-look-layer');
    map.removeSource('first-look');
  }

  // 4d-0. Another theme, map style or view was picked before the live ground was ready
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !map.getLayer('first-look-layer')) return;
    if (!isStartingLook()) map.setLayoutProperty('first-look-layer', 'visibility', 'none');
  }, [mapLoaded, mapTheme, basemapStyle, comparisonMode, rfEnv, proposedTowers]);

  // 4d. Render terrain base & shading directly into MapLibre CanvasSources (zero PNG encode!)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    const look = lookForBasemap(basemapStyle);
    const gpu = gpuTerrainRef.current;

    if (gpu && gpu.isReady()) {
      const t0 = performance.now();
      if (look === 'satellite') {
        if (map.getLayer('burias-relief-layer')) {
          map.setLayoutProperty('burias-relief-layer', 'visibility', 'none');
        }
      } else {
        gpu.renderBase(look, mapTheme, rfEnv.dramaticRelief);
        const baseBefore = map.getLayer('rf-coverage-layer')
          ? 'rf-coverage-layer'
          : map.getLayer('burias-microrelief-layer')
          ? 'burias-microrelief-layer'
          : 'distance-rings-line';
        upsertCanvasLayer(map, 'burias-relief-src', 'burias-relief-layer', gpu.baseCanvas, baseBefore, 1);
      }
      gpu.renderShading(look, mapTheme, rfEnv.dramaticRelief);
      upsertCanvasLayer(
        map,
        'burias-microrelief-src',
        'burias-microrelief-layer',
        gpu.shadeCanvas,
        'burias-coastline-line',
        1
      );
      const dt = Math.round((performance.now() - t0) * 10) / 10;
      const probe = (window as unknown as { __BURIAS_PROBE__?: { marks?: Record<string, number> } }).__BURIAS_PROBE__;
      if (probe?.marks) probe.marks.lastThemeRenderMs = dt;
      window.__BURIAS_MARK__?.('terrainVisualsReady');
      onGroundDrawn(map);
      return;
    }

    // CPU fallback path
    const field = terrainFieldRef.current;
    if (!field) return;
    let cancelled = false;

    const upsert = async (srcId: string, layerId: string, url: string, beforeId: () => string) => {
      if (url) await upsertUrlLayer(map, srcId, layerId, url, beforeId);
      else {
        latestPicture.delete(srcId);
        if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', 'none');
      }
    };

    Promise.all([
      renderTerrainBase(field, look, mapTheme, rfEnv.dramaticRelief),
      renderTerrainShading(field, look, mapTheme, rfEnv.dramaticRelief),
    ])
      .then(async ([baseUrl, shadeUrl]) => {
        try {
          if (cancelled) return;
          await Promise.all([
            upsert('burias-relief-src', 'burias-relief-layer', baseUrl, () =>
              map.getLayer('rf-coverage-layer') ? 'rf-coverage-layer' : 'distance-rings-line'
            ),
            upsert('burias-microrelief-src', 'burias-microrelief-layer', shadeUrl, () => 'burias-coastline-line'),
          ]);
          if (cancelled) return;
          window.__BURIAS_MARK__?.('terrainVisualsReady');
          onGroundDrawn(map);
        } finally {
          [baseUrl, shadeUrl].forEach((u) => u.startsWith('blob:') && URL.revokeObjectURL(u));
        }
      })
      .catch((err) => console.warn('The ground could not be drawn:', err));

    return () => {
      cancelled = true;
    };
  }, [mapLoaded, terrainFieldVersion, mapTheme, basemapStyle, rfEnv.dramaticRelief]);

  // 5. Sync filtered 300 km Existing Towers + Imported Verified Towers + Distance Rings
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;

    const all = [...existingTowers, ...importedTowers];
    const filtered = existingFilters.showLayer
      ? all.filter(
          (t) =>
            existingFilters.carriers[t.carrier] &&
            (!t.radio || existingFilters.radios[t.radio]) &&
            existingFilters.verification[t.verification]
        )
      : [];

    const geojson: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: filtered.map((t) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [t.lng, t.lat] },
        properties: { ...t, label: t.carrier === 'Custom' ? 'Existing tower' : `Existing ${t.carrier} tower` },
      })),
    };

    const src = map.getSource('existing-towers') as maplibregl.GeoJSONSource | undefined;
    src?.setData(geojson);

    const ringVis = existingFilters.showDistanceRings ? 'visible' : 'none';
    if (map.getLayer('distance-rings-line')) {
      map.setLayoutProperty('distance-rings-line', 'visibility', ringVis);
    }
    if (map.getLayer('distance-rings-label')) {
      map.setLayoutProperty('distance-rings-label', 'visibility', ringVis);
    }
  }, [mapLoaded, existingTowers, importedTowers, existingFilters]);

  // 6. Helper to update MapLibre draped RF heatmap raster (GPU CanvasSource fast path + CPU fallback)
  function updateHeatmapSource(
    map: maplibregl.Map,
    before: CoverageResult | null,
    after: CoverageResult | null,
    mode: 'after' | 'before',
    opacity: number
  ) {
    if (!mapLoadedRef.current) return;
    const look = lookForBasemap(useSimStore.getState().basemapStyle);
    const gpu = gpuTerrainRef.current;

    if (gpu && gpu.isReady() && (after || before)) {
      const st = useSimStore.getState();
      const targetMaxW = getSignalResolutionProfile(st.rfEnv.signalResolution).overlayMaxWidth;
      const overlayMaxW = transientDragState.isDragging ? 1024 : targetMaxW;
      const ok = gpu.renderSignalTint({
        afterGrid: after?.rsrpGrid ?? null,
        afterW: after?.width ?? 0,
        afterH: after?.height ?? 0,
        beforeGrid: before?.rsrpGrid ?? null,
        beforeW: before?.width ?? 0,
        beforeH: before?.height ?? 0,
        mode,
        look,
        maxWidth: overlayMaxW,
      });
      if (ok) {
        const beforeLayer = map.getLayer('burias-microrelief-layer')
          ? 'burias-microrelief-layer'
          : map.getLayer('distance-rings-line')
          ? 'distance-rings-line'
          : undefined;
        upsertCanvasLayer(
          map,
          'rf-coverage-src',
          'rf-coverage-layer',
          gpu.tintCanvas,
          beforeLayer,
          opacity
        );
        removeFirstLook(map);
        return;
      }
    }

    // CPU fallback (only before GPU field is ready or on non-float-FBO devices)
    const field = terrainFieldRef.current;
    // The first look already shows these colours, and the proper version follows with the live ground
    if (!field && map.getLayer('first-look-layer') && isStartingLook()) return;
    const res = mode === 'before' ? before : after;
    const url = res
      ? field
        ? renderSignalTint(field, res.rsrpGrid, res.width, res.height, look)
        : res.imageDataUrl || renderRsrpToDataUrl(res.rsrpGrid, res.width, res.height, undefined, res.landMask)
      : '';
    if (!url) return;

    void upsertUrlLayer(
      map,
      'rf-coverage-src',
      'rf-coverage-layer',
      url,
      () => (map.getLayer('burias-microrelief-layer') ? 'burias-microrelief-layer' : 'distance-rings-line'),
      opacity
    )
      .then(() => removeFirstLook(map))
      .catch((err) => console.warn('The signal colours could not be drawn:', err));
  }

  // 7. Run GPU RF Propagation Solver (incremental + progressive high-res refinement using 24 m visual DEM)
  const triggerGpuSolve = (
    resolution: number,
    opts?: { diffStepM?: number; diffMaxSteps?: number; silent?: boolean }
  ) => {
    const st = useSimStore.getState();
    const regionalDem = st.demGrid ?? visualDemRef.current;
    if (!regionalDem) return;

    const t0 = performance.now();
    const seq = ++solveSeqRef.current;
    if (!opts?.silent) st.setSolving(true);
    const activeTowers = st.proposedTowers.map((t) =>
      transientDragState.isDragging && transientDragState.draggingTowerId === t.id
        ? {
            ...t,
            lng: transientDragState.lng,
            lat: transientDragState.lat,
            groundElevationM: transientDragState.groundElevationM,
          }
        : t
    );

    // Prefer the 24 m/px visual DEM (2600x2150) for RF raymarching whenever every active tower lies inside it
    const vDem = visualDemRef.current;
    const allInsideVisual =
      vDem !== null &&
      activeTowers.every(
        (t) =>
          !t.enabled ||
          (t.lng >= vDem.bounds.minLng + 0.004 &&
            t.lng <= vDem.bounds.maxLng - 0.004 &&
            t.lat >= vDem.bounds.minLat + 0.004 &&
            t.lat <= vDem.bounds.maxLat - 0.004)
      );
    const solveDem = allInsideVisual && vDem ? vDem : regionalDem;
    const baselineTowers = buildExistingBaselineTowers(solveDem);

    // Each tower is solved on its own: the map shows them combined, the people count needs them apart
    sharedGpuSolver
      .solveEach({
        towers: [...baselineTowers, ...activeTowers],
        dem: solveDem,
        env: st.rfEnv,
        bounds: RF_COVERAGE_BOUNDS,
        resolution,
        diffStepM: opts?.diffStepM,
        diffMaxSteps: opts?.diffMaxSteps,
        isCancelled: () => seq !== solveSeqRef.current,
      })
      .then((solved) => {
        if (seq !== solveSeqRef.current) return;
        const combine = (list: CoverageResult[]) =>
          combineCoverageList(list, st.rfEnv.combineMode, true);
        const grids = solved.map((s) => s.coverage);
        const baseGrids = grids.slice(0, baselineTowers.length);

        const cached = beforeCacheRef.current;
        const hitBefore = cached !== null && baseGrids.every((g, i) => g === cached.layers[i]);
        const beforeRes = hitBefore ? cached.result : combine(baseGrids);
        if (!hitBefore) beforeCacheRef.current = { layers: baseGrids, result: beforeRes };
        const afterRes = {
          ...combine([beforeRes, ...grids.slice(baselineTowers.length)]),
          computeMs: performance.now() - t0,
        };

        const served = computePopulationServed(
          solved.map(({ tower, coverage }, i) => ({
            tower,
            coverage,
            existing: i < baselineTowers.length,
            ...(i < baselineTowers.length
              ? existingSiteOf(tower.id)
              : { siteId: tower.id, siteName: shortTowerName(tower.name) }),
          })),
          POPULATION_CELLS,
          BURIAS_BARANGAYS,
          st.rfEnv.combineMode
        );

        useSimStore.getState().setCoverageResults({
          after: afterRes,
          before: !hitBefore || !st.beforeCoverage ? beforeRes : undefined,
          served,
        });
        keepAcrossRebuild.coverageSignature = transientDragState.isDragging
          ? null
          : buildRfSolveSignature(st.proposedTowers, st.rfEnv);
        window.__BURIAS_MARK__?.('rfSolved');

        const cur = useSimStore.getState();
        if (mapRef.current) {
          updateHeatmapSource(
            mapRef.current,
            cur.beforeCoverage ?? beforeRes,
            afterRes,
            cur.comparisonMode,
            signalOpacity(cur)
          );
        }
      })
      .catch((err) => {
        if (!(err instanceof SolveCancelledError)) console.warn('RF GPU solve error:', err);
      })
      .finally(() => {
        if (seq === solveSeqRef.current) {
          useSimStore.getState().setSolving(false);
        }
      });
  };

  useEffect(() => {
    const activeDem = demGrid ?? visualDemRef.current;
    if (!activeDem) return;

    // Skip redundant cold-boot GPU RF solve while the pre-baked BRF2 snapshot still matches active RF inputs
    const curSig = buildRfSolveSignature(proposedTowers, rfEnv);
    if (initialRfSigRef.current !== null && curSig === initialRfSigRef.current) {
      return;
    }
    initialRfSigRef.current = null;

    if (solveTimerRef.current) window.clearTimeout(solveTimerRef.current);
    if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);

    const profile = getSignalResolutionProfile(rfEnv.signalResolution);
    const scheduleRefine = (delayMs: number) => {
      if (profile.grid <= 640 && profile.diffStepM >= 50) return;
      refineTimerRef.current = window.setTimeout(() => {
        if (transientDragState.isDragging) return;
        triggerGpuSolve(profile.grid, {
          diffStepM: profile.diffStepM,
          diffMaxSteps: profile.diffMaxSteps,
          silent: true,
        });
      }, delayMs);
    };

    if (!hasSolvedOnceRef.current) {
      // Fallback path when pre-baked snapshot is unavailable
      hasSolvedOnceRef.current = true;
      triggerGpuSolve(640, { diffStepM: 50, diffMaxSteps: 160 });
      scheduleRefine(100);
      return;
    }
    solveTimerRef.current = window.setTimeout(() => {
      if (profile.grid <= 1024) {
        // Post-boot edits reuse cached unchanged towers, so 1024² solves directly in one crisp pass
        triggerGpuSolve(profile.grid, {
          diffStepM: profile.diffStepM,
          diffMaxSteps: profile.diffMaxSteps,
        });
      } else {
        triggerGpuSolve(640, { diffStepM: 50, diffMaxSteps: 160 });
        scheduleRefine(140);
      }
    }, 45);
    return () => {
      if (solveTimerRef.current) window.clearTimeout(solveTimerRef.current);
      if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);
    };
  }, [
    demGrid,
    visualDemVersion,
    proposedTowers,
    rfEnv.model,
    rfEnv.rainCondition,
    rfEnv.customRainRateMmHr,
    rfEnv.foliagePreset,
    rfEnv.overWaterBonus,
    rfEnv.diffractionEnabled,
    rfEnv.combineMode,
    rfEnv.rxHeightAglM,
    rfEnv.earthKFactor,
    rfEnv.coverageRadiusKm,
    rfEnv.signalResolution,
  ]);

  // Update comparison mode immediately without re-running GPU solver
  useEffect(() => {
    if (!mapRef.current || !mapLoaded) return;
    updateHeatmapSource(
      mapRef.current,
      beforeCoverage,
      afterCoverage,
      comparisonMode,
      signalOpacity({ rfEnv, preciseTowerId })
    );
  }, [
    mapLoaded,
    comparisonMode,
    beforeCoverage,
    afterCoverage,
    rfEnv.heatmapOpacity,
    preciseTowerId,
    terrainFieldVersion,
    basemapStyle,
  ]);

  // 8. Work out where every tower gets its signal from. While a tower is dragged this runs on
  // the live position, so its beams follow along and turn red the moment a hill gets in the way.
  const solveFeeds = () => {
    const st = useSimStore.getState();
    if (!st.demGrid) return;
    const towers = transientDragState.isDragging
      ? st.proposedTowers.map((t) =>
          t.id === transientDragState.draggingTowerId
            ? { ...t, lng: transientDragState.lng, lat: transientDragState.lat }
            : t
        )
      : st.proposedTowers;
    st.setFeedNetwork(
      solveFeedNetwork({ dem: st.demGrid, towers, settings: st.feedSettings, cache: linkCacheRef.current })
    );
  };

  useEffect(() => {
    if (!demGrid) return;
    // After the first coverage paint completes so cross-sea raymarching never blocks cold load
    const id = window.setTimeout(solveFeeds, hasSolvedOnceRef.current && feedNetwork ? 0 : 150);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [demGrid, proposedTowers, feedSettings]);

  // 8b. Draw the beams
  useEffect(() => {
    const feed = selectedTowerId ? feedNetwork?.feeds[selectedTowerId] : undefined;
    const lastHop = feed?.hops[feed.hops.length - 1];
    threeLayerRef.current?.syncFeed(showFeedLinks || backhaulOpen ? feedNetwork : null, {
      exaggeration: rfEnv.terrainExaggeration,
      focusHopIds: backhaulOpen && feed ? new Set(feed.hops.map((h) => h.id)) : null,
      tubeHopId: backhaulOpen ? (selectedHopId ?? lastHop?.id ?? null) : null,
      existingOnly: comparisonMode === 'before' && !backhaulOpen,
    });
  }, [
    feedNetwork,
    showFeedLinks,
    backhaulOpen,
    selectedHopId,
    selectedTowerId,
    comparisonMode,
    rfEnv.terrainExaggeration,
    threeVersion,
  ]);

  // 8c. Name the mainland hills and relays in use, and mark any hill that blocks a beam
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    const wanted = new Map<string, { lng: number; lat: number; kind: string; title: string; note: string }>();
    if (feedNetwork && (showFeedLinks || backhaulOpen)) {
      const existingOnly = comparisonMode === 'before' && !backhaulOpen;
      for (const h of feedNetwork.hops) {
        if (existingOnly && !h.assumed) continue;
        for (const n of [h.from, h.to]) {
          if (n.kind === 'source') {
            wanted.set(n.id, { lng: n.lng, lat: n.lat, kind: 'source', title: n.shortName, note: 'Mainland source' });
          } else if (n.kind === 'relay') {
            wanted.set(n.id, {
              lng: n.lng,
              lat: n.lat,
              kind: 'relay',
              title: 'Relay',
              note: `${Math.round(n.groundElevationM)} m ridge`,
            });
          }
        }
        if (h.analysis.status === 'blocked') {
          const s = h.analysis.samples;
          const at = s[Math.round((h.analysis.worstObstructionKm / h.analysis.distanceKm) * (s.length - 1))];
          wanted.set(`block-${h.id}`, {
            lng: at.lng,
            lat: at.lat,
            kind: 'blocked',
            title: 'Hill in the way',
            note: `${Math.ceil(h.analysis.worstObstructionDeficitM)} m too high`,
          });
        }
      }
    }
    for (const [id, m] of feedMarkersRef.current) {
      if (wanted.has(id)) continue;
      m.remove();
      feedMarkersRef.current.delete(id);
    }
    for (const [id, w] of wanted) {
      let m = feedMarkersRef.current.get(id);
      if (!m) {
        const el = document.createElement('div');
        el.className = 'feed-pin';
        el.dataset.kind = w.kind;
        el.innerHTML = '<span class="feed-pin-title"></span><span class="feed-pin-note"></span>';
        m = new maplibregl.Marker({ element: el, anchor: 'top', offset: [0, 10] }).setLngLat([w.lng, w.lat]).addTo(map);
        feedMarkersRef.current.set(id, m);
      }
      m.setLngLat([w.lng, w.lat]);
      m.getElement().querySelector('.feed-pin-title')!.textContent = w.title;
      m.getElement().querySelector('.feed-pin-note')!.textContent = w.note;
    }
    declutterFnRef.current?.();
  }, [mapLoaded, feedNetwork, showFeedLinks, backhaulOpen, comparisonMode]);

  // 9b. Set a tower down exactly: look straight down on the satellite picture and let the tower follow
  // the middle of the screen (the cross and the buttons are in PrecisePlacement)
  useEffect(() => {
    const map = mapRef.current;
    const tower = useSimStore.getState().proposedTowers.find((t) => t.id === preciseTowerId);
    if (!map || !tower) return;
    void loadBarangayOutlines();

    const before = { zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing() };
    const { basemapStyle: basemapBefore, setBasemapStyle } = useSimStore.getState();
    controlsRef.current?.stopCoast();
    map.stop();
    setBasemapStyle('satellite');
    document.documentElement.dataset.placing = 'true';
    // The cross marks the spot; the tower's own label would hide what lies north of it
    const pin = towerMarkersRef.current.get(tower.id)?.getElement();
    if (pin) pin.dataset.placing = 'true';
    threeLayerRef.current?.hideTower(tower.id);
    transientDragState.lng = tower.lng;
    transientDragState.lat = tower.lat;
    transientDragState.groundElevationM = tower.groundElevationM;
    transientDragState.isDragging = true;
    transientDragState.draggingTowerId = tower.id;

    let lastNote = 0;
    const follow = () => {
      const { lng, lat } = map.getCenter();
      const st = useSimStore.getState();
      const groundElevationM = sampleDemElevation(visualDemRef.current ?? st.demGrid, lng, lat);
      Object.assign(transientDragState, { lng, lat, groundElevationM });
      threeLayerRef.current?.moveTowerFast(tower.id, lng, lat, groundElevationM, st.rfEnv.terrainExaggeration);
      const now = performance.now();
      if (now - lastNote > 80) {
        lastNote = now;
        st.setPreciseSpot({ lng, lat, groundElevationM });
      }
    };
    const settle = () => {
      lastNote = 0;
      follow();
      initialRfSigRef.current = null;
      if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);
      triggerGpuSolve(192, { diffStepM: 50, diffMaxSteps: 160 });
      solveFeeds();
    };

    // Nothing may interrupt the flight there, or the cross would start out in the wrong place
    map.dragPan.disable();
    map.touchZoomRotate.disable();
    map.easeTo({
      center: [tower.lng, tower.lat],
      zoom: Math.max(PRECISE_ZOOM, before.zoom),
      pitch: 0,
      duration: 700,
      essential: true,
    });
    let release = () => {
      map.dragPan.enable();
      map.touchZoomRotate.enable();
    };
    const arrive = window.setTimeout(() => {
      map.stop();
      map.jumpTo({ center: [tower.lng, tower.lat], pitch: 0 });
      release = keepMiddleSteady(map);
      useSimStore.getState().setPreciseSpot(transientDragState);
      map.on('move', follow);
      map.on('moveend', settle);
    }, 760);

    return () => {
      window.clearTimeout(arrive);
      map.off('move', follow);
      map.off('moveend', settle);
      release();
      transientDragState.isDragging = false;
      transientDragState.draggingTowerId = null;
      delete document.documentElement.dataset.placing;
      if (pin) delete pin.dataset.placing;
      threeLayerRef.current?.hideTower(null);
      const st = useSimStore.getState();
      st.setBasemapStyle(basemapBefore);
      if (mapRef.current !== map) return;
      const now = st.proposedTowers.find((t) => t.id === tower.id);
      if (!now) return;
      threeLayerRef.current?.moveTowerFast(now.id, now.lng, now.lat, now.groundElevationM, st.rfEnv.terrainExaggeration);
      towerMarkersRef.current.get(now.id)?.setLngLat([now.lng, now.lat]);
      map.easeTo({ center: [now.lng, now.lat], ...before, duration: 700, essential: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preciseTowerId]);

  // 8d. Frame a tower's whole path, leaving room for the panels around the map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !fitRequest || fitRequest.points.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const p of fitRequest.points) bounds.extend(p);
    const { clientWidth: w, clientHeight: h } = map.getContainer();
    const st = useSimStore.getState();
    const wide = w > 900;
    const beside = besidePanel(map, 60);
    if (beside) {
      // The fit is worked out for a map seen from above; tilted, the path takes up about half the height
      const { left, top, right, bottom } = beside.view;
      const sides = Math.max(24, (w - (right - left)) / 2 + 40);
      const ends = Math.max(0, (h - (bottom - top - 50) * 1.8) / 2);
      const cam = map.cameraForBounds(bounds, {
        padding: { top: ends, bottom: ends, left: sides, right: sides },
        bearing: -14,
        maxZoom: 12.6,
      });
      const [x, y] = beside.aim;
      if (cam) map.flyTo({ ...cam, pitch: 60, bearing: -14, offset: [x, y + 20], duration: 1500, essential: true });
      return;
    }
    const cam = map.cameraForBounds(bounds, {
      padding: {
        top: 130,
        bottom: wide ? 130 : h * 0.5,
        left: wide ? (st.backhaulOpen ? Math.min(570, w * 0.42) : 110) : 24,
        right: wide ? 350 : 24,
      },
      bearing: -14,
      maxZoom: 12.6,
    });
    if (cam) map.flyTo({ ...cam, pitch: 60, bearing: -14, duration: 1500, essential: true });
  }, [fitRequest]);

  // 9. Sync Three.js 3D Futuristic Towers, Sector Lobes & Curved-Earth Fresnel Layer
  useEffect(() => {
    const activeDem = demGrid ?? visualDemRef.current;
    const baselineTowers = activeDem ? buildExistingBaselineTowers(activeDem) : [];
    threeLayerRef.current?.syncScene({
      towers: proposedTowers,
      baselineTowers,
      selectedTowerId,
      terrainExaggeration: rfEnv.terrainExaggeration,
      comparisonMode,
      uiTheme,
    });
  }, [
    demGrid,
    visualDemVersion,
    proposedTowers,
    selectedTowerId,
    rfEnv.terrainExaggeration,
    comparisonMode,
    uiTheme,
    threeVersion,
  ]);

  // 10. Interactive Draggable Handles for Proposed Towers (transient 60 fps dragging!)
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;

    const currentIds = new Set(proposedTowers.map((t) => t.id));
    for (const [id, marker] of towerMarkersRef.current.entries()) {
      if (!currentIds.has(id)) {
        marker.remove();
        towerMarkersRef.current.delete(id);
      }
    }

    let lastDragSolve = 0;

    for (const tower of proposedTowers) {
      let marker = towerMarkersRef.current.get(tower.id);
      if (!marker) {
        const el = document.createElement('div');
        el.className = 'spatial-pin-tower';
        el.style.zIndex = '24';
        el.innerHTML = `
          <div class="spatial-pin-callout" title="Drag to move this tower, click to change its settings">
            <span class="tower-dot w-2 h-2 rounded-full shrink-0"></span>
            <span class="tower-name font-medium"></span>
            <span class="tower-meta font-mono-num text-[10px] opacity-70"></span>
          </div>
          <div class="spatial-pin-leader"></div>
          <div class="spatial-pin-anchor"></div>
        `;

        let downX = 0;
        let downY = 0;
        el.addEventListener('pointerdown', (ev) => {
          downX = ev.clientX;
          downY = ev.clientY;
        });
        el.addEventListener('pointerup', (ev) => {
          // A finger's click comes a moment later and would press whatever the opening panel put under it
          if (ev.pointerType === 'touch') return;
          const moved = Math.hypot(ev.clientX - downX, ev.clientY - downY);
          if (moved < 6) {
            ev.stopPropagation();
            useSimStore.getState().selectTower(tower.id);
          }
        });
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          useSimStore.getState().selectTower(tower.id);
        });

        // Lowered by half the dot's height: its middle marks the spot, not its lower edge
        marker = new maplibregl.Marker({ element: el, draggable: true, anchor: 'bottom', offset: [0, 4.5] })
          .setLngLat([tower.lng, tower.lat])
          .addTo(map);

        const onDragStart = () => {
          transientDragState.isDragging = true;
          transientDragState.draggingTowerId = tower.id;
        };

        const onDrag = () => {
          const ll = marker!.getLngLat();
          const st = useSimStore.getState();
          const elev = sampleDemElevation(visualDemRef.current ?? st.demGrid, ll.lng, ll.lat);
          transientDragState.lng = ll.lng;
          transientDragState.lat = ll.lat;
          transientDragState.groundElevationM = elev;

          // O(1) GPU transform update during 60fps drag (zero geometry rebuild!)
          threeLayerRef.current?.moveTowerFast(
            tower.id,
            ll.lng,
            ll.lat,
            elev,
            st.rfEnv.terrainExaggeration
          );

          const now = performance.now();
          if (now - lastDragSolve > 90) {
            lastDragSolve = now;
            initialRfSigRef.current = null;
            if (refineTimerRef.current) window.clearTimeout(refineTimerRef.current);
            triggerGpuSolve(192, { diffStepM: 50, diffMaxSteps: 160 });
            solveFeeds();
          }
        };

        const onDragEnd = () => {
          const ll = marker!.getLngLat();
          const st = useSimStore.getState();
          const elev = sampleDemElevation(visualDemRef.current ?? st.demGrid, ll.lng, ll.lat);
          transientDragState.isDragging = false;
          transientDragState.draggingTowerId = null;
          st.moveTower(tower.id, ll.lng, ll.lat, elev);
        };

        marker.on('dragstart', () => {
          useSimStore.getState().selectTower(tower.id);
          onDragStart();
        });
        marker.on('drag', onDrag);
        marker.on('dragend', onDragEnd);
        attachHoldToMove(map, marker, {
          onPickUp: () => {
            // Not selectTower: on a phone its settings would cover the map being moved over
            useSimStore.setState({ selectedTowerId: tower.id, lastMove: null });
            void loadBarangayOutlines();
            onDragStart();
          },
          onMove: onDrag,
          onDrop: (moved) => {
            const from = useSimStore.getState().proposedTowers.find((t) => t.id === tower.id);
            onDragEnd();
            if (moved && from) useSimStore.getState().noteMove(tower.id, from);
          },
          onSlowTap: () => useSimStore.getState().selectTower(tower.id),
        });

        towerMarkersRef.current.set(tower.id, marker);
      }

      if (!(transientDragState.isDragging && transientDragState.draggingTowerId === tower.id)) {
        marker.setLngLat([tower.lng, tower.lat]);
      }

      const el = marker.getElement();
      const callout = el.querySelector('.spatial-pin-callout') as HTMLElement | null;
      const nameEl = el.querySelector('.tower-name') as HTMLElement | null;
      const metaEl = el.querySelector('.tower-meta') as HTMLElement | null;
      const dot = el.querySelector('.tower-dot') as HTMLElement | null;
      const isSelected = tower.id === selectedTowerId;
      if (nameEl) {
        nameEl.textContent = tower.name.split('—')[0].trim();
      }
      if (metaEl) {
        metaEl.textContent = tower.enabled ? `${tower.heightAglM} m` : 'off';
      }
      if (callout) {
        callout.dataset.selected = isSelected ? 'true' : 'false';
        callout.style.opacity = tower.enabled && comparisonMode !== 'before' ? '1' : '0.42';
        callout.style.transform = isSelected ? 'translateY(-3px)' : 'none';
      }
      if (dot) {
        dot.style.backgroundColor = !tower.enabled
          ? '#64748b'
          : isSelected
          ? 'var(--accent-brass)'
          : 'var(--tower-accent)';
      }
    }
    declutterFnRef.current?.();
  }, [mapLoaded, proposedTowers, selectedTowerId, comparisonMode]);

  // 11. Floating San Pascual & Claveria Barangay Labels with live Coverage %
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;

    const syncMarkers = () => {
      const m = mapRef.current;
      if (!m) return;
      // Labels follow what the map shows: today's numbers in the "Today" view
      const shownScores =
        (comparisonMode === 'before' ? populationServed?.scoresBefore : populationServed?.scoresAfter) ?? [];
      const scoreMap = new Map(shownScores.map((s) => [s.barangay.id, s]));

      for (const brgy of [...BURIAS_BARANGAYS, ...BURIAS_ISLANDS]) {
        // The elevation data, and so the signal map, ends before Claveria's southern tip
        if (brgy.lat < RF_COVERAGE_BOUNDS.minLat) continue;
        let marker = barangayMarkersRef.current.get(brgy.id);
        if (!marker) {
          const el = document.createElement('button');
          el.type = 'button';
          el.className = 'spatial-pin-brgy';
          const shortName = brgy.name.replace('Poblacion District', 'Poblacion');
          el.innerHTML = `
            <span class="spatial-brgy-pill">
              <span class="brgy-dot" style="width:5px;height:5px;border-radius:999px;flex-shrink:0"></span>
              <span style="font-weight:500">${shortName}</span>
              <span class="brgy-pct font-mono-num" style="opacity:0.78"></span>
            </span>
            <span class="spatial-brgy-leader"></span>
          `;
          el.style.display = 'block';
          el.addEventListener('click', (ev) => {
            ev.stopPropagation();
            const st = useSimStore.getState();
            st.setHighlightedBarangayId(brgy.id);
            st.flyToCoords(brgy.lng, brgy.lat, 13.8, 76, -20);
          });
          marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
            .setLngLat([brgy.lng, brgy.lat])
            .addTo(m);
          barangayMarkersRef.current.set(brgy.id, marker);
        }

        const score = scoreMap.get(brgy.id);
        const coveredPct = score ? Math.round((score.usablePeople / score.people) * 100) : 0;
        const tierColor = colorForCoveragePct(coveredPct);

        const el = marker.getElement();
        const dotEl = el.querySelector('.brgy-dot') as HTMLElement | null;
        const pctEl = el.querySelector('.brgy-pct') as HTMLElement | null;
        if (dotEl) {
          dotEl.style.background = tierColor;
          dotEl.style.display = score ? '' : 'none';
        }
        if (pctEl) {
          pctEl.textContent = score ? `${coveredPct}%` : '';
          pctEl.style.display = score ? '' : 'none';
        }
      }
      declutterFnRef.current?.();
    };

    // On first mount, yield initial 44-marker DOM construction by 1 frame so first GPU paint isn't blocked
    if (barangayMarkersRef.current.size === 0) {
      const rafId = window.requestAnimationFrame(syncMarkers);
      return () => window.cancelAnimationFrame(rafId);
    }
    syncMarkers();
  }, [mapLoaded, populationServed, comparisonMode]);

  return (
    <div className="relative h-full w-full overflow-hidden">
      <div ref={containerRef} className="map-stage h-full w-full" aria-label="Burias Island 3D RF Simulation Map" />
      <CameraControlDock
        mapRef={mapRef}
        controlsRef={controlsRef}
        compassNeedleRef={compassNeedleRef}
        tiltBadgeRef={tiltBadgeRef}
      />
    </div>
  );
}
