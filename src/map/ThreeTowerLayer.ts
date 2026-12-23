import * as maplibregl from 'maplibre-gl';
import {
  BufferGeometry,
  Camera,
  Color,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  HemisphereLight,
  Line,
  LineBasicMaterial,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  Scene,
  Vector3,
  WebGLRenderer,
} from 'three';
import { BURIAS_CENTER } from '../rf/constants';
import type { DemGrid } from '../rf/demLoader';
import { transientDragState } from '../store/useSimStore';
import type { FeedNetwork, ProposedTower, SectorAntenna } from '../types/rf';
import { drawnMastHeightM, drawnSpireHeightM, FeedLinks, type FeedLinkOptions } from './feedLinks';
import { OceanWaterSurface, type OceanMode } from './oceanWater';
import type { CloudDeck, SharedNoise } from './weather/cloudDeck';
import {
  buildExistingPhotoLatticeTower,
  buildProposedMacroTower,
  buildRelayFeedMast,
  type AnimatedBeaconGlow,
  type AnimatedPulseRing,
  type AnimatedSpinRing,
} from './towerModels';

interface SceneSyncPayload {
  towers: ProposedTower[];
  baselineTowers?: ProposedTower[];
  selectedTowerId: string | null;
  terrainExaggeration: number;
  comparisonMode?: 'after' | 'before';
  uiTheme?: 'dark' | 'light';
}

/** How much moving detail this device can afford (see src/perf/quality.ts). */
interface MotionSettings {
  /** Repaints per second while the map is left alone; 0 keeps it still between movements. */
  idleFps: number;
  oceanOctaves: number;
}

/**
 * Three.js 3D Custom Layer synchronized to MapLibre GL JS v6's projection matrix.
 * Renders authentic aviation-painted red/white existing town lattice towers, next-gen
 * typhoon-rated proposed macro towers (Lattice, Monopole, Guyed mast), paired 4G/5G
 * sector panel arrays, shrouded microwave backhaul drums, holographic radiation lobes,
 * animated telemetry ground reticles, and the dish beams that feed each tower.
 */
export class ThreeTowerLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'three-rf-3d-layer';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private camera = new Camera();
  private invProj = new Matrix4();
  private scene = new Scene();
  private renderer: WebGLRenderer | null = null;

  private towerGroup = new Group();
  private baselineGroup = new Group();
  private lobeGroup = new Group();
  private feedMastGroup = new Group();
  private feedLinks = new FeedLinks((lng, lat, altM) => this.lngLatAltToLocal(lng, lat, altM));
  private oceanWater = new OceanWaterSurface((lng, lat, altM) => this.lngLatAltToLocal(lng, lat, altM));
  private clouds: CloudDeck | null = null;
  private cloudsShown = true;
  private camLocal = new Vector3(0, 0, 20_000);
  /** How rough the sea is and should become. Its clock runs faster in a storm. */
  private sea = { rough: 0, wanted: 0, seconds: 0 };
  private lastTickMs = 0;
  private lastFeed: { network: FeedNetwork; opts: FeedLinkOptions } | null = null;

  private pulseRings: AnimatedPulseRing[] = [];
  private spinRings: AnimatedSpinRing[] = [];
  private beaconGlows: AnimatedBeaconGlow[] = [];
  private animRafId: number | null = null;
  private lastAnimRepaintMs = 0;
  private idleFps = 40;
  private reducedMotion = false;
  private towerGroupsById = new Map<string, Group>();
  private hiddenTowerId: string | null = null;
  private lobeGroupsByTowerId = new Map<string, Group>();

  // Floating-origin Mercator anchor at Burias Island
  private originMerc = maplibregl.MercatorCoordinate.fromLngLat(
    [BURIAS_CENTER.lng, BURIAS_CENTER.lat],
    0
  );
  private meterScale = this.originMerc.meterInMercatorCoordinateUnits();
  private originMatrix = new Matrix4();

  private lastPayload: SceneSyncPayload | null = null;

  constructor(motion?: MotionSettings) {
    if (motion) this.setMotion(motion);
    this.originMatrix
      .makeTranslation(this.originMerc.x, this.originMerc.y, this.originMerc.z ?? 0)
      .scale(new Vector3(this.meterScale, -this.meterScale, this.meterScale));

    if (typeof window !== 'undefined' && 'matchMedia' in window) {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    // Balanced 3-point outdoor daylight/twilight lighting rig so galvanized & red/white steel reads crisply
    const hemi = new HemisphereLight(0xeef6ff, 0x263849, 1.45);
    const keyLight = new DirectionalLight(0xfff4e0, 2.1);
    keyLight.position.set(-1800, 1900, 2200);
    const fillLight = new DirectionalLight(0xbcd8f0, 1.15);
    fillLight.position.set(1800, -1400, 1600);

    this.scene.add(
      hemi,
      keyLight,
      fillLight,
      this.oceanWater.mesh,
      this.baselineGroup,
      this.towerGroup,
      this.lobeGroup,
      this.feedMastGroup,
      this.feedLinks.group
    );
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    if (this.lastPayload) {
      this.syncScene(this.lastPayload);
    }
    if (this.lastFeed) this.syncFeed(this.lastFeed.network, this.lastFeed.opts);

    this.startIdleAnimation();
  }

  /**
   * Keep the sea, glints, beams and pulse rings moving while nobody touches the map. Every repaint
   * draws the whole map again, so weak devices skip it: there, things move when the map moves.
   */
  private startIdleAnimation(): void {
    if (this.animRafId !== null || !this.map || this.reducedMotion || this.idleFps <= 0) return;
    const tick = (now: number) => {
      this.animRafId = window.requestAnimationFrame(tick);
      if (document.visibilityState !== 'visible') return;
      // One millisecond of slack so a 60 Hz screen does not skip an extra frame to rounding
      if (now - this.lastAnimRepaintMs >= 1000 / this.idleFps - 1) {
        this.lastAnimRepaintMs = now;
        this.map?.triggerRepaint();
      }
    };
    this.animRafId = window.requestAnimationFrame(tick);
  }

  private stopIdleAnimation(): void {
    if (this.animRafId === null) return;
    window.cancelAnimationFrame(this.animRafId);
    this.animRafId = null;
  }

  setMotion(motion: MotionSettings): void {
    this.idleFps = motion.idleFps;
    this.oceanWater.setOctaves(motion.oceanOctaves);
    if (this.idleFps <= 0) this.stopIdleAnimation();
    else this.startIdleAnimation();
    this.map?.triggerRepaint();
  }

  /** Planned gap between frames while idle, or 0 when nothing moves by itself. */
  idleFrameMs(): number {
    return this.animRafId === null ? 0 : 1000 / this.idleFps;
  }

  setOceanCoastline(dem: DemGrid): void {
    this.oceanWater.setCoastlineDem(dem);
    this.map?.triggerRepaint();
  }

  setOceanMode(mode: OceanMode): void {
    this.oceanWater.setMode(mode);
    this.map?.triggerRepaint();
  }

  /** Clouds come in a separate download (see weather/weatherScene.ts), so they are made by the caller. */
  addClouds(
    make: (toLocal: (lng: number, lat: number, altM: number) => Vector3, noise: SharedNoise) => CloudDeck
  ): CloudDeck {
    this.removeClouds();
    this.clouds = make((lng, lat, altM) => this.lngLatAltToLocal(lng, lat, altM), this.oceanWater.sharedNoise());
    this.scene.add(this.clouds.mesh);
    return this.clouds;
  }

  showClouds(show: boolean): void {
    this.cloudsShown = show;
    this.map?.triggerRepaint();
  }

  private removeClouds(): void {
    if (!this.clouds) return;
    this.scene.remove(this.clouds.mesh);
    this.clouds.dispose();
    this.clouds = null;
  }

  setSeaRoughness(wanted: number): void {
    this.sea.wanted = wanted;
    this.map?.triggerRepaint();
  }

  onRemove(): void {
    this.stopIdleAnimation();
    this.removeClouds();
    this.oceanWater.dispose();
    this.clearGroup(this.baselineGroup);
    this.clearGroup(this.towerGroup);
    this.clearGroup(this.lobeGroup);
    this.clearGroup(this.feedMastGroup);
    this.clearGroup(this.feedLinks.group);
    this.towerGroupsById.clear();
    this.lobeGroupsByTowerId.clear();
    this.pulseRings = [];
    this.spinRings = [];
    this.beaconGlows = [];
    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }

  /**
   * O(1) position update during interactive 60fps tower drag — moves the tower mesh and its
   * lobe sub-group directly without tearing down or rebuilding any Three.js geometries.
   */
  moveTowerFast(
    towerId: string,
    lng: number,
    lat: number,
    groundElevationM: number,
    terrainExaggeration: number
  ): void {
    const grp = this.towerGroupsById.get(towerId);
    if (!grp) return;
    const basePos = this.lngLatAltToLocal(lng, lat, groundElevationM * terrainExaggeration);
    grp.position.copy(basePos);
    const lobeGrp = this.lobeGroupsByTowerId.get(towerId);
    if (lobeGrp) {
      lobeGrp.position.copy(basePos);
    }
    this.map?.triggerRepaint();
  }

  /** Take one tower's model off the map, or bring it back with null. It would hide the ground it stands on. */
  hideTower(towerId: string | null): void {
    this.hiddenTowerId = towerId;
    for (const groups of [this.towerGroupsById, this.lobeGroupsByTowerId]) {
      for (const [id, group] of groups) group.visible = id !== towerId;
    }
    this.map?.triggerRepaint();
  }

  private lngLatAltToLocal(lng: number, lat: number, altM: number): Vector3 {
    const mc = maplibregl.MercatorCoordinate.fromLngLat([lng, lat], altM);
    const x = (mc.x - this.originMerc.x) / this.meterScale;
    const y = -(mc.y - this.originMerc.y) / this.meterScale; // North = +Y
    const z = ((mc.z ?? 0) - (this.originMerc.z ?? 0)) / this.meterScale; // Up = +Z
    return new Vector3(x, y, z);
  }

  private clearGroup(group: Group): void {
    while (group.children.length > 0) {
      const obj = group.children[0];
      group.remove(obj);
      obj.traverse((child) => {
        const mesh = child as Mesh;
        if (mesh.geometry) {
          mesh.geometry.dispose();
        }
        const mat = mesh.material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      });
    }
  }

  syncScene(payload: SceneSyncPayload): void {
    this.lastPayload = payload;
    this.clearGroup(this.baselineGroup);
    this.clearGroup(this.towerGroup);
    this.clearGroup(this.lobeGroup);
    this.towerGroupsById.clear();
    this.lobeGroupsByTowerId.clear();
    this.pulseRings = [];
    this.spinRings = [];
    this.beaconGlows = [];

    const exag = payload.terrainExaggeration;
    const isLight = payload.uiTheme === 'light';
    const isBeforeOnly = payload.comparisonMode === 'before';
    const animHooks = {
      pulseRings: this.pulseRings,
      spinRings: this.spinRings,
      beaconGlows: this.beaconGlows,
    };

    // Authentic aviation red/white X-braced steel lattice towers for the existing Poblacion & Claveria sites
    if (payload.baselineTowers) {
      payload.baselineTowers.forEach((baseTower, bIdx) => {
        const baseAlt = baseTower.groundElevationM * exag;
        const visualH = drawnMastHeightM(baseTower.heightAglM, exag);
        const pos = this.lngLatAltToLocal(baseTower.lng, baseTower.lat, baseAlt);
        const existingMesh = buildExistingPhotoLatticeTower(
          pos,
          visualH,
          baseTower.color,
          bIdx,
          animHooks
        );
        this.baselineGroup.add(existingMesh);
      });
    }

    // Next-gen typhoon-rated proposed macro towers (Lattice / Monopole / Guyed)
    payload.towers.forEach((tower, idx) => {
      if (!tower.enabled) return;
      const isDragged =
        transientDragState.isDragging && transientDragState.draggingTowerId === tower.id;
      const lng = isDragged ? transientDragState.lng : tower.lng;
      const lat = isDragged ? transientDragState.lat : tower.lat;
      const groundM = isDragged ? transientDragState.groundElevationM : tower.groundElevationM;

      const baseAlt = groundM * exag;
      const visualMastH = drawnSpireHeightM(tower.heightAglM, exag);
      const basePos = this.lngLatAltToLocal(lng, lat, baseAlt);
      const isSelected = tower.id === payload.selectedTowerId;

      const towerMesh = buildProposedMacroTower(
        tower,
        basePos,
        visualMastH,
        isSelected,
        isLight,
        isBeforeOnly,
        idx,
        animHooks
      );
      this.towerGroup.add(towerMesh);
      this.towerGroupsById.set(tower.id, towerMesh);
      towerMesh.visible = tower.id !== this.hiddenTowerId;

      if (tower.show3DLobes && !isBeforeOnly) {
        const lobeHex = isSelected
          ? isLight
            ? '#d97706'
            : '#f0be56'
          : isLight
          ? '#0284c7'
          : '#38d9f5';
        const towerLobeGrp = new Group();
        towerLobeGrp.position.copy(basePos);
        for (const sec of tower.sectors) {
          if (!sec.enabled) continue;
          this.buildHolographicSectorLobe(lobeHex, sec, towerLobeGrp, visualMastH, isSelected);
        }
        this.lobeGroup.add(towerLobeGrp);
        this.lobeGroupsByTowerId.set(tower.id, towerLobeGrp);
      }
    });

    this.map?.triggerRepaint();
  }

  /** Redraw the beams and their masts only. Cheap enough to run while a tower is being dragged. */
  syncFeed(network: FeedNetwork | null, opts: FeedLinkOptions): void {
    this.lastFeed = network ? { network, opts } : null;
    this.clearGroup(this.feedMastGroup);
    this.clearGroup(this.feedLinks.group);
    if (network) {
      const shown = new Set(
        network.hops.filter((h) => !opts.existingOnly || h.assumed).flatMap((h) => [h.from.id, h.to.id])
      );
      for (const n of network.nodes) {
        if (!shown.has(n.id) || (n.kind !== 'source' && n.kind !== 'relay')) continue;
        this.feedMastGroup.add(
          buildRelayFeedMast(
            this.lngLatAltToLocal(n.lng, n.lat, n.groundElevationM * opts.exaggeration),
            drawnMastHeightM(n.dishHeightAglM, opts.exaggeration),
            '#58dcf2'
          )
        );
      }
      this.feedLinks.sync(network, opts);
    }
    this.map?.triggerRepaint();
  }

  /**
   * Sleek Holographic 3D Directional RF Beam Shell:
   * Translucent volumetric field + crisp meridian sweep ribs + boresight vector line.
   */
  private buildHolographicSectorLobe(
    lobeColorHex: string,
    sector: SectorAntenna,
    parentGroup: Group,
    mastH: number,
    isSelected: boolean
  ): void {
    const isOmni = sector.horizontalBeamwidthDeg >= 350;
    const hRad = ((isOmni ? 360 : sector.horizontalBeamwidthDeg) * Math.PI) / 180;
    const vRad = (Math.max(sector.verticalBeamwidthDeg, 8) * Math.PI) / 180;
    const lobeLen = 1350 + (sector.gainDbi - 10) * 105;

    const uSegs = isOmni ? 36 : 20;
    const vSegs = 10;
    const positions: number[] = [];
    const indices: number[] = [];

    const azRad = (sector.azimuthDeg * Math.PI) / 180;
    const tiltRad = ((sector.mechanicalTiltDeg + sector.electricalTiltDeg) * Math.PI) / 180;

    const samplePoint = (tu: number, tv: number): Vector3 => {
      const thetaLocal = (tv - 0.5) * Math.min(vRad * 2.1, Math.PI * 0.65);
      const gainV = Math.cos((thetaLocal / (vRad * 1.12)) * (Math.PI / 2));
      const gV = Math.max(0.04, gainV * gainV);

      const phiLocal = isOmni
        ? tu * Math.PI * 2
        : (tu - 0.5) * Math.min(hRad * 1.75, Math.PI * 1.5);

      let gH = 1.0;
      if (!isOmni) {
        const c = Math.cos((phiLocal / (hRad * 0.94)) * (Math.PI / 2));
        gH = Math.max(0.03, c * c);
      }

      const r = lobeLen * gH * gV;
      const worldAz = azRad + phiLocal;
      const elevAng = -tiltRad + thetaLocal;
      const horiz = r * Math.cos(elevAng);
      return new Vector3(
        Math.sin(worldAz) * horiz,
        Math.cos(worldAz) * horiz,
        r * Math.sin(elevAng)
      );
    };

    for (let iv = 0; iv <= vSegs; iv++) {
      const tv = iv / vSegs;
      for (let iu = 0; iu <= uSegs; iu++) {
        const pt = samplePoint(iu / uSegs, tv);
        positions.push(pt.x, pt.y, pt.z);
      }
    }

    const row = uSegs + 1;
    for (let iv = 0; iv < vSegs; iv++) {
      for (let iu = 0; iu < uSegs; iu++) {
        const a = iv * row + iu;
        const b = a + 1;
        const c = a + row;
        const d = c + 1;
        indices.push(a, b, d, a, d, c);
      }
    }

    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const origin = new Vector3(0, 0, mastH - 12);
    const color = new Color(lobeColorHex);

    // Smooth translucent holographic shell (no ugly triangle wireframe clutter!)
    const shellMat = new MeshBasicMaterial({
      color,
      transparent: true,
      opacity: isSelected ? 0.14 : 0.09,
      side: DoubleSide,
      depthWrite: false,
    });
    const mesh = new Mesh(geo, shellMat);
    mesh.position.copy(origin);
    parentGroup.add(mesh);

    // Clean architectural meridian contour arcs along the horizontal equator & main ridge
    const arcMat = new LineBasicMaterial({
      color,
      transparent: true,
      opacity: isSelected ? 0.55 : 0.34,
    });
    const eqPts: Vector3[] = [];
    for (let iu = 0; iu <= uSegs; iu++) {
      eqPts.push(samplePoint(iu / uSegs, 0.5).add(origin));
    }
    parentGroup.add(new Line(new BufferGeometry().setFromPoints(eqPts), arcMat));

    if (!isOmni) {
      // Crisp boresight laser vector line from phased-array face to lobe apex
      const apex = samplePoint(0.5, 0.5).add(origin);
      const boreMat = new LineBasicMaterial({
        color,
        transparent: true,
        opacity: isSelected ? 0.82 : 0.52,
      });
      parentGroup.add(
        new Line(new BufferGeometry().setFromPoints([origin, apex]), boreMat)
      );

      // Vertical meridian rib along boresight
      const vertPts: Vector3[] = [];
      for (let iv = 0; iv <= vSegs; iv++) {
        vertPts.push(samplePoint(0.5, iv / vSegs).add(origin));
      }
      parentGroup.add(new Line(new BufferGeometry().setFromPoints(vertPts), arcMat));
    }
  }

  render(gl: WebGL2RenderingContext, options: maplibregl.CustomRenderMethodInput): void {
    if (!this.renderer || !options.defaultProjectionData?.mainMatrix) return;

    const mapMatrix = new Matrix4().fromArray(
      options.defaultProjectionData.mainMatrix as unknown as number[]
    );
    this.camera.projectionMatrix = mapMatrix.multiply(this.originMatrix);

    // Extract exact 3D camera eye position in local meters from P^-1 * (0, 0, 1, 0)^T (zero allocations)
    const inv = this.invProj.copy(this.camera.projectionMatrix).invert().elements;
    if (Math.abs(inv[11]) > 1e-9) {
      const iw = 1 / inv[11];
      this.camLocal.set(inv[8] * iw, inv[9] * iw, inv[10] * iw);
      this.oceanWater.setCameraPos(this.camLocal.x, this.camLocal.y, Math.max(25, this.camLocal.z));
    }

    const animSec = this.reducedMotion ? 0 : performance.now() * 0.001;
    const nowMs = performance.now();
    const dt = this.reducedMotion || !this.lastTickMs ? 0 : Math.min(0.25, (nowMs - this.lastTickMs) / 1000);
    this.lastTickMs = nowMs;
    // Where the map only redraws when touched there are no frames to glide through, so change at once
    const glide = this.animRafId === null ? 1 : 1 - Math.exp(-dt / 0.7);
    this.sea.rough += (this.sea.wanted - this.sea.rough) * glide;
    this.sea.seconds += dt * (1 + 0.9 * this.sea.rough);
    this.oceanWater.setRoughness(this.sea.rough);
    this.oceanWater.tick(this.sea.seconds);
    if (this.clouds) {
      if (this.cloudsShown) this.clouds.tick(animSec, dt, glide, this.camLocal);
      else this.clouds.mesh.visible = false;
    }
    this.feedLinks.tick(animSec, gl.drawingBufferWidth, gl.drawingBufferHeight);

    // Subtle real-time telemetry animations
    if (!this.reducedMotion) {
      const t = animSec;
      for (const p of this.pulseRings) {
        const cycle = (t * 0.36 + p.phase) % 1;
        const scale = p.baseRadius * (0.85 + cycle * 2.15);
        p.mesh.scale.set(scale, scale, 1);
        p.mat.opacity = (1 - cycle) * (1 - cycle) * 0.45;
      }
      for (const s of this.spinRings) {
        s.obj.rotation.z = t * s.speed;
      }
      for (const b of this.beaconGlows) {
        b.mat.opacity = b.baseOpacity * (0.72 + 0.28 * Math.sin(t * 2.8 + b.phase));
      }
    }

    this.renderer.resetState();
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.SRC_ALPHA,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA
    );

    this.renderer.render(this.scene, this.camera);
  }
}
