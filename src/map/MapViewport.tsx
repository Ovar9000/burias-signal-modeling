import { useEffect, useRef, useState } from 'react';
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
import { ThreeTowerLayer } from './ThreeTowerLayer';
import { attachEnhancedMapControls, type CameraControlHandle } from './mapControls';
import { CameraControlDock } from '../components/CameraControlDock';
import { shortTowerName } from '../ui/feedText';
import { colorForCoveragePct } from '../ui/signalLevels';

declare global {
  interface Window {
    __captureBuriasMapPng?: () => Promise<string | null>;
    __BURIAS_MARK__?: (name: string) => void;
    __BURIAS_BOOT__?: {
      visualDem?: Promise<DemGrid | null>;
      initialRf?: Promise<DecodedInitialRfSnapshot | null>;
      contours?: Promise<GeoJSON.FeatureCollection | null>;
      barangays?: Promise<GeoJSON.FeatureCollection | null>;
      roads?: Promise<GeoJSON.FeatureCollection | null>;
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

/**
 * Push an updated HTMLCanvasElement into a MapLibre ImageSource using v6's native
 * `updateImage({ image })` fast path: zero PNG encode/decode AND fires MapSourceDataEvent
 * so MapLibre's 3D Terrain RTT drape cache invalidates immediately.
 */
function upsertCanvasLayer(
  map: maplibregl.Map,
  srcId: string,
  layerId: string,
  canvas: HTMLCanvasElement,
  beforeId: string | undefined,
  opacity = 1
): void {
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

export function MapViewport() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const controlsRef = useRef<CameraControlHandle | null>(null);
  const compassNeedleRef = useRef<SVGSVGElement | null>(null);
  const tiltBadgeRef = useRef<HTMLSpanElement | null>(null);
  const threeLayerRef = useRef<ThreeTowerLayer | null>(null);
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
  const contoursDataRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const [contoursVersion, setContoursVersion] = useState(0);
  const barangaysDataRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const [barangaysVersion, setBarangaysVersion] = useState(0);
  const roadsDataRef = useRef<GeoJSON.FeatureCollection | null>(null);
  const [roadsVersion, setRoadsVersion] = useState(0);
  const [terrainFieldVersion, setTerrainFieldVersion] = useState(0);
  const terrainUrlsRef = useRef<string[]>([]);
  const declutterFnRef = useRef<(() => void) | null>(null);
  const beforeCacheRef = useRef<{ layers: CoverageResult[]; result: CoverageResult } | null>(null);
  const hasSolvedOnceRef = useRef(false);
  const initialRfSigRef = useRef<string | null>(null);

  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const selectedTowerId = useSimStore((s) => s.selectedTowerId);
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

  // 1. Sub-1s boot pipeline: hydrate pre-baked visual DEM, initial RF snapshot & overlays started in index.html
  useEffect(() => {
    let cancelled = false;
    useSimStore.getState().setDemStatus('loading');
    const boot = window.__BURIAS_BOOT__;
    const mountRfSig = buildRfSolveSignature(
      useSimStore.getState().proposedTowers,
      useSimStore.getState().rfEnv
    );

    // Compile GPU terrain shaders (parallel batch-linked) while early-boot workers finish decoding
    if (!gpuTerrainRef.current) {
      gpuTerrainRef.current = GpuTerrainRenderer.create();
    }

    // Critical path A: pre-baked 1024^2 High-Res RF snapshot + exact PopulationServed (zero cold GPU RF stalls)
    loadInitialRfSnapshot()
      .then((snap) => {
        if (cancelled || !snap) return;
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

    // Secondary regional assets (mainland backhaul DEM + 300km MCC515 crowd dataset) start right
    // after visual DEM finishes so they never compete with the critical first-frame assets.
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

      fetch('/data/mcc515_300km.geojson')
        .then((r) => r.json())
        .then((fc) => {
          if (cancelled) return;
          const list: ExistingTowerFeature[] = (fc.features ?? []).map(
            (f: { geometry: { coordinates: [number, number] }; properties: Record<string, unknown> }) => ({
              id: String(f.properties.id),
              lng: f.geometry.coordinates[0],
              lat: f.geometry.coordinates[1],
              mcc: Number(f.properties.mcc ?? 515),
              mnc: Number(f.properties.mnc ?? 2),
              carrier: (f.properties.carrier as ExistingTowerFeature['carrier']) ?? 'Globe',
              radio: (f.properties.radio as ExistingTowerFeature['radio']) ?? '4G LTE',
              rangeM: Number(f.properties.rangeM ?? 4000),
              samples: Number(f.properties.samples ?? 10),
              distanceKm: Number(f.properties.distanceKm ?? 0),
              locality: String(f.properties.locality ?? 'Philippines'),
              bandHint: f.properties.bandHint ? String(f.properties.bandHint) : undefined,
              verification: (f.properties.verification as 'estimated' | 'verified') ?? 'estimated',
              source: String(f.properties.source ?? 'OpenCelliD MCC 515'),
            })
          );
          useSimStore.getState().setExistingTowers(list, {
            snapshotDate: fc.metadata?.snapshotDate ?? '2026-12-17',
            datasetMode: fc.metadata?.datasetMode ?? 'baseline',
            towerCount: list.length,
          });
        })
        .catch((err) => console.warn('Failed to load MCC 515 tower dataset:', err));
    };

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
        startSecondaryLoads();
      })
      .catch((err) => {
        console.warn('Failed to load visual DEM:', err);
        startSecondaryLoads();
      });

    // Critical path C: stitched contours (already clipped to RF_COVERAGE_BOUNDS), barangay boundaries & OSM roads
    (boot?.contours ?? fetch('/data/burias-contours.json').then((r) => (r.ok ? r.json() : null)))
      .then((fc: GeoJSON.FeatureCollection | null) => {
        if (cancelled || !fc) return;
        contoursDataRef.current = fc;
        setContoursVersion((v) => v + 1);
      })
      .catch(() => {
        // Will fall back dynamically once visualDem loads
      });

    (boot?.barangays ?? fetch('/data/burias-barangays.geojson').then((r) => (r.ok ? r.json() : null)))
      .then((fc: GeoJSON.FeatureCollection | null) => {
        if (cancelled || !fc) return;
        barangaysDataRef.current = fc;
        setBarangaysVersion((v) => v + 1);
      })
      .catch((err) => console.warn('Failed to load barangay boundaries:', err));

    (boot?.roads ?? fetch('/data/burias-roads.geojson').then((r) => (r.ok ? r.json() : null)))
      .then((fc: GeoJSON.FeatureCollection | null) => {
        if (cancelled || !fc) return;
        roadsDataRef.current = fc;
        setRoadsVersion((v) => v + 1);
      })
      .catch((err) => console.warn('Failed to load OSM roads:', err));

    return () => {
      cancelled = true;
    };
  }, []);

  // 2. Initialize MapLibre GL JS v6 3D terrain + Three.js Custom Layer
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;
    ensureTerrariumProtocol();

    const initCam = CAMERA_PRESETS[0];
    const map = new maplibregl.Map({
      container: containerRef.current,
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
        antialias: true,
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
            attribution: 'Esri Dark Gray Canvas · AWS Terrarium DEM · OpenStreetMap · NAMRIA/PSA · OpenCelliD',
          },
          'esri-satellite': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 17,
            attribution: 'Esri World Imagery · AWS Terrarium DEM · OpenStreetMap · NAMRIA/PSA · OpenCelliD',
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
          // Clustered MCC 515 existing cell towers (monochrome architectural clusters)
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
              'text-field': ['concat', 'Existing ', ['get', 'carrier'], ' tower'],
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
    });

    map.addControl(new maplibregl.ScaleControl({ maxWidth: 100, unit: 'metric' }), 'bottom-right');
    // Start with the map credits folded behind their (i) button; they unfold on click. This is
    // MapLibre's own folded state: it opens them by itself only while the class is missing.
    const credits = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
    credits?.classList.add('maplibregl-compact');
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

    const threeLayer = new ThreeTowerLayer();
    threeLayerRef.current = threeLayer;

    const initStyleOnce = () => {
      if (mapLoadedRef.current) return;
      mapLoadedRef.current = true;
      window.__BURIAS_MARK__?.('mapStyleLoaded');
      setMapLoaded(true);
      const st = useSimStore.getState();
      map.setTerrain({
        source: 'terrarium-dem',
        exaggeration: st.rfEnv.terrainExaggeration,
      });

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

      // Add Three.js 3D Custom Layer (animated ocean water + towers + beams) on top of terrain
      if (visualDemRef.current) {
        threeLayer.setOceanCoastline(visualDemRef.current);
      }
      const initLook = lookForBasemap(st.basemapStyle);
      const initMapTheme = st.basemapStyle === 'dark-topo' ? 'dark' : st.uiTheme;
      threeLayer.setOceanMode(
        initLook === 'night' ? 'night' : initMapTheme === 'light' ? 'light' : 'dark'
      );
      map.addLayer(threeLayer);

      // On-demand PNG snapshot helper (no preserveDrawingBuffer overhead during normal rendering)
      window.__captureBuriasMapPng = () =>
        new Promise<string | null>((resolve) => {
          try {
            map.once('render', () => {
              try {
                resolve(map.getCanvas().toDataURL('image/png'));
              } catch {
                resolve(null);
              }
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

    // Click individual existing tower to show Estimated vs Verified disclaimer popup (XSS-safe DOM nodes)
    map.on('click', 'existing-unclustered-point', (e) => {
      const feat = e.features?.[0];
      if (!feat) return;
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
      title.textContent = `${String(p.carrier ?? 'Unknown')} · ${String(p.radio ?? '')}`;

      const badge = document.createElement('div');
      badge.style.marginBottom = '4px';
      badge.style.fontWeight = '600';
      badge.style.color = isVerified ? '#facc15' : '#94a3b8';
      badge.textContent = isVerified
        ? 'VERIFIED IMPORT'
        : 'ESTIMATED (Crowdsourced MCC 515)';

      const loc = document.createElement('div');
      loc.style.color = '#cbd5e1';
      loc.textContent = String(p.locality ?? '');

      const meta = document.createElement('div');
      meta.style.color = '#94a3b8';
      meta.style.marginTop = '4px';
      meta.style.fontSize = '11px';
      meta.textContent = `${coords[1].toFixed(4)}° N, ${coords[0].toFixed(4)}° E · ${String(p.distanceKm ?? '?')} km from San Pascual`;

      const src = document.createElement('div');
      src.style.color = '#94a3b8';
      src.style.fontSize = '11px';
      src.style.marginTop = '2px';
      src.textContent = `Source: ${String(p.source ?? 'OpenCelliD MCC 515')}`;

      root.append(title, badge, loc, meta, src);

      new maplibregl.Popup({ closeButton: true, maxWidth: '280px' })
        .setLngLat(coords)
        .setDOMContent(root)
        .addTo(map);
    });

    // Click on terrain to place a tower OR click directly on a 3D proposed tower spire to select & edit it
    map.on('click', (e) => {
      const st = useSimStore.getState();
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
    const declutterLabels = () => {
      declutterQueued = false;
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
      requestAnimationFrame(declutterLabels);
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
    map.on('resize', queueDeclutter);
    map.on('sourcedata', (ev) => {
      if (ev.sourceId === 'terrarium-dem') {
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

    return () => {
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
      map.remove();
      mapRef.current = null;
      mapLoadedRef.current = false;
      setMapLoaded(false);
    };
  }, []);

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
      duration: 1100,
      essential: true,
    });
  }, [cameraRequest]);

  // 4. Sync terrain exaggeration, basemap (Dark Topo / Relief / Satellite) & Light/Dark sky
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    map.setTerrain({
      source: 'terrarium-dem',
      exaggeration: rfEnv.terrainExaggeration,
    });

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
      map.setPaintProperty('rf-coverage-layer', 'raster-opacity', rfEnv.heatmapOpacity);
    }
    // Atmospheric depth: sweeping horizon sky & mist so eye-level vistas feel grand and expansive.
    try {
      map.setSky(
        isLight
          ? {
              'sky-color': '#5c9cd1',
              'sky-horizon-blend': 0.6,
              'horizon-color': '#f4efe6',
              'horizon-fog-blend': 0.78,
              'fog-color': '#cde0ed',
              'fog-ground-blend': 0.62,
            }
          : {
              'sky-color': '#050e19',
              'sky-horizon-blend': 0.68,
              'horizon-color': '#385f7c',
              'horizon-fog-blend': 0.78,
              'fog-color': '#142c40',
              'fog-ground-blend': 0.64,
            }
      );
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
  ]);

  // 4b-2. Attach pre-baked NAMRIA/PSA barangay boundaries & OpenStreetMap roads in staggered micro-slices
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !barangaysDataRef.current) return;
    const data = barangaysDataRef.current;
    const id = window.setTimeout(() => {
      if (!mapRef.current) return;
      const src = mapRef.current.getSource('burias-barangays') as maplibregl.GeoJSONSource | undefined;
      src?.setData(data);
    }, 35);
    return () => window.clearTimeout(id);
  }, [mapLoaded, barangaysVersion]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !roadsDataRef.current) return;
    const data = roadsDataRef.current;
    const id = window.setTimeout(() => {
      if (!mapRef.current) return;
      const src = mapRef.current.getSource('burias-roads') as maplibregl.GeoJSONSource | undefined;
      src?.setData(data);
    }, 70);
    return () => window.clearTimeout(id);
  }, [mapLoaded, roadsVersion]);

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

  // 4b. Attach pre-baked stitched contours in its own staggered slice so first paint stays unblocked
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;
    const id = window.setTimeout(() => {
      const m = mapRef.current;
      if (!m) return;
      const contourSrc = m.getSource('burias-contours') as maplibregl.GeoJSONSource | undefined;
      if (!contourSrc) return;
      if (contoursDataRef.current) {
        contourSrc.setData(contoursDataRef.current);
        window.__BURIAS_MARK__?.('contoursReady');
      } else if (visualDemRef.current) {
        const contours = buildTopographicContours(visualDemRef.current, RF_COVERAGE_BOUNDS, 860, 712);
        contoursDataRef.current = contours;
        contourSrc.setData(contours);
        window.__BURIAS_MARK__?.('contoursReady');
      }
    }, 115);
    return () => window.clearTimeout(id);
  }, [mapLoaded, contoursVersion, visualDemVersion]);

  // 4c. Prepare GPU TerrainField immediately once visual DEM arrives (runs offscreen BEFORE mapStyleLoaded!)
  useEffect(() => {
    const visualDem = visualDemRef.current;
    if (!visualDem) return;

    if (!gpuTerrainRef.current) {
      gpuTerrainRef.current = GpuTerrainRenderer.create();
    }
    const gpu = gpuTerrainRef.current;
    if (gpu) {
      gpu.prepareField(visualDem);
      window.__BURIAS_MARK__?.('terrainFieldReady');
      setTerrainFieldVersion((v) => v + 1);
      return;
    }

    // CPU fallback if browser lacks WebGL2 float color buffers
    terrainFieldRef.current = buildTerrainField(visualDem);
    window.__BURIAS_MARK__?.('terrainFieldReady');
    setTerrainFieldVersion((v) => v + 1);
  }, [visualDemVersion]);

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
      return;
    }

    // CPU fallback path
    const field = terrainFieldRef.current;
    if (!field) return;
    let cancelled = false;

    const upsert = (srcId: string, layerId: string, url: string, beforeId: string | undefined) => {
      const existing = map.getSource(srcId) as maplibregl.ImageSource | undefined;
      if (!url) {
        if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', 'none');
        return;
      }
      if (existing) {
        existing.updateImage({ url, coordinates: RF_IMAGE_COORDS });
      } else {
        map.addSource(srcId, { type: 'image', url, coordinates: RF_IMAGE_COORDS });
        map.addLayer(
          {
            id: layerId,
            type: 'raster',
            source: srcId,
            paint: {
              'raster-opacity': 1,
              'raster-fade-duration': 0,
              'raster-resampling': 'linear',
            },
          },
          beforeId && map.getLayer(beforeId) ? beforeId : undefined
        );
      }
      map.setLayoutProperty(layerId, 'visibility', 'visible');
    };

    Promise.all([
      renderTerrainBase(field, look, mapTheme, rfEnv.dramaticRelief),
      renderTerrainShading(field, look, mapTheme, rfEnv.dramaticRelief),
    ]).then(([baseUrl, shadeUrl]) => {
      if (cancelled || !mapRef.current) {
        [baseUrl, shadeUrl].forEach((u) => u.startsWith('blob:') && URL.revokeObjectURL(u));
        return;
      }
      upsert(
        'burias-relief-src',
        'burias-relief-layer',
        baseUrl,
        map.getLayer('rf-coverage-layer') ? 'rf-coverage-layer' : 'distance-rings-line'
      );
      upsert('burias-microrelief-src', 'burias-microrelief-layer', shadeUrl, 'burias-coastline-line');
      window.__BURIAS_MARK__?.('terrainVisualsReady');

      const old = terrainUrlsRef.current;
      terrainUrlsRef.current = [baseUrl, shadeUrl].filter((u) => u.startsWith('blob:'));
      window.setTimeout(() => old.forEach((u) => URL.revokeObjectURL(u)), 4000);
    });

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
            existingFilters.radios[t.radio] &&
            existingFilters.verification[t.verification]
        )
      : [];

    const geojson: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: filtered.map((t) => ({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [t.lng, t.lat] },
        properties: { ...t },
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
        return;
      }
    }

    // CPU fallback (only before GPU field is ready or on non-float-FBO devices)
    const field = terrainFieldRef.current;
    const res = mode === 'before' ? before : after;
    const url = res
      ? field
        ? renderSignalTint(field, res.rsrpGrid, res.width, res.height, look)
        : res.imageDataUrl || renderRsrpToDataUrl(res.rsrpGrid, res.width, res.height, undefined, res.landMask)
      : '';
    if (!url) return;

    const existing = map.getSource('rf-coverage-src') as maplibregl.ImageSource | undefined;
    if (existing && 'updateImage' in existing) {
      existing.updateImage({ url, coordinates: RF_IMAGE_COORDS });
    } else {
      if (existing) {
        if (map.getLayer('rf-coverage-layer')) map.removeLayer('rf-coverage-layer');
        map.removeSource('rf-coverage-src');
      }
      map.addSource('rf-coverage-src', {
        type: 'image',
        url,
        coordinates: RF_IMAGE_COORDS,
      });
      const beforeLayer = map.getLayer('burias-microrelief-layer')
        ? 'burias-microrelief-layer'
        : map.getLayer('distance-rings-line')
        ? 'distance-rings-line'
        : undefined;
      map.addLayer(
        {
          id: 'rf-coverage-layer',
          type: 'raster',
          source: 'rf-coverage-src',
          paint: {
            'raster-opacity': opacity,
            'raster-fade-duration': 0,
            'raster-resampling': 'linear',
          },
        },
        beforeLayer
      );
    }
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
        window.__BURIAS_MARK__?.('rfSolved');

        const cur = useSimStore.getState();
        if (mapRef.current) {
          updateHeatmapSource(
            mapRef.current,
            cur.beforeCoverage ?? beforeRes,
            afterRes,
            cur.comparisonMode,
            cur.rfEnv.heatmapOpacity
          );
        }
      })
      .catch((err) => {
        console.warn('RF GPU solve error:', err);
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
      rfEnv.heatmapOpacity
    );
  }, [
    mapLoaded,
    comparisonMode,
    beforeCoverage,
    afterCoverage,
    rfEnv.heatmapOpacity,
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

  // 8d. Frame a tower's whole path, leaving room for the panels around the map
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !fitRequest || fitRequest.points.length === 0) return;
    const bounds = new maplibregl.LngLatBounds();
    for (const p of fitRequest.points) bounds.extend(p);
    const { clientWidth: w, clientHeight: h } = map.getContainer();
    const st = useSimStore.getState();
    const wide = w > 900;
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

        marker = new maplibregl.Marker({ element: el, draggable: true, anchor: 'bottom' })
          .setLngLat([tower.lng, tower.lat])
          .addTo(map);

        marker.on('dragstart', () => {
          useSimStore.getState().selectTower(tower.id);
          transientDragState.isDragging = true;
          transientDragState.draggingTowerId = tower.id;
        });

        marker.on('drag', () => {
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
        });

        marker.on('dragend', () => {
          const ll = marker!.getLngLat();
          const st = useSimStore.getState();
          const elev = sampleDemElevation(visualDemRef.current ?? st.demGrid, ll.lng, ll.lat);
          transientDragState.isDragging = false;
          transientDragState.draggingTowerId = null;
          st.moveTower(tower.id, ll.lng, ll.lat, elev);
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
    <div className="relative h-screen w-screen overflow-hidden">
      <div ref={containerRef} className="h-full w-full" aria-label="Burias Island 3D RF Simulation Map" />
      <CameraControlDock
        mapRef={mapRef}
        controlsRef={controlsRef}
        compassNeedleRef={compassNeedleRef}
        tiltBadgeRef={tiltBadgeRef}
      />
    </div>
  );
}
