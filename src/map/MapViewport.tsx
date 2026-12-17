import { useEffect, useRef, useState } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { BURIAS_BARANGAYS } from '../data/barangays';
import { CAMERA_PRESETS, STANDARD_SITE } from '../data/presets';
import { analyzeBackhaulLink } from '../rf/backhaul';
import { BURIAS_CENTER } from '../rf/constants';
import {
  BURIAS_ISLAND_HIRES_BOUNDS,
  BURIAS_REGIONAL_DEM_BOUNDS,
  loadDemGrid,
  sampleDemElevation,
  type DemGrid,
} from '../rf/demLoader';
import {
  computeBarangayScores,
  renderRsrpToDataUrl,
  sampleCoverageRsrp,
  sharedGpuSolver,
  type CoverageResult,
} from '../rf/gpuSolver';
import {
  transientDragState,
  useSimStore,
} from '../store/useSimStore';
import type { ExistingTowerFeature, ProposedTower } from '../types/rf';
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
import { colorForCoveragePct } from '../ui/signalLevels';

declare global {
  interface Window {
    __captureBuriasMapPng?: () => string | null;
  }
}

let protocolRegistered = false;

/**
 * Register a hybrid MapLibre tile protocol that serves pre-cached local AWS Terrarium
 * DEM PNG tiles from `/data/dem-pack/{z}/{x}/{y}.png` first (offline LGU demo ready),
 * transparently falling back to live AWS S3 for zooms outside the local pack.
 */
function ensureTerrariumProtocol(): void {
  if (protocolRegistered) return;
  protocolRegistered = true;
  maplibregl.setWorkerUrl(maplibreWorkerUrl);

  maplibregl.addProtocol('terrarium-hybrid', async (params) => {
    const rel = params.url.replace('terrarium-hybrid://', '');
    try {
      const localResp = await fetch(`/data/dem-pack/${rel}`);
      if (localResp.ok) {
        const ct = localResp.headers.get('content-type') ?? '';
        if (ct.includes('image')) {
          const buf = await localResp.arrayBuffer();
          return { data: buf };
        }
      }
    } catch {
      // Fall back to AWS live
    }
    try {
      const awsResp = await fetch(
        `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${rel}`
      );
      if (awsResp.ok) {
        const buf = await awsResp.arrayBuffer();
        return { data: buf };
      }
    } catch {
      // Offline fallback outside pre-cached region: return 1x1 zero-elevation terrarium PNG
    }
    // 1x1 transparent/sea-level terrarium pixel (R=128, G=0, B=0 => 0 m)
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = 'rgb(128,0,0)';
    ctx.fillRect(0, 0, 1, 1);
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/png'));
    const data = blob ? await blob.arrayBuffer() : new ArrayBuffer(0);
    return { data };
  });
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

/**
 * Existing baseline towers on Burias Island used for the "Before (Current Existing Only)"
 * coverage benchmark AND 3D baseline tower rendering.
 * Models the 3 verified inland San Pascual Poblacion towers (Globe 4G LTE, Smart 4G LTE, Smart 3G)
 * plus Claveria Poblacion — matching mcc515_300km.geojson with zero hallucinated coastal/Laurente pins.
 *
 * Radio settings are standard macro-site values (STANDARD_SITE in data/presets.ts), since the operators'
 * exact settings are not public; proposed towers default to the same setup. The 850 MHz layer uses
 * 20 W (43 dBm) and a direction-averaged 12 dBi (real panels ~15.5 dBi, directions unknown).
 * Checked against field reports: low-data signal on the ferry out to ~16-19 km at sea (model: ~21 km),
 * and no service in Laurente, Makahoy or San Rafael (blocked by the hills).
 */
function buildExistingBaselineTowers(dem: DemGrid): ProposedTower[] {
  const STANDARD_1800 = {
    bandId: STANDARD_SITE.bandId,
    freqMHz: STANDARD_SITE.frequencyMHz,
    txPowerDbm: STANDARD_SITE.txPowerDbm,
    gainDbi: STANDARD_SITE.antenna.gainDbi,
    vbwDeg: STANDARD_SITE.antenna.verticalBeamwidthDeg,
  };
  const sites = [
    {
      id: 'existing-sp-globe-lte',
      name: 'Existing Globe 4G LTE (Poblacion Inland)',
      lng: 122.98177,
      lat: 13.13096,
      heightAglM: 28,
      ...STANDARD_1800,
      color: '#38bdf8',
    },
    {
      id: 'existing-sp-smart-lte',
      name: 'Existing Smart 4G LTE (Poblacion Inland)',
      lng: 122.98409,
      lat: 13.12852,
      heightAglM: 30,
      ...STANDARD_1800,
      color: '#34d399',
    },
    {
      id: 'existing-sp-smart-3g',
      name: 'Existing Smart 3G (Poblacion Inland)',
      lng: 122.98101,
      lat: 13.13017,
      heightAglM: 25,
      bandId: 'lte-b5-850',
      freqMHz: 850,
      txPowerDbm: 43,
      gainDbi: 12.0,
      vbwDeg: 12,
      color: '#10b981',
    },
    {
      id: 'existing-claveria-pob',
      name: 'Existing Claveria Poblacion (Baseline)',
      lng: 123.2457,
      lat: 12.9029,
      heightAglM: 32,
      ...STANDARD_1800,
      color: '#94a3b8',
    },
  ];
  return sites.map((s) => ({
    id: s.id,
    name: s.name,
    lng: s.lng,
    lat: s.lat,
    groundElevationM: Math.round(sampleDemElevation(dem, s.lng, s.lat)),
    heightAglM: s.heightAglM,
    structureType: 'lattice',
    bandId: s.bandId,
    frequencyMHz: s.freqMHz,
    txPowerDbm: s.txPowerDbm,
    feederLossDb: STANDARD_SITE.feederLossDb,
    mimoGainDb: 0,
    rxSensitivityDbm: -110,
    fadeMarginDb: STANDARD_SITE.fadeMarginDb,
    typhoonExposureNote: '',
    sectors: [
      {
        id: `${s.id}-omni`,
        label: 'Existing Baseline',
        azimuthDeg: 0,
        horizontalBeamwidthDeg: 360,
        verticalBeamwidthDeg: s.vbwDeg,
        gainDbi: s.gainDbi,
        mechanicalTiltDeg: STANDARD_SITE.antenna.mechanicalTiltDeg,
        electricalTiltDeg: STANDARD_SITE.antenna.electricalTiltDeg,
        enabled: true,
      },
    ],
    enabled: true,
    show3DLobes: false,
    color: s.color,
  }));
}

/**
 * Composite Before (left of screen split) and After (right of screen split) RSRP grids
 * into a single draped PNG image aligned to the viewport's split-screen divider.
 */
function compositeSplitCoverage(
  before: CoverageResult,
  after: CoverageResult,
  splitPercent: number,
  map: maplibregl.Map
): Float32Array {
  const width = after.width;
  const height = after.height;
  const splitX = (map.getCanvas().clientWidth * splitPercent) / 100;
  const { minLng, maxLng, minLat, maxLat } = after.bounds;

  // Approximate screen X as a fast bilinear field across the 4 corners of the coverage grid
  const pTL = map.project([minLng, maxLat]).x;
  const pTR = map.project([maxLng, maxLat]).x;
  const pBL = map.project([minLng, minLat]).x;
  const pBR = map.project([maxLng, minLat]).x;

  const blended = new Float32Array(width * height);
  const bW = before.width;
  const bH = before.height;

  for (let row = 0; row < height; row++) {
    const v = row / Math.max(height - 1, 1);
    const leftX = pTL + (pBL - pTL) * v;
    const rightX = pTR + (pBR - pTR) * v;
    const bRow = Math.min(bH - 1, Math.round(v * (bH - 1)));

    for (let col = 0; col < width; col++) {
      const u = col / Math.max(width - 1, 1);
      const sx = leftX + (rightX - leftX) * u;
      if (sx < splitX) {
        const bCol = Math.min(bW - 1, Math.round(u * (bW - 1)));
        blended[row * width + col] = before.rsrpGrid[bRow * bW + bCol];
      } else {
        blended[row * width + col] = after.rsrpGrid[row * width + col];
      }
    }
  }
  return blended;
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
  const threeLayerRef = useRef<ThreeTowerLayer | null>(null);
  const towerMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const barangayMarkersRef = useRef<Map<string, maplibregl.Marker>>(new Map());
  const solveTimerRef = useRef<number | null>(null);
  const solveSeqRef = useRef(0);
  const mapLoadedRef = useRef(false);
  const [mapLoaded, setMapLoaded] = useState(false);
  const terrainFieldRef = useRef<TerrainField | null>(null);
  const [terrainFieldVersion, setTerrainFieldVersion] = useState(0);
  const terrainUrlsRef = useRef<string[]>([]);

  const proposedTowers = useSimStore((s) => s.proposedTowers);
  const selectedTowerId = useSimStore((s) => s.selectedTowerId);
  const rfEnv = useSimStore((s) => s.rfEnv);
  const demGrid = useSimStore((s) => s.demGrid);
  const existingTowers = useSimStore((s) => s.existingTowers);
  const importedTowers = useSimStore((s) => s.importedTowers);
  const existingFilters = useSimStore((s) => s.existingFilters);
  const backhaul = useSimStore((s) => s.backhaul);
  const backhaulOpen = useSimStore((s) => s.backhaulOpen);
  const backhaulAnalysisPrimary = useSimStore((s) => s.backhaulAnalysisPrimary);
  const backhaulAnalysisHop2 = useSimStore((s) => s.backhaulAnalysisHop2);
  const comparisonMode = useSimStore((s) => s.comparisonMode);
  const splitPercent = useSimStore((s) => s.splitPercent);
  const basemapStyle = useSimStore((s) => s.basemapStyle);
  const uiTheme = useSimStore((s) => s.uiTheme);
  const cameraRequest = useSimStore((s) => s.cameraRequest);
  const placementMode = useSimStore((s) => s.placementMode);
  const appMode = useSimStore((s) => s.appMode);
  const afterCoverage = useSimStore((s) => s.afterCoverage);
  const beforeCoverage = useSimStore((s) => s.beforeCoverage);
  const barangayScoresAfter = useSimStore((s) => s.barangayScoresAfter);
  const barangayScoresBefore = useSimStore((s) => s.barangayScoresBefore);

  // 1. Load offline/hybrid Terrarium DEM Grid & 300 km MCC 515 tower dataset on mount
  useEffect(() => {
    let cancelled = false;
    useSimStore.getState().setDemStatus('loading');

    loadDemGrid(BURIAS_REGIONAL_DEM_BOUNDS, 2048, 2048, 12, {
      bounds: BURIAS_ISLAND_HIRES_BOUNDS,
      zoom: 13,
    })
      .then((grid) => {
        if (cancelled) return;
        useSimStore.getState().setDemGrid(grid);

        // Snap starter proposed towers and backhaul donor/repeater to real DEM elevations!
        const st = useSimStore.getState();
        st.proposedTowers.forEach((t) => {
          const elev = Math.round(sampleDemElevation(grid, t.lng, t.lat));
          if (Math.abs(elev - t.groundElevationM) > 1) {
            st.updateTower(t.id, { groundElevationM: elev });
          }
        });
        const donorElev = Math.round(
          sampleDemElevation(grid, st.backhaul.donor.lng, st.backhaul.donor.lat)
        );
        const repElev = Math.round(
          sampleDemElevation(grid, st.backhaul.repeater.lng, st.backhaul.repeater.lat)
        );
        st.setBackhaul({
          donor: { ...st.backhaul.donor, groundElevationM: donorElev },
          repeater: { ...st.backhaul.repeater, groundElevationM: repElev },
        });
      })
      .catch(() => {
        if (!cancelled) useSimStore.getState().setDemStatus('error');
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
      maxPitch: 80,
      attributionControl: { compact: true },
      canvasContextAttributes: {
        antialias: true,
        preserveDrawingBuffer: true,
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
            attribution: 'Esri Dark Gray Canvas · AWS Mapzen Terrarium DEM · OpenCelliD MCC 515',
          },
          'carto-light': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 16,
            attribution: 'Esri Light Gray Canvas · AWS Mapzen Terrarium DEM · OpenCelliD MCC 515',
          },
          'esri-satellite': {
            type: 'raster',
            tiles: [
              'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            ],
            tileSize: 256,
            maxzoom: 17,
            attribution: 'Esri World Imagery · AWS Mapzen Terrarium DEM · OpenCelliD MCC 515',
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
            paint: {
              'raster-brightness-max': 0.78,
              'raster-contrast': 0.22,
              'raster-saturation': -0.2,
            },
          },
          {
            id: 'light-topo-layer',
            type: 'raster',
            source: 'carto-light',
            layout: { visibility: 'none' },
            paint: {
              'raster-brightness-max': 0.94,
              'raster-contrast': 0.12,
            },
          },
          {
            id: 'satellite-layer',
            type: 'raster',
            source: 'esri-satellite',
            layout: { visibility: 'none' },
            paint: {
              'raster-brightness-max': 0.78,
              'raster-saturation': -0.32,
              'raster-contrast': 0.16,
            },
          },
          {
            id: 'terrain-hillshade',
            type: 'hillshade',
            source: 'terrarium-hillshade',
            paint: {
              'hillshade-exaggeration': 0.72,
              'hillshade-shadow-color': '#040a10',
              'hillshade-highlight-color': '#b8d0e0',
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
            minzoom: 11.4,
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

    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-left');

    const threeLayer = new ThreeTowerLayer();
    threeLayerRef.current = threeLayer;

    map.on('load', () => {
      mapLoadedRef.current = true;
      setMapLoaded(true);
      const st = useSimStore.getState();
      map.setTerrain({
        source: 'terrarium-dem',
        exaggeration: st.rfEnv.terrainExaggeration,
      });

      // Deep maritime nocturnal sky dome
      try {
        map.setSky({
          'sky-color': '#060d14',
          'sky-horizon-blend': 0.48,
          'horizon-color': '#112230',
          'horizon-fog-blend': 0.52,
          'fog-color': '#0b1824',
          'fog-ground-blend': 0.22,
        });
      } catch {
        // Ignore if environment lacks sky shader support
      }

      // Add Three.js 3D Custom Layer on top of terrain
      map.addLayer(threeLayer);

      // Expose PNG snapshot helper for Export panel
      window.__captureBuriasMapPng = () => {
        try {
          return map.getCanvas().toDataURL('image/png');
        } catch {
          return null;
        }
      };
    });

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
      meta.style.fontFamily = '"IBM Plex Mono", monospace';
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
        const elev = sampleDemElevation(st.demGrid, e.lngLat.lng, e.lngLat.lat);
        st.addTower(e.lngLat.lng, e.lngLat.lat, elev);
        return;
      }
      // Screen-space hit-test around each proposed tower's base & vertical 3D spire silhouette
      let hitId: string | null = null;
      let bestDist = Infinity;
      for (const t of st.proposedTowers) {
        const pt = map.project([t.lng, t.lat]);
        const dx = Math.abs(e.point.x - pt.x);
        const dy = pt.y - e.point.y; // positive when clicking upward along the spire
        if (dx <= 34 && dy >= -22 && dy <= 95) {
          const score = dx + Math.abs(dy - 24) * 0.4;
          if (score < bestDist) {
            bestDist = score;
            hitId = t.id;
          }
        }
      }
      if (hitId) {
        st.selectTower(hitId);
      }
    });

    // Live cursor telemetry (coordinates, DEM AMSL elevation, and live RSRP dBm probe)
    let lastMove = 0;
    map.on('mousemove', (e) => {
      const now = performance.now();
      if (now - lastMove < 50) return;
      lastMove = now;
      const st = useSimStore.getState();
      const elev = sampleDemElevation(st.demGrid, e.lngLat.lng, e.lngLat.lat);
      const rsrp = sampleCoverageRsrp(st.afterCoverage, e.lngLat.lng, e.lngLat.lat);
      const beforeRsrp = sampleCoverageRsrp(st.beforeCoverage, e.lngLat.lng, e.lngLat.lat);
      st.setCursorTelemetry({
        lng: e.lngLat.lng,
        lat: e.lngLat.lat,
        elevationM: Math.round(elev),
        rsrpDbm: Math.round(rsrp * 10) / 10,
        beforeRsrpDbm: Math.round(beforeRsrp * 10) / 10,
      });
    });

    map.on('mouseout', () => {
      useSimStore.getState().setCursorTelemetry(null);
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
      }
      for (const m of barangayMarkersRef.current.values()) {
        const el = m.getElement();
        const pill = el.querySelector('.spatial-brgy-pill');
        let visible = showPins;
        if (visible && pill) {
          const r = pill.getBoundingClientRect();
          if (overlaps(r)) visible = false;
          else placed.push(r);
        }
        el.style.opacity = visible ? '1' : '0';
        el.style.pointerEvents = visible ? 'auto' : 'none';
      }
    };
    const queueDeclutter = () => {
      if (declutterQueued) return;
      declutterQueued = true;
      requestAnimationFrame(declutterLabels);
    };
    map.on('render', queueDeclutter);

    // Re-composite split-screen overlay when camera moves in split mode
    map.on('move', () => {
      const st = useSimStore.getState();
      if (st.comparisonMode === 'split' && st.beforeCoverage && st.afterCoverage) {
        updateHeatmapSource(map, st.beforeCoverage, st.afterCoverage, 'split', st.splitPercent, st.rfEnv.heatmapOpacity);
      }
    });

    mapRef.current = map;

    return () => {
      window.__captureBuriasMapPng = undefined;
      for (const m of towerMarkersRef.current.values()) m.remove();
      towerMarkersRef.current.clear();
      for (const m of barangayMarkersRef.current.values()) m.remove();
      barangayMarkersRef.current.clear();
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
    map.getCanvas().style.cursor = placementMode ? 'crosshair' : '';
  }, [placementMode]);

  // 3. Camera fly-to presets
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !cameraRequest) return;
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

    const isLight = uiTheme === 'light';
    const look = lookForBasemap(basemapStyle);
    const setVis = (id: string, on: boolean) => {
      if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    };
    const setPaint = (id: string, prop: Parameters<maplibregl.Map['setPaintProperty']>[1], value: Parameters<maplibregl.Map['setPaintProperty']>[2]) => {
      if (map.getLayer(id)) map.setPaintProperty(id, prop, value);
    };

    // Base imagery. Terrain look: dimmed satellite gives real surroundings (mainland, open
    // sea) around the drawn island. Night chart: Esri gray canvas. Satellite: full imagery.
    setPaint('ocean-bg', 'background-color', isLight && look === 'night' ? '#d5e2ea' : '#071018');
    setVis('dark-topo-layer', look === 'night' && !isLight);
    setVis('light-topo-layer', look === 'night' && isLight);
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

    // MapLibre's tile hillshade only matters outside the drawn island area.
    setPaint('terrain-hillshade', 'hillshade-exaggeration', look === 'night' ? 0.45 : 0.2);
    setPaint('terrain-hillshade', 'hillshade-highlight-color', isLight ? '#ffffff' : '#9fb4c2');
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
            minor: isLight ? 'rgba(16, 32, 46, 0.22)' : 'rgba(226, 240, 250, 0.22)',
            major: isLight ? 'rgba(146, 64, 14, 0.5)' : 'rgba(242, 206, 126, 0.6)',
            peak: isLight ? '#78350f' : '#f5d990',
            halo: isLight ? '#f8f5ed' : '#071018',
            coast: isLight ? 'rgba(14, 116, 144, 0.7)' : 'rgba(130, 224, 248, 0.75)',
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
    setPaint('burias-relief-layer', 'raster-opacity', 1);
    setPaint('burias-microrelief-layer', 'raster-opacity', 1);
    if (map.getLayer('rf-coverage-layer')) {
      map.setPaintProperty('rf-coverage-layer', 'raster-opacity', rfEnv.heatmapOpacity);
    }
    // Atmospheric depth: hazy horizon so the 3D island sits in space instead of on black.
    try {
      map.setSky(
        isLight
          ? {
              'sky-color': '#a9c9de',
              'sky-horizon-blend': 0.55,
              'horizon-color': '#eef3f2',
              'horizon-fog-blend': 0.6,
              'fog-color': '#d8e5ec',
              'fog-ground-blend': 0.35,
            }
          : {
              'sky-color': '#0b1826',
              'sky-horizon-blend': 0.6,
              'horizon-color': '#2a4458',
              'horizon-fog-blend': 0.65,
              'fog-color': '#132636',
              'fog-ground-blend': 0.4,
            }
      );
    } catch {
      // ignore
    }
  }, [
    mapLoaded,
    rfEnv.terrainExaggeration,
    rfEnv.showContours,
    rfEnv.heatmapOpacity,
    basemapStyle,
    uiTheme,
  ]);

  // 4b. Synthesize seamless high-res shaded relief + coastal bathymetry & vector contours from z=13 DEM
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded || !demGrid) return;

    let cancelled = false;
    // Tiles are already cached by the solver grid load, so this is mostly resampling.
    loadDemGrid(RF_COVERAGE_BOUNDS, VISUAL_DEM_SIZE.width, VISUAL_DEM_SIZE.height, 12, {
      bounds: BURIAS_ISLAND_HIRES_BOUNDS,
      zoom: 13,
    }).then((visualDem) => {
      if (cancelled) return;
      terrainFieldRef.current = buildTerrainField(visualDem);
      setTerrainFieldVersion((v) => v + 1);
      const contours = buildTopographicContours(visualDem, RF_COVERAGE_BOUNDS, 860, 712);
      const contourSrc = map.getSource('burias-contours') as maplibregl.GeoJSONSource | undefined;
      contourSrc?.setData(contours);
    });
    return () => {
      cancelled = true;
    };
  }, [mapLoaded, demGrid]);

  useEffect(() => {
    const map = mapRef.current;
    const field = terrainFieldRef.current;
    if (!map || !mapLoaded || !field) return;
    let cancelled = false;
    const look = lookForBasemap(basemapStyle);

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
      renderTerrainBase(field, look, uiTheme, rfEnv.dramaticRelief),
      renderTerrainShading(field, look, uiTheme, rfEnv.dramaticRelief),
    ]).then(([baseUrl, shadeUrl]) => {
      if (cancelled || !mapRef.current) {
        [baseUrl, shadeUrl].forEach((u) => u.startsWith('blob:') && URL.revokeObjectURL(u));
        return;
      }
      // 1. Ground + sea under the signal colors
      upsert(
        'burias-relief-src',
        'burias-relief-layer',
        baseUrl,
        map.getLayer('rf-coverage-layer') ? 'rf-coverage-layer' : 'distance-rings-line'
      );
      // 2. Sun and valley shading above the signal colors, below lines and labels
      upsert('burias-microrelief-src', 'burias-microrelief-layer', shadeUrl, 'burias-coastline-line');

      // Free the previous images once MapLibre has the new ones.
      const old = terrainUrlsRef.current;
      terrainUrlsRef.current = [baseUrl, shadeUrl].filter((u) => u.startsWith('blob:'));
      window.setTimeout(() => old.forEach((u) => URL.revokeObjectURL(u)), 4000);
    });

    return () => {
      cancelled = true;
    };
  }, [mapLoaded, terrainFieldVersion, uiTheme, basemapStyle, rfEnv.dramaticRelief]);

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

  // 6. Helper to update MapLibre draped RF heatmap raster image
  function updateHeatmapSource(
    map: maplibregl.Map,
    before: CoverageResult | null,
    after: CoverageResult | null,
    mode: 'after' | 'before' | 'split',
    splitPct: number,
    opacity: number
  ) {
    if (!mapLoadedRef.current) return;
    const field = terrainFieldRef.current;
    const look = lookForBasemap(useSimStore.getState().basemapStyle);
    let url = '';
    if (mode === 'split' && before && after) {
      const blended = compositeSplitCoverage(before, after, splitPct, map);
      url = field
        ? renderSignalTint(field, blended, after.width, after.height, look, after.width)
        : renderRsrpToDataUrl(blended, after.width, after.height, undefined, after.landMask);
    } else {
      const res = mode === 'before' ? before : after;
      if (res) {
        url = field
          ? renderSignalTint(field, res.rsrpGrid, res.width, res.height, look)
          : res.imageDataUrl;
      }
    }
    if (!url) return;

    const existing = map.getSource('rf-coverage-src') as maplibregl.ImageSource | undefined;
    if (existing) {
      existing.updateImage({ url, coordinates: RF_IMAGE_COORDS });
    } else {
      map.addSource('rf-coverage-src', {
        type: 'image',
        url,
        coordinates: RF_IMAGE_COORDS,
      });
      // Insert underneath micro-relief, contours, existing tower points and 3D Three.js layer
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

  // 7. Run GPU RF Propagation Solver (debounced full-res 320x320; coarse 128x128 during drag)
  const triggerGpuSolve = (resolution: number, recomputeBefore = false) => {
    const st = useSimStore.getState();
    const dem = st.demGrid;
    if (!dem) return;

    const seq = ++solveSeqRef.current;
    st.setSolving(true);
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

    const baselineTowers = buildExistingBaselineTowers(dem);
    const combinedAfterTowers = [...baselineTowers, ...activeTowers];

    Promise.all([
      sharedGpuSolver.solve({
        towers: combinedAfterTowers,
        dem,
        env: st.rfEnv,
        bounds: RF_COVERAGE_BOUNDS,
        resolution,
      }),
      recomputeBefore || !st.beforeCoverage
        ? sharedGpuSolver.solve({
            towers: baselineTowers,
            dem,
            env: st.rfEnv,
            bounds: RF_COVERAGE_BOUNDS,
            resolution,
          })
        : Promise.resolve(undefined),
    ])
      .then(([afterRes, beforeRes]) => {
        if (seq !== solveSeqRef.current) return;
        const scoresAfter = computeBarangayScores(BURIAS_BARANGAYS, afterRes);
        const scoresBefore = beforeRes
          ? computeBarangayScores(BURIAS_BARANGAYS, beforeRes)
          : undefined;

        useSimStore.getState().setCoverageResults({
          after: afterRes,
          before: beforeRes,
          scoresAfter,
          scoresBefore,
        });

        const cur = useSimStore.getState();
        if (mapRef.current) {
          updateHeatmapSource(
            mapRef.current,
            beforeRes ?? cur.beforeCoverage,
            afterRes,
            cur.comparisonMode,
            cur.splitPercent,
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
    if (!demGrid) return;
    if (solveTimerRef.current) window.clearTimeout(solveTimerRef.current);
    solveTimerRef.current = window.setTimeout(() => {
      triggerGpuSolve(640, true);
    }, 80);
    return () => {
      if (solveTimerRef.current) window.clearTimeout(solveTimerRef.current);
    };
  }, [
    demGrid,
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
  ]);

  // Update comparison mode / split screen immediately without re-running GPU solver
  useEffect(() => {
    if (!mapRef.current || !mapLoaded) return;
    updateHeatmapSource(
      mapRef.current,
      beforeCoverage,
      afterCoverage,
      comparisonMode,
      splitPercent,
      rfEnv.heatmapOpacity
    );
  }, [
    mapLoaded,
    comparisonMode,
    splitPercent,
    beforeCoverage,
    afterCoverage,
    rfEnv.heatmapOpacity,
    terrainFieldVersion,
    basemapStyle,
  ]);

  // 8. Recompute Backhaul & Fresnel Path Analysis whenever DEM, backhaul config, or target tower changes
  useEffect(() => {
    if (!demGrid) return;
    const sampler = (lng: number, lat: number) => sampleDemElevation(demGrid, lng, lat);

    if (backhaul.mode === 'multi-hop' || backhaul.useRepeater) {
      const hop1 = analyzeBackhaulLink({
        donor: backhaul.donor,
        receiver: backhaul.repeater,
        frequencyGHz: backhaul.frequencyGHz,
        bandwidthMHz: backhaul.bandwidthMHz,
        kFactor: backhaul.kFactor,
        rainCondition: backhaul.rainCondition,
        sampleElevation: sampler,
      });
      const hop2 = analyzeBackhaulLink({
        donor: backhaul.repeater,
        receiver: backhaul.receiver,
        frequencyGHz: backhaul.frequencyGHz,
        bandwidthMHz: backhaul.bandwidthMHz,
        kFactor: backhaul.kFactor,
        rainCondition: backhaul.rainCondition,
        sampleElevation: sampler,
      });
      useSimStore.getState().setBackhaulAnalyses(hop1, hop2);
    } else {
      const primary = analyzeBackhaulLink({
        donor: backhaul.donor,
        receiver: backhaul.receiver,
        frequencyGHz: backhaul.frequencyGHz,
        bandwidthMHz: backhaul.bandwidthMHz,
        kFactor: backhaul.kFactor,
        rainCondition: backhaul.rainCondition,
        sampleElevation: sampler,
      });
      useSimStore.getState().setBackhaulAnalyses(primary, null);
    }
  }, [demGrid, backhaul]);

  // 9. Sync Three.js 3D Futuristic Towers, Sector Lobes & Curved-Earth Fresnel Layer
  useEffect(() => {
    const baselineTowers = demGrid ? buildExistingBaselineTowers(demGrid) : [];
    threeLayerRef.current?.syncScene({
      towers: proposedTowers,
      baselineTowers,
      selectedTowerId,
      terrainExaggeration: rfEnv.terrainExaggeration,
      backhaulVisible: backhaulOpen && backhaul.mode !== 'leo-fiber-compare',
      primaryLink: backhaulAnalysisPrimary,
      hop2Link: backhaulAnalysisHop2,
      comparisonMode,
      uiTheme,
    });
  }, [
    demGrid,
    proposedTowers,
    selectedTowerId,
    rfEnv.terrainExaggeration,
    backhaulOpen,
    backhaul.mode,
    backhaulAnalysisPrimary,
    backhaulAnalysisHop2,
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
          <div class="spatial-pin-callout" title="Drag to move this tower · click to change its settings">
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
          const elev = sampleDemElevation(st.demGrid, ll.lng, ll.lat);
          transientDragState.lng = ll.lng;
          transientDragState.lat = ll.lat;
          transientDragState.groundElevationM = elev;

          const baselineTowers = st.demGrid ? buildExistingBaselineTowers(st.demGrid) : [];
          threeLayerRef.current?.syncScene({
            towers: st.proposedTowers,
            baselineTowers,
            selectedTowerId: st.selectedTowerId,
            terrainExaggeration: st.rfEnv.terrainExaggeration,
            backhaulVisible: st.backhaulOpen && st.backhaul.mode !== 'leo-fiber-compare',
            primaryLink: st.backhaulAnalysisPrimary,
            hop2Link: st.backhaulAnalysisHop2,
            comparisonMode: st.comparisonMode,
            uiTheme: st.uiTheme,
          });

          const now = performance.now();
          if (now - lastDragSolve > 110) {
            lastDragSolve = now;
            triggerGpuSolve(192, false);
          }
        });

        marker.on('dragend', () => {
          const ll = marker!.getLngLat();
          const st = useSimStore.getState();
          const elev = sampleDemElevation(st.demGrid, ll.lng, ll.lat);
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
  }, [mapLoaded, proposedTowers, selectedTowerId, comparisonMode]);

  // 11. Floating San Pascual & Claveria Barangay Labels with live Coverage %
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapLoaded) return;

    // Labels follow what the map shows: today's numbers in the "Today" view
    const shownScores =
      comparisonMode === 'before' && barangayScoresBefore.length > 0 ? barangayScoresBefore : barangayScoresAfter;
    const scoreMap = new Map(shownScores.map((s) => [s.barangay.id, s]));

    for (const brgy of BURIAS_BARANGAYS) {
      let marker = barangayMarkersRef.current.get(brgy.id);
      if (!marker) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'spatial-pin-brgy';
        el.addEventListener('click', (ev) => {
          ev.stopPropagation();
          useSimStore.getState().flyToCoords(brgy.lng, brgy.lat, 13.2, 56);
        });
        marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
          .setLngLat([brgy.lng, brgy.lat])
          .addTo(map);
        barangayMarkersRef.current.set(brgy.id, marker);
      }

      const score = scoreMap.get(brgy.id);
      const coveredPct = score ? score.strongPct + score.usablePct : 0;
      const tierColor = colorForCoveragePct(coveredPct);

      const el = marker.getElement();
      const shortName = brgy.name.replace(' (Poblacion)', '').replace(' (Rizal)', '');
      el.innerHTML = `
        <span class="spatial-brgy-pill">
          <span style="width:5px;height:5px;border-radius:999px;background:${tierColor};flex-shrink:0"></span>
          <span style="font-weight:500">${shortName}</span>
          ${score ? `<span class="font-mono-num" style="opacity:0.78">${coveredPct}%</span>` : ''}
        </span>
        <span class="spatial-brgy-leader"></span>
      `;
      el.style.display = 'block';
    }
  }, [mapLoaded, barangayScoresAfter, barangayScoresBefore, comparisonMode, appMode]);

  return (
    <div className="relative h-screen w-screen overflow-hidden">
      <div ref={containerRef} className="h-full w-full" aria-label="Burias Island 3D RF Simulation Map" />

      {/* Draggable Split-Screen Before vs. After Curtain */}
      {comparisonMode === 'split' && (
        <div className="pointer-events-none absolute inset-0 z-20">
          <div
            className="absolute top-0 bottom-0 w-px bg-[var(--accent-brass)] shadow-[0_0_16px_rgba(240,190,86,0.5)]"
            style={{ left: `${splitPercent}%` }}
          >
            <div className="absolute top-[74px] right-3 instrument-surface px-2.5 py-1 text-[12px] font-medium whitespace-nowrap">
              Today
            </div>
            <div className="absolute top-[74px] left-3 instrument-surface px-2.5 py-1 text-[12px] font-medium whitespace-nowrap flex items-center gap-1.5">
              <span>With new towers</span>
            </div>
            <div className="pointer-events-auto absolute top-1/2 -translate-y-1/2 -translate-x-1/2 flex items-center gap-2 instrument-surface-strong px-3 py-1.5 text-[12px] font-medium select-none">
              <span className="text-[var(--ink-secondary)]">Today</span>
              <input
                type="range"
                min={15}
                max={85}
                value={splitPercent}
                onChange={(e) => useSimStore.getState().setSplitPercent(Number(e.target.value))}
                aria-label="Before vs After comparison divider"
                className="hairline-slider w-20 cursor-ew-resize"
                style={{ '--slider-pct': `${((splitPercent - 15) / 70) * 100}%` } as React.CSSProperties}
              />
              <span>New</span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
