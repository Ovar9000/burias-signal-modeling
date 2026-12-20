import * as maplibregl from 'maplibre-gl';
import * as THREE from 'three';
import { BURIAS_CENTER } from '../rf/constants';
import { transientDragState } from '../store/useSimStore';
import type { FeedNetwork, ProposedTower, SectorAntenna } from '../types/rf';
import { drawnMastHeightM, drawnSpireHeightM, FeedLinks, type FeedLinkOptions } from './feedLinks';

interface SceneSyncPayload {
  towers: ProposedTower[];
  baselineTowers?: ProposedTower[];
  selectedTowerId: string | null;
  terrainExaggeration: number;
  comparisonMode?: 'after' | 'before' | 'split';
  uiTheme?: 'dark' | 'light';
}

interface AnimatedPulseRing {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  phase: number;
  baseRadius: number;
}

interface AnimatedSpinRing {
  obj: THREE.Object3D;
  speed: number;
}

interface AnimatedBeaconGlow {
  mat: THREE.MeshBasicMaterial;
  baseOpacity: number;
  phase: number;
}

/**
 * Helper to create a 3D cylindrical strut between two local Vector3 points.
 */
function createStrut(
  a: THREE.Vector3,
  b: THREE.Vector3,
  radiusBottom: number,
  radiusTop: number,
  mat: THREE.Material,
  radialSegments = 6
): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(radiusTop, radiusBottom, len, radialSegments);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.copy(a).add(b).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  return mesh;
}

/**
 * Three.js 3D Custom Layer synchronized to MapLibre GL JS v6's projection matrix.
 * Renders sculptural futuristic telecom spires (Exo-Truss, Aero-Monolith, Sky-Needle),
 * angled phased-array 5G/LTE sector blades, holographic radiation field envelopes,
 * animated telemetry ground reticles, and the dish beams that feed each tower.
 */
export class ThreeTowerLayer implements maplibregl.CustomLayerInterface {
  readonly id = 'three-rf-3d-layer';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map: maplibregl.Map | null = null;
  private camera = new THREE.Camera();
  private scene = new THREE.Scene();
  private renderer: THREE.WebGLRenderer | null = null;

  private towerGroup = new THREE.Group();
  private baselineGroup = new THREE.Group();
  private lobeGroup = new THREE.Group();
  private feedMastGroup = new THREE.Group();
  private feedLinks = new FeedLinks((lng, lat, altM) => this.lngLatAltToLocal(lng, lat, altM));
  private lastFeed: { network: FeedNetwork; opts: FeedLinkOptions } | null = null;

  private pulseRings: AnimatedPulseRing[] = [];
  private spinRings: AnimatedSpinRing[] = [];
  private beaconGlows: AnimatedBeaconGlow[] = [];
  private animRafId: number | null = null;
  private lastAnimRepaintMs = 0;
  private reducedMotion = false;
  private towerGroupsById = new Map<string, THREE.Group>();
  private lobeGroupsByTowerId = new Map<string, THREE.Group>();

  // Floating-origin Mercator anchor at Burias Island
  private originMerc = maplibregl.MercatorCoordinate.fromLngLat(
    [BURIAS_CENTER.lng, BURIAS_CENTER.lat],
    0
  );
  private meterScale = this.originMerc.meterInMercatorCoordinateUnits();
  private originMatrix = new THREE.Matrix4();

  private lastPayload: SceneSyncPayload | null = null;

  constructor() {
    this.originMatrix
      .makeTranslation(this.originMerc.x, this.originMerc.y, this.originMerc.z ?? 0)
      .scale(new THREE.Vector3(this.meterScale, -this.meterScale, this.meterScale));

    if (typeof window !== 'undefined' && 'matchMedia' in window) {
      this.reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    // 3-point architectural lighting rig for brushed titanium & obsidian spires
    const hemi = new THREE.HemisphereLight(0xe0f2fe, 0x0b1624, 1.25);
    const keyLight = new THREE.DirectionalLight(0xfff1dc, 2.25);
    keyLight.position.set(-1800, 1900, 2200);
    const rimLight = new THREE.DirectionalLight(0x38d9f5, 1.15);
    rimLight.position.set(1800, -1400, 1400);

    this.scene.add(
      hemi,
      keyLight,
      rimLight,
      this.baselineGroup,
      this.towerGroup,
      this.lobeGroup,
      this.feedMastGroup,
      this.feedLinks.group
    );
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({
      canvas: map.getCanvas(),
      context: gl,
      antialias: true,
    });
    this.renderer.autoClear = false;
    if (this.lastPayload) {
      this.syncScene(this.lastPayload);
    }
    if (this.lastFeed) this.syncFeed(this.lastFeed.network, this.lastFeed.opts);

    if (!this.reducedMotion) {
      const tick = (now: number) => {
        this.animRafId = window.requestAnimationFrame(tick);
        if (document.visibilityState === 'visible' && (this.pulseRings.length > 0 || this.feedLinks.active)) {
          // Smooth ~30 fps pulse repaint synced cleanly to display vsync (no setInterval drift)
          if (now - this.lastAnimRepaintMs >= 30) {
            this.lastAnimRepaintMs = now;
            this.map?.triggerRepaint();
          }
        }
      };
      this.animRafId = window.requestAnimationFrame(tick);
    }
  }

  onRemove(): void {
    if (this.animRafId !== null) {
      window.cancelAnimationFrame(this.animRafId);
      this.animRafId = null;
    }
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

  private lngLatAltToLocal(lng: number, lat: number, altM: number): THREE.Vector3 {
    const mc = maplibregl.MercatorCoordinate.fromLngLat([lng, lat], altM);
    const x = (mc.x - this.originMerc.x) / this.meterScale;
    const y = -(mc.y - this.originMerc.y) / this.meterScale; // North = +Y
    const z = ((mc.z ?? 0) - (this.originMerc.z ?? 0)) / this.meterScale; // Up = +Z
    return new THREE.Vector3(x, y, z);
  }

  private clearGroup(group: THREE.Group): void {
    while (group.children.length > 0) {
      const obj = group.children[0];
      group.remove(obj);
      obj.traverse((child) => {
        const mesh = child as THREE.Mesh;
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

    // Compact industrial lattice masts for the 3 existing inland Poblacion towers (+ Claveria)
    if (payload.baselineTowers) {
      for (const baseTower of payload.baselineTowers) {
        const baseAlt = baseTower.groundElevationM * exag;
        const visualH = drawnMastHeightM(baseTower.heightAglM, exag);
        const pos = this.lngLatAltToLocal(baseTower.lng, baseTower.lat, baseAlt);
        this.buildBaselineMicroMast(pos, visualH, baseTower.color, this.baselineGroup);
      }
    }

    // Sculpted futuristic proposed towers
    payload.towers.forEach((tower, idx) => {
      if (!tower.enabled) return;
      const isDragged =
        transientDragState.isDragging && transientDragState.draggingTowerId === tower.id;
      const lng = isDragged ? transientDragState.lng : tower.lng;
      const lat = isDragged ? transientDragState.lat : tower.lat;
      const groundM = isDragged ? transientDragState.groundElevationM : tower.groundElevationM;

      const baseAlt = groundM * exag;
      // Generous architectural scale so futuristic spires command the 3D island silhouette
      const visualMastH = drawnSpireHeightM(tower.heightAglM, exag);
      const basePos = this.lngLatAltToLocal(lng, lat, baseAlt);
      const isSelected = tower.id === payload.selectedTowerId;

      this.buildFuturisticTowerMesh(tower, basePos, visualMastH, isSelected, isLight, isBeforeOnly, idx);

      if (tower.show3DLobes && !isBeforeOnly) {
        const lobeHex = isSelected
          ? isLight
            ? '#d97706'
            : '#f0be56'
          : isLight
          ? '#0284c7'
          : '#38d9f5';
        const towerLobeGrp = new THREE.Group();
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
        this.buildBaselineMicroMast(
          this.lngLatAltToLocal(n.lng, n.lat, n.groundElevationM * opts.exaggeration),
          drawnMastHeightM(n.dishHeightAglM, opts.exaggeration),
          '#58dcf2',
          this.feedMastGroup
        );
      }
      this.feedLinks.sync(network, opts);
    }
    this.map?.triggerRepaint();
  }

  /**
   * Compact existing town tower (industrial red/white lattice mast with carrier ring)
   * so all 3 real inland Poblacion masts are clearly visible alongside the taller futuristic spires.
   */
  private buildBaselineMicroMast(
    basePos: THREE.Vector3,
    mastH: number,
    accentHex: string,
    parent: THREE.Group
  ): void {
    const group = new THREE.Group();
    group.position.copy(basePos);

    const accent = new THREE.Color(accentHex);

    const padGeo = new THREE.CylinderGeometry(20, 24, 7, 6);
    padGeo.rotateX(Math.PI / 2);
    const padMat = new THREE.MeshStandardMaterial({
      color: 0x334155,
      metalness: 0.45,
      roughness: 0.65,
    });
    const pad = new THREE.Mesh(padGeo, padMat);
    pad.position.z = 3.5;
    group.add(pad);

    const ringGeo = new THREE.RingGeometry(24, 30, 24);
    const ringMat = new THREE.MeshBasicMaterial({
      color: accent,
      transparent: true,
      opacity: 0.72,
      side: THREE.DoubleSide,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.z = 4;
    group.add(ring);

    const steelMat = new THREE.MeshStandardMaterial({
      color: 0xcbd5e1,
      metalness: 0.6,
      roughness: 0.45,
    });
    const paintRedMat = new THREE.MeshStandardMaterial({
      color: 0xdc4c4c,
      metalness: 0.45,
      roughness: 0.5,
    });

    // 3-tier compact 4-leg industrial lattice mast
    const tiers = 3;
    const zStart = 7;
    const span = (mastH - zStart) / tiers;
    for (let t = 0; t < tiers; t++) {
      const z0 = zStart + t * span;
      const z1 = z0 + span;
      const r0 = 13 * (1 - (t / tiers) * 0.55);
      const r1 = 13 * (1 - ((t + 1) / tiers) * 0.55);
      const legMat = t % 2 === 0 ? steelMat : paintRedMat;
      const pts0: THREE.Vector3[] = [];
      const pts1: THREE.Vector3[] = [];
      for (let k = 0; k < 4; k++) {
        const ang = (k * Math.PI) / 2 + Math.PI / 4;
        pts0.push(new THREE.Vector3(Math.cos(ang) * r0, Math.sin(ang) * r0, z0));
        pts1.push(new THREE.Vector3(Math.cos(ang) * r1, Math.sin(ang) * r1, z1));
      }
      for (let k = 0; k < 4; k++) {
        const next = (k + 1) % 4;
        group.add(createStrut(pts0[k], pts1[k], 1.7, 1.4, legMat, 5));
        group.add(createStrut(pts1[k], pts1[next], 1.1, 1.1, legMat, 4));
      }
    }

    // Small legacy microwave drum + obstruction tip
    const drumGeo = new THREE.CylinderGeometry(6, 6, 4.5, 12);
    const drum = new THREE.Mesh(drumGeo, steelMat);
    drum.position.set(8, 0, mastH * 0.72);
    group.add(drum);

    const tipGeo = new THREE.SphereGeometry(5.5, 10, 10);
    const tipMat = new THREE.MeshBasicMaterial({ color: 0xf59e0b });
    const tip = new THREE.Mesh(tipGeo, tipMat);
    tip.position.z = mastH + 6;
    group.add(tip);

    parent.add(group);
  }

  /**
   * Sculpted Futuristic Telecom Spire:
   *  - Hexagonal stepped architectural plinth + glowing perimeter collar + animated radar wave
   *  - 3 bespoke structural archetypes (Exo-Truss / Aero-Monolith / Sky-Needle)
   *  - Glowing internal photonic fiber conduit
   *  - Cantilevered sky-deck with angled phased-array sector blades & emitter strips
   *  - Double-halo photonic crown + precision lightning finial
   */
  private buildFuturisticTowerMesh(
    tower: ProposedTower,
    basePos: THREE.Vector3,
    mastH: number,
    isSelected: boolean,
    isLight: boolean,
    dimmed: boolean,
    index: number
  ): void {
    const group = new THREE.Group();
    group.position.copy(basePos);

    const primaryAccent = isSelected
      ? new THREE.Color(isLight ? 0xd97706 : 0xf0be56) // Signal brass-gold when selected
      : new THREE.Color(isLight ? 0x0284c7 : 0x38d9f5); // Futuristic ice-cyan default

    const secondaryAccent = new THREE.Color(isSelected ? 0xfff3c4 : 0xa5f3fc);
    const opacityScale = dimmed ? 0.35 : 1.0;

    // Shared architectural materials
    const darkAlloyMat = new THREE.MeshStandardMaterial({
      color: isLight ? 0x243442 : 0x16222e,
      metalness: 0.82,
      roughness: 0.28,
      transparent: dimmed,
      opacity: opacityScale,
    });

    const titaniumMat = new THREE.MeshStandardMaterial({
      color: isLight ? 0xcbd5e1 : 0xdbe7f3,
      metalness: 0.88,
      roughness: 0.22,
      transparent: dimmed,
      opacity: opacityScale,
    });

    const glowMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.96 : 0.84) * opacityScale,
    });

    const softGlowMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.36 : 0.24) * opacityScale,
      side: THREE.DoubleSide,
      depthWrite: false,
    });

    // 1. STEPPED HEXAGONAL FOUNDATION PLINTH + TELEMETRY RINGS
    const plinthLowerGeo = new THREE.CylinderGeometry(36, 44, 10, 6);
    plinthLowerGeo.rotateX(Math.PI / 2);
    const plinthLower = new THREE.Mesh(plinthLowerGeo, darkAlloyMat);
    plinthLower.position.z = 5;
    group.add(plinthLower);

    const plinthUpperGeo = new THREE.CylinderGeometry(24, 32, 12, 6);
    plinthUpperGeo.rotateX(Math.PI / 2);
    const plinthUpper = new THREE.Mesh(plinthUpperGeo, titaniumMat);
    plinthUpper.position.z = 14;
    group.add(plinthUpper);

    // Glowing hexagonal base collar ring + soft architectural ground aura for eye-level presence
    const baseCollarGeo = new THREE.RingGeometry(43, 49, 6);
    const baseCollar = new THREE.Mesh(baseCollarGeo, glowMat);
    baseCollar.position.z = 5;
    group.add(baseCollar);

    const groundAuraGeo = new THREE.RingGeometry(48, isSelected ? 105 : 82, 36);
    const groundAuraMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.16 : 0.1) * opacityScale,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const groundAura = new THREE.Mesh(groundAuraGeo, groundAuraMat);
    groundAura.position.z = 3;
    group.add(groundAura);

    // Outer precision telemetry reticle (slowly rotates on selected tower)
    const reticleGroup = new THREE.Group();
    reticleGroup.position.z = 4;
    const reticleRadius = isSelected ? 78 : 62;
    const reticleRingGeo = new THREE.RingGeometry(reticleRadius - 2.5, reticleRadius, 48);
    const reticleRing = new THREE.Mesh(reticleRingGeo, softGlowMat);
    reticleGroup.add(reticleRing);

    // 6 radial compass ticks around reticle
    const tickMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.85 : 0.45) * opacityScale,
      side: THREE.DoubleSide,
    });
    for (let t = 0; t < 6; t++) {
      const ang = (t * Math.PI) / 3;
      const tickGeo = new THREE.PlaneGeometry(3.2, isSelected ? 14 : 9);
      const tick = new THREE.Mesh(tickGeo, tickMat);
      tick.position.set(
        Math.cos(ang) * (reticleRadius + 6),
        Math.sin(ang) * (reticleRadius + 6),
        0.5
      );
      tick.rotation.z = ang - Math.PI / 2;
      reticleGroup.add(tick);
    }
    group.add(reticleGroup);
    if (!dimmed) {
      this.spinRings.push({ obj: reticleGroup, speed: isSelected ? 0.42 : 0.16 });
    }

    // Animated expanding radar pulse ring
    if (!dimmed) {
      const pulseGeo = new THREE.RingGeometry(0.92, 1.0, 48);
      const pulseMat = new THREE.MeshBasicMaterial({
        color: primaryAccent,
        transparent: true,
        opacity: 0.48,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const pulseMesh = new THREE.Mesh(pulseGeo, pulseMat);
      pulseMesh.position.z = 3.5;
      const baseR = isSelected ? 66 : 52;
      pulseMesh.scale.set(baseR, baseR, 1);
      group.add(pulseMesh);
      this.pulseRings.push({
        mesh: pulseMesh,
        mat: pulseMat,
        phase: index * 1.7,
        baseRadius: baseR,
      });
    }

    // 2. MAIN ARCHITECTURAL SPIRE BODY (3 Distinct Futuristic Archetypes)
    const deckZ = mastH - 22;

    if (tower.structureType === 'monopole') {
      // AERO-MONOLITH SPIRE: fluted dark-alloy obelisk with 4 glowing vertical light channels
      const coreGeo = new THREE.CylinderGeometry(8.5, 19, deckZ, 8);
      coreGeo.rotateX(Math.PI / 2);
      const coreMesh = new THREE.Mesh(coreGeo, darkAlloyMat);
      coreMesh.position.z = deckZ * 0.5 + 8;
      group.add(coreMesh);

      // 4 sculpted titanium aero-fins with recessed luminous light strips
      for (let k = 0; k < 4; k++) {
        const ang = (k * Math.PI) / 2 + Math.PI / 4;
        const botPt = new THREE.Vector3(Math.cos(ang) * 20, Math.sin(ang) * 20, 12);
        const topPt = new THREE.Vector3(Math.cos(ang) * 9.5, Math.sin(ang) * 9.5, deckZ);
        group.add(createStrut(botPt, topPt, 2.8, 1.5, titaniumMat, 6));

        const stripBot = new THREE.Vector3(Math.cos(ang) * 21.8, Math.sin(ang) * 21.8, 18);
        const stripTop = new THREE.Vector3(Math.cos(ang) * 10.6, Math.sin(ang) * 10.6, deckZ - 6);
        group.add(createStrut(stripBot, stripTop, 1.1, 0.7, glowMat, 5));
      }

      // 2 floating titanium stabilization collar rings along the monolith
      for (const frac of [0.38, 0.68]) {
        const cz = deckZ * frac;
        const r = 21 * (1 - frac * 0.45);
        const collarGeo = new THREE.TorusGeometry(r, 2.2, 8, 24);
        const collar = new THREE.Mesh(collarGeo, titaniumMat);
        collar.position.z = cz;
        group.add(collar);
      }
    } else if (tower.structureType === 'guyed') {
      // TENSIONED SKY-NEEDLE: ultra-slender precision titanium needle + glowing tension stays + anchor pylons
      const needleGeo = new THREE.CylinderGeometry(4.5, 10.5, deckZ, 12);
      needleGeo.rotateX(Math.PI / 2);
      const needle = new THREE.Mesh(needleGeo, titaniumMat);
      needle.position.z = deckZ * 0.5 + 8;
      group.add(needle);

      // Luminous inner core sleeve
      const sleeveGeo = new THREE.CylinderGeometry(5.6, 5.6, deckZ * 0.65, 12);
      sleeveGeo.rotateX(Math.PI / 2);
      const sleeve = new THREE.Mesh(sleeveGeo, softGlowMat);
      sleeve.position.z = deckZ * 0.55;
      group.add(sleeve);

      // Gyro-collar rings
      for (const frac of [0.42, 0.76]) {
        const cz = deckZ * frac;
        const ringGeo = new THREE.TorusGeometry(14, 1.8, 8, 24);
        const ring = new THREE.Mesh(ringGeo, darkAlloyMat);
        ring.position.z = cz;
        group.add(ring);

        const glowRingGeo = new THREE.TorusGeometry(15.2, 0.9, 6, 24);
        const glowRing = new THREE.Mesh(glowRingGeo, glowMat);
        glowRing.position.z = cz;
        group.add(glowRing);
      }

      // 3 anchor pylons + dual-tier tension stays
      const anchorDist = mastH * 0.44;
      const stayMat = new THREE.LineBasicMaterial({
        color: primaryAccent,
        transparent: true,
        opacity: 0.55 * opacityScale,
      });
      for (let k = 0; k < 3; k++) {
        const ang = (k * 120 * Math.PI) / 180;
        const ax = Math.cos(ang) * anchorDist;
        const ay = Math.sin(ang) * anchorDist;

        const pylonGeo = new THREE.CylinderGeometry(4, 7, 14, 6);
        pylonGeo.rotateX(Math.PI / 2);
        const pylon = new THREE.Mesh(pylonGeo, darkAlloyMat);
        pylon.position.set(ax, ay, 7);
        group.add(pylon);

        for (const frac of [0.42, 0.76]) {
          const pts = [
            new THREE.Vector3(Math.cos(ang) * 14, Math.sin(ang) * 14, deckZ * frac),
            new THREE.Vector3(ax, ay, 11),
          ];
          group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), stayMat));
        }
      }
    } else {
      // EXO-TRUSS SPIRE (default 'lattice'):
      // 4 real 3D swept titanium exoskeleton legs + diagonal cross-bracing + luminous photonic spine
      const tiers = 4;
      const zStart = 14;
      const tierSpan = (deckZ - zStart) / tiers;
      const legRadiusAt = (t: number) => 24 * Math.pow(1 - t * 0.56, 1.05);

      // Luminous internal photonic fiber conduit running up the spine
      const spineGeo = new THREE.CylinderGeometry(2.6, 4.4, deckZ - 10, 12);
      spineGeo.rotateX(Math.PI / 2);
      const spine = new THREE.Mesh(spineGeo, glowMat);
      spine.position.z = (deckZ + 10) * 0.5;
      group.add(spine);

      // Translucent outer energy sheath around the photonic core
      const sheathGeo = new THREE.CylinderGeometry(4.8, 7.2, deckZ - 16, 12);
      sheathGeo.rotateX(Math.PI / 2);
      const sheath = new THREE.Mesh(sheathGeo, softGlowMat);
      sheath.position.z = (deckZ + 10) * 0.5;
      group.add(sheath);

      for (let tier = 0; tier < tiers; tier++) {
        const t0 = tier / tiers;
        const t1 = (tier + 1) / tiers;
        const z0 = zStart + tier * tierSpan;
        const z1 = zStart + (tier + 1) * tierSpan;
        const r0 = legRadiusAt(t0);
        const r1 = legRadiusAt(t1);

        const pts0: THREE.Vector3[] = [];
        const pts1: THREE.Vector3[] = [];
        for (let k = 0; k < 4; k++) {
          const ang = (k * Math.PI) / 2 + Math.PI / 4;
          pts0.push(new THREE.Vector3(Math.cos(ang) * r0, Math.sin(ang) * r0, z0));
          pts1.push(new THREE.Vector3(Math.cos(ang) * r1, Math.sin(ang) * r1, z1));
        }

        for (let k = 0; k < 4; k++) {
          const next = (k + 1) % 4;
          // Heavy brushed titanium corner leg
          group.add(createStrut(pts0[k], pts1[k], 3.1 - t0 * 1.1, 3.1 - t1 * 1.1, titaniumMat, 6));
          // Dark alloy horizontal ring beam
          group.add(createStrut(pts1[k], pts1[next], 1.7, 1.7, darkAlloyMat, 5));
          // Sleek diagonal X-brace struts
          group.add(createStrut(pts0[k], pts1[next], 1.15, 1.15, darkAlloyMat, 4));
          group.add(createStrut(pts0[next], pts1[k], 1.15, 1.15, darkAlloyMat, 4));
        }

        // Sculpted hexagonal equipment collar ring at mid-mast & upper-mast
        if (tier === 1 || tier === 2) {
          const collarGeo = new THREE.TorusGeometry(r1 * 1.06, 1.5, 6, 4);
          collarGeo.rotateZ(Math.PI / 4);
          const collar = new THREE.Mesh(collarGeo, glowMat);
          collar.position.z = z1;
          group.add(collar);
        }
      }
    }

    // 3. CANTILEVERED SKY-DECK & PHASED-ARRAY SECTOR BLADES
    const deckGeo = new THREE.CylinderGeometry(24, 18, 7, 6);
    deckGeo.rotateX(Math.PI / 2);
    const deck = new THREE.Mesh(deckGeo, darkAlloyMat);
    deck.position.z = deckZ;
    group.add(deck);

    const deckRimGeo = new THREE.TorusGeometry(24.5, 1.4, 8, 6);
    const deckRim = new THREE.Mesh(deckRimGeo, glowMat);
    deckRim.position.z = deckZ + 1.5;
    group.add(deckRim);

    // Sculpted Phased-Array 5G/LTE Sector Blades mounted on cantilevered arms
    const enabledSectors = tower.sectors.filter((s) => s.enabled);
    if (enabledSectors.length > 0) {
      const bladeBodyGeo = new THREE.BoxGeometry(11, 5.5, 30);
      const emitterFaceGeo = new THREE.BoxGeometry(7.2, 1.2, 24);
      const bladeBodyMat = new THREE.MeshStandardMaterial({
        color: isLight ? 0x1e293b : 0x0f1a26,
        metalness: 0.78,
        roughness: 0.25,
        transparent: dimmed,
        opacity: opacityScale,
      });
      const bladeBezelMat = new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        metalness: 0.9,
        roughness: 0.2,
        transparent: dimmed,
        opacity: opacityScale,
      });

      for (const sec of enabledSectors) {
        const azRad = (sec.azimuthDeg * Math.PI) / 180;
        const offsetR = 27;
        const px = Math.sin(azRad) * offsetR;
        const py = Math.cos(azRad) * offsetR;

        // Cantilever mounting boom from deck to blade
        group.add(
          createStrut(
            new THREE.Vector3(Math.sin(azRad) * 14, Math.cos(azRad) * 14, deckZ + 3),
            new THREE.Vector3(px, py, deckZ + 8),
            1.6,
            1.4,
            titaniumMat,
            5
          )
        );

        const panelHolder = new THREE.Group();
        panelHolder.position.set(px, py, deckZ + 10);
        panelHolder.rotation.order = 'ZYX';
        panelHolder.rotation.z = -azRad;
        panelHolder.rotation.x = -(sec.mechanicalTiltDeg * Math.PI) / 180;

        // Main carbon-alloy housing
        const body = new THREE.Mesh(bladeBodyGeo, bladeBodyMat);
        panelHolder.add(body);

        // Brushed titanium top & bottom aero caps
        const capGeo = new THREE.BoxGeometry(12, 6.2, 2.6);
        const capTop = new THREE.Mesh(capGeo, bladeBezelMat);
        capTop.position.z = 15.5;
        const capBot = new THREE.Mesh(capGeo, bladeBezelMat);
        capBot.position.z = -15.5;
        panelHolder.add(capTop, capBot);

        // Luminous phased-array emitter face (pointing outward along local +Y)
        const emitter = new THREE.Mesh(emitterFaceGeo, glowMat);
        emitter.position.y = 2.9;
        panelHolder.add(emitter);

        group.add(panelHolder);
      }
    }

    // 4. PHOTONIC CROWN HALO + LIGHTNING FINIAL + PULSING BEACON
    const crownBaseZ = deckZ + 22;

    // Upper tapered chrome finial needle
    const finialGeo = new THREE.CylinderGeometry(0.9, 4.2, 34, 8);
    finialGeo.rotateX(Math.PI / 2);
    const finial = new THREE.Mesh(finialGeo, titaniumMat);
    finial.position.z = deckZ + 22;
    group.add(finial);

    // Double concentric floating halo rings around the crown
    const outerHaloGeo = new THREE.TorusGeometry(20, 1.3, 8, 32);
    const outerHalo = new THREE.Mesh(outerHaloGeo, glowMat);
    outerHalo.position.z = crownBaseZ;
    group.add(outerHalo);

    const innerHaloGeo = new THREE.TorusGeometry(12.5, 1.1, 8, 24);
    const innerHalo = new THREE.Mesh(innerHaloGeo, titaniumMat);
    innerHalo.position.z = crownBaseZ + 6;
    group.add(innerHalo);

    // Crystalline aviation beacon orb + soft glowing aura shell
    const beaconCoreGeo = new THREE.OctahedronGeometry(6.8, 1);
    const beaconCoreMat = new THREE.MeshBasicMaterial({
      color: secondaryAccent,
      transparent: dimmed,
      opacity: opacityScale,
    });
    const beaconCore = new THREE.Mesh(beaconCoreGeo, beaconCoreMat);
    beaconCore.position.z = deckZ + 40;
    group.add(beaconCore);

    const beaconAuraGeo = new THREE.SphereGeometry(16, 18, 18);
    const beaconAuraMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.38 : 0.24) * opacityScale,
      depthWrite: false,
    });
    const beaconAura = new THREE.Mesh(beaconAuraGeo, beaconAuraMat);
    beaconAura.position.z = deckZ + 40;
    group.add(beaconAura);

    // Subtle tapered zenith beacon plume so ridge spires read monumentally on the eye-level horizon
    if (!dimmed) {
      const plumeH = isSelected ? 115 : 78;
      const plumeGeo = new THREE.CylinderGeometry(0.4, isSelected ? 7.5 : 5.5, plumeH, 12, 1, true);
      plumeGeo.rotateX(Math.PI / 2);
      const plumeMat = new THREE.MeshBasicMaterial({
        color: primaryAccent,
        transparent: true,
        opacity: isSelected ? 0.18 : 0.11,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const plume = new THREE.Mesh(plumeGeo, plumeMat);
      plume.position.z = deckZ + 40 + plumeH * 0.5;
      group.add(plume);
    }

    if (!dimmed) {
      this.beaconGlows.push({
        mat: beaconAuraMat,
        baseOpacity: isSelected ? 0.34 : 0.22,
        phase: index * 2.1,
      });
    }

    this.towerGroup.add(group);
    this.towerGroupsById.set(tower.id, group);
  }

  /**
   * Sleek Holographic 3D Directional RF Beam Shell:
   * Translucent volumetric field + crisp meridian sweep ribs + boresight vector line.
   */
  private buildHolographicSectorLobe(
    lobeColorHex: string,
    sector: SectorAntenna,
    parentGroup: THREE.Group,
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

    const samplePoint = (tu: number, tv: number): THREE.Vector3 => {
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
      return new THREE.Vector3(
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

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();

    const origin = new THREE.Vector3(0, 0, mastH - 12);
    const color = new THREE.Color(lobeColorHex);

    // Smooth translucent holographic shell (no ugly triangle wireframe clutter!)
    const shellMat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: isSelected ? 0.14 : 0.09,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geo, shellMat);
    mesh.position.copy(origin);
    parentGroup.add(mesh);

    // Clean architectural meridian contour arcs along the horizontal equator & main ridge
    const arcMat = new THREE.LineBasicMaterial({
      color,
      transparent: true,
      opacity: isSelected ? 0.55 : 0.34,
    });
    const eqPts: THREE.Vector3[] = [];
    for (let iu = 0; iu <= uSegs; iu++) {
      eqPts.push(samplePoint(iu / uSegs, 0.5).add(origin));
    }
    parentGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(eqPts), arcMat));

    if (!isOmni) {
      // Crisp boresight laser vector line from phased-array face to lobe apex
      const apex = samplePoint(0.5, 0.5).add(origin);
      const boreMat = new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: isSelected ? 0.82 : 0.52,
      });
      parentGroup.add(
        new THREE.Line(new THREE.BufferGeometry().setFromPoints([origin, apex]), boreMat)
      );

      // Vertical meridian rib along boresight
      const vertPts: THREE.Vector3[] = [];
      for (let iv = 0; iv <= vSegs; iv++) {
        vertPts.push(samplePoint(0.5, iv / vSegs).add(origin));
      }
      parentGroup.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(vertPts), arcMat));
    }
  }

  render(gl: WebGL2RenderingContext, options: maplibregl.CustomRenderMethodInput): void {
    if (!this.renderer || !options.defaultProjectionData?.mainMatrix) return;

    this.feedLinks.tick(
      this.reducedMotion ? 0 : performance.now() * 0.001,
      gl.drawingBufferWidth,
      gl.drawingBufferHeight
    );

    // Subtle real-time futuristic telemetry animations
    if (!this.reducedMotion) {
      const t = performance.now() * 0.001;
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

    const mapMatrix = new THREE.Matrix4().fromArray(
      options.defaultProjectionData.mainMatrix as unknown as number[]
    );
    this.camera.projectionMatrix = mapMatrix.multiply(this.originMatrix);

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
