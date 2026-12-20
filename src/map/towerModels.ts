import * as THREE from 'three';
import type { ProposedTower, SectorAntenna } from '../types/rf';

export interface AnimatedPulseRing {
  mesh: THREE.Mesh;
  mat: THREE.MeshBasicMaterial;
  phase: number;
  baseRadius: number;
}

export interface AnimatedSpinRing {
  obj: THREE.Object3D;
  speed: number;
}

export interface AnimatedBeaconGlow {
  mat: THREE.MeshBasicMaterial;
  baseOpacity: number;
  phase: number;
}

export interface TowerAnimHooks {
  pulseRings: AnimatedPulseRing[];
  spinRings: AnimatedSpinRing[];
  beaconGlows: AnimatedBeaconGlow[];
}

const UP_Y = new THREE.Vector3(0, 1, 0);

/**
 * Lightweight per-material static BufferGeometry batcher.
 * Turns hundreds of individual lattice struts, rungs, handrails, panels, and piers into
 * ~6-10 merged WebGL draw calls per tower so high-detail eye-level closeups stay at 60 fps.
 */
class GeometryBatcher {
  private buckets = new Map<THREE.Material, { positions: number[]; normals: number[] }>();

  add(geo: THREE.BufferGeometry, mat: THREE.Material, matrix?: THREE.Matrix4): void {
    const g = geo.index ? geo.toNonIndexed() : geo;
    if (!g.getAttribute('normal')) {
      g.computeVertexNormals();
    }
    const posAttr = g.getAttribute('position');
    const normAttr = g.getAttribute('normal');
    let bucket = this.buckets.get(mat);
    if (!bucket) {
      bucket = { positions: [], normals: [] };
      this.buckets.set(mat, bucket);
    }

    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    const normalMat = matrix ? new THREE.Matrix3().getNormalMatrix(matrix) : null;

    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      n.fromBufferAttribute(normAttr, i);
      if (matrix && normalMat) {
        v.applyMatrix4(matrix);
        n.applyMatrix3(normalMat).normalize();
      }
      bucket.positions.push(v.x, v.y, v.z);
      bucket.normals.push(n.x, n.y, n.z);
    }

    if (g !== geo) g.dispose();
    geo.dispose();
  }

  addStrut(
    a: THREE.Vector3,
    b: THREE.Vector3,
    rBottom: number,
    rTop: number,
    mat: THREE.Material,
    radialSegments = 5
  ): void {
    const dir = new THREE.Vector3().subVectors(b, a);
    const len = dir.length();
    if (len < 1e-4) return;
    const geo = new THREE.CylinderGeometry(rTop, rBottom, len, radialSegments, 1, false);
    const mid = new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);
    const quat = new THREE.Quaternion().setFromUnitVectors(UP_Y, dir.normalize());
    const m = new THREE.Matrix4().compose(mid, quat, new THREE.Vector3(1, 1, 1));
    this.add(geo, mat, m);
  }

  addCylinderZ(
    x: number,
    y: number,
    z: number,
    rTop: number,
    rBottom: number,
    height: number,
    radialSegments: number,
    mat: THREE.Material,
    rotZ = 0
  ): void {
    const geo = new THREE.CylinderGeometry(rTop, rBottom, height, radialSegments);
    geo.rotateX(Math.PI / 2);
    if (rotZ !== 0) geo.rotateZ(rotZ);
    const m = new THREE.Matrix4().makeTranslation(x, y, z);
    this.add(geo, mat, m);
  }

  addBox(
    w: number,
    d: number,
    h: number,
    pos: THREE.Vector3,
    mat: THREE.Material,
    rot?: THREE.Euler
  ): void {
    const geo = new THREE.BoxGeometry(w, d, h);
    const quat = rot ? new THREE.Quaternion().setFromEuler(rot) : new THREE.Quaternion();
    const m = new THREE.Matrix4().compose(pos, quat, new THREE.Vector3(1, 1, 1));
    this.add(geo, mat, m);
  }

  addTorusZ(
    z: number,
    radius: number,
    tube: number,
    radialSegs: number,
    tubularSegs: number,
    mat: THREE.Material,
    rotZ = 0
  ): void {
    const geo = new THREE.TorusGeometry(radius, tube, radialSegs, tubularSegs);
    if (rotZ !== 0) geo.rotateZ(rotZ);
    const m = new THREE.Matrix4().makeTranslation(0, 0, z);
    this.add(geo, mat, m);
  }

  flushInto(group: THREE.Group): void {
    for (const [mat, data] of this.buckets.entries()) {
      if (data.positions.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(data.positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(data.normals, 3));
      const mesh = new THREE.Mesh(geo, mat);
      group.add(mesh);
    }
    this.buckets.clear();
  }
}

/**
 * High-performance shrouded white microwave drum dish (matching Philippine island backhaul drums):
 * cylindrical radome shroud, slightly convex matte radome face, dark weather gasket rim,
 * tapered rear reflector housing, and steel mounting bracket back to the tower leg.
 */
function addShroudedMicrowaveDrum(
  batch: GeometryBatcher,
  mountOrigin: THREE.Vector3,
  azimuthRad: number,
  drumRadius: number,
  standoffDist: number,
  radomeMat: THREE.Material,
  shroudMat: THREE.Material,
  gasketMat: THREE.Material,
  steelMat: THREE.Material
): void {
  const dir = new THREE.Vector3(Math.sin(azimuthRad), Math.cos(azimuthRad), 0);
  const side = new THREE.Vector3(Math.cos(azimuthRad), -Math.sin(azimuthRad), 0);
  const center = mountOrigin.clone().addScaledVector(dir, standoffDist);

  // Steel mounting pipe + upper/lower diagonal stabilizing arms back to tower trunk
  const rearAnchor = center.clone().addScaledVector(dir, -drumRadius * 0.55);
  batch.addStrut(mountOrigin, rearAnchor, 0.85, 0.85, steelMat, 5);
  batch.addStrut(
    mountOrigin.clone().add(new THREE.Vector3(0, 0, drumRadius * 0.9)),
    rearAnchor.clone().add(new THREE.Vector3(0, 0, drumRadius * 0.3)),
    0.55,
    0.55,
    steelMat,
    4
  );
  batch.addStrut(
    mountOrigin.clone().add(new THREE.Vector3(0, 0, -drumRadius * 0.9)),
    rearAnchor.clone().add(new THREE.Vector3(0, 0, -drumRadius * 0.3)),
    0.55,
    0.55,
    steelMat,
    4
  );

  // Vertical mounting pipe behind the drum
  batch.addStrut(
    rearAnchor.clone().add(new THREE.Vector3(0, 0, -drumRadius * 0.85)),
    rearAnchor.clone().add(new THREE.Vector3(0, 0, drumRadius * 0.85)),
    0.7,
    0.7,
    steelMat,
    5
  );

  // Align cylinder +Y axis along outward beam direction `dir`
  const aimQuat = new THREE.Quaternion().setFromUnitVectors(UP_Y, dir);
  const depth = drumRadius * 0.72;

  // Cylindrical high-performance shroud body
  const shroudGeo = new THREE.CylinderGeometry(drumRadius, drumRadius * 0.98, depth, 20);
  const shroudMat4 = new THREE.Matrix4().compose(center, aimQuat, new THREE.Vector3(1, 1, 1));
  batch.add(shroudGeo, shroudMat, shroudMat4);

  // Tapered rear reflector cone housing
  const rearPos = center.clone().addScaledVector(dir, -depth * 0.68);
  const rearGeo = new THREE.CylinderGeometry(drumRadius * 0.94, drumRadius * 0.38, depth * 0.52, 16);
  const rearMat4 = new THREE.Matrix4().compose(rearPos, aimQuat, new THREE.Vector3(1, 1, 1));
  batch.add(rearGeo, shroudMat, rearMat4);

  // Weather gasket rim ring around the front edge of the shroud
  const rimPos = center.clone().addScaledVector(dir, depth * 0.49);
  const rimGeo = new THREE.CylinderGeometry(drumRadius * 1.03, drumRadius * 1.03, depth * 0.08, 20);
  const rimMat4 = new THREE.Matrix4().compose(rimPos, aimQuat, new THREE.Vector3(1, 1, 1));
  batch.add(rimGeo, gasketMat, rimMat4);

  // Slightly convex matte-white radome front cover
  const coverPos = center.clone().addScaledVector(dir, depth * 0.54);
  const coverGeo = new THREE.CylinderGeometry(drumRadius * 0.88, drumRadius * 0.98, depth * 0.14, 20);
  const coverMat4 = new THREE.Matrix4().compose(coverPos, aimQuat, new THREE.Vector3(1, 1, 1));
  batch.add(coverGeo, radomeMat, coverMat4);

  // Side sway brace stabilizer strut
  const braceFrom = mountOrigin.clone().addScaledVector(side, drumRadius * 0.7);
  const braceTo = center.clone().addScaledVector(side, drumRadius * 0.65);
  batch.addStrut(braceFrom, braceTo, 0.42, 0.42, steelMat, 4);
}

/**
 * Add a realistic cantilevered service platform ("crow's nest") with diagonal under-braces
 * and a 360-degree safety guardrail with posts.
 */
function addMaintenancePlatform(
  batch: GeometryBatcher,
  platformZ: number,
  trunkRadiusAtPlatform: number,
  platformRadius: number,
  railHeight: number,
  sides: number,
  deckMat: THREE.Material,
  railMat: THREE.Material,
  braceMat: THREE.Material
): void {
  // Steel platform floor ring / solid octagonal deck
  batch.addCylinderZ(0, 0, platformZ, platformRadius, platformRadius * 0.97, 1.8, sides, deckMat, Math.PI / sides);

  // Outer lip ring
  batch.addTorusZ(platformZ + 0.5, platformRadius * 0.99, 0.65, 6, sides, railMat, Math.PI / sides);

  // Diagonal knee braces from trunk legs underneath up to the platform rim
  const braceDropZ = Math.max(8, (platformRadius - trunkRadiusAtPlatform) * 1.15);
  for (let i = 0; i < sides; i++) {
    const ang = (i * Math.PI * 2) / sides + Math.PI / sides;
    const inner = new THREE.Vector3(
      Math.cos(ang) * trunkRadiusAtPlatform * 0.95,
      Math.sin(ang) * trunkRadiusAtPlatform * 0.95,
      platformZ - braceDropZ
    );
    const outer = new THREE.Vector3(
      Math.cos(ang) * platformRadius * 0.92,
      Math.sin(ang) * platformRadius * 0.92,
      platformZ - 0.6
    );
    batch.addStrut(inner, outer, 0.65, 0.6, braceMat, 4);

    // Vertical handrail stanchion post
    const postBot = new THREE.Vector3(
      Math.cos(ang) * platformRadius * 0.96,
      Math.sin(ang) * platformRadius * 0.96,
      platformZ + 0.6
    );
    const postTop = postBot.clone().add(new THREE.Vector3(0, 0, railHeight));
    batch.addStrut(postBot, postTop, 0.42, 0.42, railMat, 4);
  }

  // Top & mid horizontal safety guardrails
  batch.addTorusZ(platformZ + railHeight, platformRadius * 0.96, 0.45, 5, sides, railMat, Math.PI / sides);
  batch.addTorusZ(platformZ + railHeight * 0.52, platformRadius * 0.96, 0.36, 5, sides, railMat, Math.PI / sides);
}

/**
 * Add paired matte-white cellular sector radome panels + steel pipe mounts + rear RRU boxes
 * around the upper antenna ring, faithfully capturing real Philippine macro installations.
 */
function addSectorPanelCluster(
  batch: GeometryBatcher,
  azDeg: number,
  tiltDeg: number,
  ringZ: number,
  mountRadius: number,
  panelHeight: number,
  panelWidth: number,
  panelDepth: number,
  paired: boolean,
  radomeMat: THREE.Material,
  housingMat: THREE.Material,
  steelMat: THREE.Material,
  rruMat: THREE.Material,
  accentMat?: THREE.Material
): void {
  const azRad = (azDeg * Math.PI) / 180;
  const fwd = new THREE.Vector3(Math.sin(azRad), Math.cos(azRad), 0);
  const right = new THREE.Vector3(Math.cos(azRad), -Math.sin(azRad), 0);
  const faceCenter = fwd.clone().multiplyScalar(mountRadius).setZ(ringZ);

  // Horizontal standoff face-boom + diagonal stabilizer from inner ring
  const innerAttach = fwd.clone().multiplyScalar(mountRadius * 0.45).setZ(ringZ);
  batch.addStrut(innerAttach, faceCenter.clone().addScaledVector(fwd, -1.6), 0.75, 0.7, steelMat, 5);
  batch.addStrut(
    innerAttach.clone().add(new THREE.Vector3(0, 0, -panelHeight * 0.28)),
    faceCenter.clone().addScaledVector(fwd, -1.6).add(new THREE.Vector3(0, 0, -panelHeight * 0.28)),
    0.55,
    0.55,
    steelMat,
    4
  );

  const offsets = paired ? [-panelWidth * 0.92, panelWidth * 0.92] : [0];
  if (paired) {
    // Horizontal cross-bar T-arm connecting the paired panels
    const barZOffsets = [-panelHeight * 0.26, panelHeight * 0.24];
    for (const bz of barZOffsets) {
      const pL = faceCenter
        .clone()
        .addScaledVector(fwd, -1.6)
        .addScaledVector(right, -panelWidth * 1.15)
        .add(new THREE.Vector3(0, 0, bz));
      const pR = faceCenter
        .clone()
        .addScaledVector(fwd, -1.6)
        .addScaledVector(right, panelWidth * 1.15)
        .add(new THREE.Vector3(0, 0, bz));
      batch.addStrut(pL, pR, 0.55, 0.55, steelMat, 4);
    }
  }

  const euler = new THREE.Euler(-(tiltDeg * Math.PI) / 180, 0, -azRad, 'ZYX');

  for (let i = 0; i < offsets.length; i++) {
    const off = offsets[i];
    // Second panel in a pair slightly shorter (typical LTE + 5G/mid-band pair)
    const h = i === 1 ? panelHeight * 0.84 : panelHeight;
    const pCenter = faceCenter
      .clone()
      .addScaledVector(right, off)
      .add(new THREE.Vector3(0, 0, (h - panelHeight) * 0.15));

    // Vertical galvanized mounting pipe directly behind the panel
    const pipeBase = pCenter.clone().addScaledVector(fwd, -panelDepth * 0.85);
    batch.addStrut(
      pipeBase.clone().add(new THREE.Vector3(0, 0, -h * 0.54)),
      pipeBase.clone().add(new THREE.Vector3(0, 0, h * 0.54)),
      0.52,
      0.52,
      steelMat,
      5
    );

    // Rear aluminum back-housing
    batch.addBox(
      panelWidth * 0.96,
      panelDepth * 0.45,
      h * 0.98,
      pCenter.clone().addScaledVector(fwd, -panelDepth * 0.26),
      housingMat,
      euler
    );

    // Matte off-white fiberglass radome front shell
    batch.addBox(
      panelWidth,
      panelDepth * 0.65,
      h,
      pCenter.clone().addScaledVector(fwd, panelDepth * 0.18),
      radomeMat,
      euler
    );

    // Clean weatherproof top & bottom radome end-caps
    batch.addBox(
      panelWidth * 1.04,
      panelDepth * 1.05,
      h * 0.055,
      pCenter.clone().add(new THREE.Vector3(0, 0, h * 0.5)),
      housingMat,
      euler
    );
    batch.addBox(
      panelWidth * 1.04,
      panelDepth * 1.05,
      h * 0.055,
      pCenter.clone().add(new THREE.Vector3(0, 0, -h * 0.5)),
      housingMat,
      euler
    );

    // Subtle telemetry strip along the side edge on proposed towers
    if (accentMat && i === 0) {
      batch.addBox(
        panelWidth * 0.16,
        panelDepth * 0.42,
        h * 0.72,
        pCenter.clone().addScaledVector(right, panelWidth * 0.52),
        accentMat,
        euler
      );
    }

    // Compact Remote Radio Unit (RRU) tucked behind the pipe on the inner ring
    if (i === 0) {
      const rruPos = pCenter
        .clone()
        .addScaledVector(fwd, -panelDepth * 1.7)
        .add(new THREE.Vector3(0, 0, -h * 0.12));
      batch.addBox(panelWidth * 0.75, panelDepth * 0.8, h * 0.28, rruPos, rruMat, euler);
    }
  }
}

/**
 * Add a realistic Philippine existing town cell tower modeled directly after the user's
 * field photograph of the San Pascual / Burias Island macro tower:
 *  - Concrete foundation pad, corner piers, BTS equipment cabin & waveguide ice-bridge
 *  - 6-band alternating CAAP aviation red-orange & matte white tapered 4-leg X-braced steel lattice
 *  - Internal climbing ladder & coaxial feeder tray
 *  - Dual stacked side-mounted white shrouded high-performance microwave backhaul drum dishes
 *  - Red cantilevered octagonal maintenance platform ("crow's nest") with knee braces & safety rail
 *  - 6 paired off-white rectangular LTE sector radome panels + RRUs on the crown ring
 *  - Lightning arrestor finial + twin pulsing red aviation obstruction beacons
 */
export function buildExistingPhotoLatticeTower(
  basePos: THREE.Vector3,
  mastH: number,
  accentHex: string,
  index: number,
  anim: TowerAnimHooks
): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(basePos);
  const batch = new GeometryBatcher();

  const accent = new THREE.Color(accentHex);

  // Materials calibrated to match real sun-lit Philippine coastal aviation steel
  const concreteMat = new THREE.MeshStandardMaterial({
    color: 0x6b7280,
    metalness: 0.12,
    roughness: 0.86,
  });
  const shelterMat = new THREE.MeshStandardMaterial({
    color: 0xd8dee6,
    metalness: 0.25,
    roughness: 0.58,
  });
  const aviationRedMat = new THREE.MeshStandardMaterial({
    color: 0xd1442f,
    metalness: 0.34,
    roughness: 0.46,
  });
  const aviationWhiteMat = new THREE.MeshStandardMaterial({
    color: 0xeef2f6,
    metalness: 0.28,
    roughness: 0.44,
  });
  const galvanizedMat = new THREE.MeshStandardMaterial({
    color: 0xc2ceda,
    metalness: 0.4,
    roughness: 0.38,
  });
  const radomeWhiteMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    metalness: 0.08,
    roughness: 0.3,
  });
  const rruDarkMat = new THREE.MeshStandardMaterial({
    color: 0x435160,
    metalness: 0.35,
    roughness: 0.46,
  });

  // 1. GROUND COMPOUND: Deep-anchored concrete foundation + 4 leg piers + BTS shelter + carrier ring
  // Extending the concrete skirt below z=0 ensures zero floating corners on steep exaggerated ridges
  const rBase = Math.max(12.5, mastH * 0.088);
  const rTop = Math.max(4.6, rBase * 0.36);

  batch.addBox(rBase * 2.55, rBase * 2.55, 16.0, new THREE.Vector3(0, 0, -4.8), concreteMat);
  for (let k = 0; k < 4; k++) {
    const ang = (k * Math.PI) / 2 + Math.PI / 4;
    batch.addCylinderZ(Math.cos(ang) * rBase, Math.sin(ang) * rBase, 1.5, 2.2, 2.8, 11.0, 6, concreteMat);
  }

  // Compact outdoor BTS equipment shelter on a deep-anchored hillside footing + waveguide ice-bridge
  const shelterAngle = index * 1.35 + 0.5;
  const shelterDist = rBase * 1.48;
  const sx = Math.cos(shelterAngle) * shelterDist;
  const sy = Math.sin(shelterAngle) * shelterDist;
  const shelterRot = new THREE.Euler(0, 0, shelterAngle);
  batch.addBox(11.4, 8.4, 15.0, new THREE.Vector3(sx, sy, -5.6), concreteMat, shelterRot);
  batch.addBox(10.5, 7.5, 8.2, new THREE.Vector3(sx, sy, 5.8), shelterMat, shelterRot);
  batch.addBox(11.1, 8.1, 1.0, new THREE.Vector3(sx, sy, 10.2), galvanizedMat, shelterRot);
  batch.addStrut(
    new THREE.Vector3(sx * 0.72, sy * 0.72, 8.2),
    new THREE.Vector3(0, 0, 10.5),
    0.8,
    0.8,
    galvanizedMat,
    4
  );

  // Subtle flush carrier identification ring
  const ringGeo = new THREE.RingGeometry(rBase * 1.9, rBase * 2.18, 32);
  const ringMat = new THREE.MeshBasicMaterial({
    color: accent,
    transparent: true,
    opacity: 0.62,
    side: THREE.DoubleSide,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.position.z = 2.4;
  group.add(ring);

  // 2. 6-BAND TAPERED 4-LEG AVIATION RED/WHITE STEEL LATTICE (with double-bay X-bracing)
  const platformZ = mastH * 0.84;
  const crownTopZ = mastH * 0.96;
  const zStart = 5.5;
  const trunkSpan = platformZ - zStart;
  // 5 alternating trunk bands (Red -> White -> Red -> White -> Red) + Red crown headframe
  const bands = 5;
  const subBaysPerBand = 2;
  const totalBays = bands * subBaysPerBand;
  const baySpan = trunkSpan / totalBays;

  const radiusAt = (frac: number) => rBase + (rTop - rBase) * Math.pow(frac, 0.88);

  // Central internal climbing ladder + coaxial waveguide feeder tray
  const ladderOff = rTop * 0.34;
  batch.addStrut(
    new THREE.Vector3(ladderOff, -0.7, zStart),
    new THREE.Vector3(ladderOff, -0.7, platformZ),
    0.34,
    0.34,
    galvanizedMat,
    4
  );
  batch.addStrut(
    new THREE.Vector3(ladderOff, 0.7, zStart),
    new THREE.Vector3(ladderOff, 0.7, platformZ),
    0.34,
    0.34,
    galvanizedMat,
    4
  );
  // Coaxial cable bundle riser next to ladder
  batch.addStrut(
    new THREE.Vector3(-ladderOff * 0.7, 0, zStart),
    new THREE.Vector3(-ladderOff * 0.7, 0, platformZ + 8),
    0.75,
    0.65,
    rruDarkMat,
    6
  );

  for (let bay = 0; bay < totalBays; bay++) {
    const f0 = bay / totalBays;
    const f1 = (bay + 1) / totalBays;
    const z0 = zStart + bay * baySpan;
    const z1 = zStart + (bay + 1) * baySpan;
    const r0 = radiusAt(f0);
    const r1 = radiusAt(f1);

    const bandIdx = Math.floor(bay / subBaysPerBand);
    const mat = bandIdx % 2 === 0 ? aviationRedMat : aviationWhiteMat;

    const legR0 = 1.25 - f0 * 0.48;
    const legR1 = 1.25 - f1 * 0.48;
    const braceR = Math.max(0.36, 0.62 - f0 * 0.22);

    const pts0: THREE.Vector3[] = [];
    const pts1: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2 + Math.PI / 4;
      pts0.push(new THREE.Vector3(Math.cos(ang) * r0, Math.sin(ang) * r0, z0));
      pts1.push(new THREE.Vector3(Math.cos(ang) * r1, Math.sin(ang) * r1, z1));
    }

    for (let k = 0; k < 4; k++) {
      const next = (k + 1) % 4;
      // Corner legs
      batch.addStrut(pts0[k], pts1[k], legR0, legR1, mat, 5);
      // Top horizontal girt
      batch.addStrut(pts1[k], pts1[next], braceR * 1.12, braceR * 1.12, mat, 4);
      // Full X-bracing on every face
      batch.addStrut(pts0[k], pts1[next], braceR, braceR, mat, 4);
      batch.addStrut(pts0[next], pts1[k], braceR, braceR, mat, 4);
    }

    // Internal horizontal plan brace every band boundary
    if (bay % subBaysPerBand === 1) {
      batch.addStrut(pts1[0], pts1[2], braceR * 0.85, braceR * 0.85, mat, 4);
      batch.addStrut(pts1[1], pts1[3], braceR * 0.85, braceR * 0.85, mat, 4);
    }
  }

  // Upper straight red lattice collar above platform up to antenna headframe
  {
    const pts0: THREE.Vector3[] = [];
    const pts1: THREE.Vector3[] = [];
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2 + Math.PI / 4;
      pts0.push(new THREE.Vector3(Math.cos(ang) * rTop, Math.sin(ang) * rTop, platformZ));
      pts1.push(new THREE.Vector3(Math.cos(ang) * rTop, Math.sin(ang) * rTop, crownTopZ));
    }
    for (let k = 0; k < 4; k++) {
      const next = (k + 1) % 4;
      batch.addStrut(pts0[k], pts1[k], 0.82, 0.78, aviationRedMat, 5);
      batch.addStrut(pts1[k], pts1[next], 0.58, 0.58, aviationRedMat, 4);
      batch.addStrut(pts0[k], pts1[next], 0.44, 0.44, aviationRedMat, 4);
      batch.addStrut(pts0[next], pts1[k], 0.44, 0.44, aviationRedMat, 4);
    }
  }

  // 3. DUAL STACKED SHROUDED WHITE MICROWAVE DRUMS (iconic feature from the user's photo!)
  const drumAz = (index === 0 ? 52 : index === 1 ? 38 : 68) * (Math.PI / 180);
  const upperDrumZ = zStart + trunkSpan * 0.72;
  const lowerDrumZ = zStart + trunkSpan * 0.56;
  const upperTrunkR = radiusAt(0.72);
  const lowerTrunkR = radiusAt(0.56);

  addShroudedMicrowaveDrum(
    batch,
    new THREE.Vector3(Math.sin(drumAz) * upperTrunkR * 0.9, Math.cos(drumAz) * upperTrunkR * 0.9, upperDrumZ),
    drumAz,
    Math.max(5.8, mastH * 0.036),
    Math.max(5.2, mastH * 0.032),
    radomeWhiteMat,
    aviationWhiteMat,
    rruDarkMat,
    galvanizedMat
  );
  addShroudedMicrowaveDrum(
    batch,
    new THREE.Vector3(
      Math.sin(drumAz + 0.16) * lowerTrunkR * 0.9,
      Math.cos(drumAz + 0.16) * lowerTrunkR * 0.9,
      lowerDrumZ
    ),
    drumAz + 0.16,
    Math.max(4.4, mastH * 0.028),
    Math.max(4.6, mastH * 0.028),
    radomeWhiteMat,
    aviationWhiteMat,
    rruDarkMat,
    galvanizedMat
  );

  // 4. RED CANTILEVERED MAINTENANCE PLATFORM ("Crow's Nest") + SAFETY HANDRAIL
  const platR = Math.max(10.5, rTop * 2.15);
  const railH = Math.max(5.5, mastH * 0.038);
  addMaintenancePlatform(
    batch,
    platformZ,
    rTop,
    platR,
    railH,
    8,
    aviationRedMat,
    aviationRedMat,
    aviationRedMat
  );

  // 5. CROWN 6-PANEL WHITE LTE SECTOR ARRAY + REAR RRUs (3 faces × 2 paired panels)
  const panelH = Math.max(14, mastH * 0.095);
  const panelW = Math.max(2.6, panelH * 0.18);
  const panelD = Math.max(1.5, panelW * 0.58);
  const antennaZ = platformZ + railH + panelH * 0.34;
  const mountR = platR * 1.02;

  for (let s = 0; s < 3; s++) {
    const az = (s * 120 + index * 25) % 360;
    addSectorPanelCluster(
      batch,
      az,
      2,
      antennaZ,
      mountR,
      panelH,
      panelW,
      panelD,
      true,
      radomeWhiteMat,
      galvanizedMat,
      aviationRedMat,
      rruDarkMat
    );
  }

  // 6. LIGHTNING ARRESTOR ROD + TWIN RED AVIATION OBSTRUCTION BEACONS
  const finialTopZ = crownTopZ + Math.max(16, mastH * 0.11);
  batch.addStrut(
    new THREE.Vector3(0, 0, crownTopZ),
    new THREE.Vector3(0, 0, finialTopZ),
    0.65,
    0.18,
    galvanizedMat,
    6
  );
  // Small dual-lamp crossbar just below lightning tip
  const beaconZ = crownTopZ + Math.max(9, mastH * 0.06);
  batch.addStrut(
    new THREE.Vector3(-2.6, 0, beaconZ),
    new THREE.Vector3(2.6, 0, beaconZ),
    0.32,
    0.32,
    aviationRedMat,
    4
  );

  batch.flushInto(group);

  // Compact glowing aviation red strobe domes (animated gently)
  const strobeCoreMat = new THREE.MeshBasicMaterial({ color: 0xff4b3e });
  const strobeAuraMat = new THREE.MeshBasicMaterial({
    color: 0xff3b30,
    transparent: true,
    opacity: 0.32,
    depthWrite: false,
  });
  for (const bx of [-2.4, 2.4]) {
    const dome = new THREE.Mesh(new THREE.SphereGeometry(1.15, 8, 8), strobeCoreMat);
    dome.position.set(bx, 0, beaconZ + 1.1);
    group.add(dome);
  }
  const aura = new THREE.Mesh(new THREE.SphereGeometry(4.4, 12, 12), strobeAuraMat);
  aura.position.set(0, 0, beaconZ + 1.1);
  group.add(aura);
  anim.beaconGlows.push({
    mat: strobeAuraMat,
    baseOpacity: 0.34,
    phase: index * 1.9 + 0.6,
  });

  return group;
}

/**
 * Compact galvanized hilltop relay / mainland backhaul feed mast (visually distinct from
 * red-and-white existing town cellular towers and taller proposed macro towers).
 */
export function buildRelayFeedMast(
  basePos: THREE.Vector3,
  mastH: number,
  accentHex: string
): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(basePos);
  const batch = new GeometryBatcher();

  const steelMat = new THREE.MeshStandardMaterial({
    color: 0xcbd5e1,
    metalness: 0.72,
    roughness: 0.34,
  });
  const darkMat = new THREE.MeshStandardMaterial({
    color: 0x2a394a,
    metalness: 0.55,
    roughness: 0.5,
  });
  const solarMat = new THREE.MeshStandardMaterial({
    color: 0x16314c,
    metalness: 0.65,
    roughness: 0.24,
  });
  const accent = new THREE.Color(accentHex);

  const rBase = Math.max(8, mastH * 0.068);
  const rTop = Math.max(3.4, rBase * 0.42);
  batch.addBox(rBase * 2.3, rBase * 2.3, 14.0, new THREE.Vector3(0, 0, -4.2), darkMat);

  // Small off-grid solar panel rack at base
  batch.addBox(
    7.5,
    5.2,
    0.55,
    new THREE.Vector3(rBase * 1.25, 0, 5.2),
    solarMat,
    new THREE.Euler(0.32, 0, 0)
  );
  batch.addStrut(
    new THREE.Vector3(rBase * 1.25, 0, 1.5),
    new THREE.Vector3(rBase * 1.25, 0, 5.0),
    0.55,
    0.55,
    steelMat,
    4
  );

  // 4-bay triangular galvanized lattice mast
  const bays = 4;
  const zStart = 3.0;
  const topZ = mastH * 0.94;
  const span = (topZ - zStart) / bays;
  for (let b = 0; b < bays; b++) {
    const f0 = b / bays;
    const f1 = (b + 1) / bays;
    const z0 = zStart + b * span;
    const z1 = zStart + (b + 1) * span;
    const r0 = rBase + (rTop - rBase) * f0;
    const r1 = rBase + (rTop - rBase) * f1;
    const pts0: THREE.Vector3[] = [];
    const pts1: THREE.Vector3[] = [];
    for (let k = 0; k < 3; k++) {
      const ang = (k * Math.PI * 2) / 3;
      pts0.push(new THREE.Vector3(Math.cos(ang) * r0, Math.sin(ang) * r0, z0));
      pts1.push(new THREE.Vector3(Math.cos(ang) * r1, Math.sin(ang) * r1, z1));
    }
    for (let k = 0; k < 3; k++) {
      const next = (k + 1) % 3;
      batch.addStrut(pts0[k], pts1[k], 0.95 - f0 * 0.3, 0.95 - f1 * 0.3, steelMat, 5);
      batch.addStrut(pts1[k], pts1[next], 0.52, 0.52, steelMat, 4);
      batch.addStrut(pts0[k], pts1[next], 0.42, 0.42, darkMat, 4);
    }
  }

  // Lightning finial
  batch.addStrut(
    new THREE.Vector3(0, 0, topZ),
    new THREE.Vector3(0, 0, mastH + 8),
    0.45,
    0.15,
    steelMat,
    5
  );
  batch.flushInto(group);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(rBase * 1.6, rBase * 1.88, 24),
    new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.65, side: THREE.DoubleSide })
  );
  ring.position.z = 2.0;
  group.add(ring);

  const tip = new THREE.Mesh(
    new THREE.SphereGeometry(2.2, 10, 10),
    new THREE.MeshBasicMaterial({ color: accent })
  );
  tip.position.z = topZ + 3;
  group.add(tip);

  return group;
}

/**
 * Upgraded Proposed New Macro Tower (3 authentic next-gen Philippine coastal designs):
 *  - 'lattice': 240 kph typhoon-rated hot-dip galvanized 6-bay X-braced steel lattice with
 *    internal ladder, dark-slate cross-bracing, cantilevered grated service crow's nest & guardrail
 *  - 'monopole': Tapered 16-sided galvanized steel polygonal monopole with bolted flange collars,
 *    base service door, safety ladder rail & circular 3-sector headframe
 *  - 'guyed': Slender triangular 8-bay galvanized lattice guyed mast with 3 concrete anchor piers
 *    and dual-tier tensioned steel guy cables
 *
 * All 3 include an off-grid solar-hybrid battery shelter compound, realistic paired matte-white
 * 4G/5G phased-array radome panels + RRUs (auto 3-face 6-panel crown for all-round sites, or exact
 * azimuth/tilt for directional sectors), sleek telemetry accents (cyan / brass when selected),
 * lightning arrestor finial, and animated beacon + radar pulse ring.
 */
export function buildProposedMacroTower(
  tower: ProposedTower,
  basePos: THREE.Vector3,
  mastH: number,
  isSelected: boolean,
  isLight: boolean,
  dimmed: boolean,
  index: number,
  anim: TowerAnimHooks
): THREE.Group {
  const group = new THREE.Group();
  group.position.copy(basePos);
  const batch = new GeometryBatcher();

  const primaryAccent = isSelected
    ? new THREE.Color(isLight ? 0xd97706 : 0xf0be56) // Signal brass-gold when selected
    : new THREE.Color(isLight ? 0x0284c7 : 0x38d9f5); // Clean ice-cyan when unselected
  const secondaryAccent = new THREE.Color(isSelected ? 0xfff3c4 : 0xbef5ff);
  const opacityScale = dimmed ? 0.34 : 1.0;

  // Realistic next-gen marine galvanized + architectural slate palette (balanced PBR for non-IBL scene)
  const galvanizedMat = new THREE.MeshStandardMaterial({
    color: isLight ? 0xdbe4ee : 0xe4edf6,
    metalness: 0.4,
    roughness: 0.35,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const slateSteelMat = new THREE.MeshStandardMaterial({
    color: isLight ? 0x465a6e : 0x4d647a,
    metalness: 0.38,
    roughness: 0.4,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const concreteMat = new THREE.MeshStandardMaterial({
    color: isLight ? 0x8f9aa6 : 0x677483,
    metalness: 0.12,
    roughness: 0.85,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const radomeWhiteMat = new THREE.MeshStandardMaterial({
    color: 0xf8fafc,
    metalness: 0.08,
    roughness: 0.28,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const rruDarkMat = new THREE.MeshStandardMaterial({
    color: 0x3d4d5e,
    metalness: 0.38,
    roughness: 0.42,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const solarCellMat = new THREE.MeshStandardMaterial({
    color: 0x1d476e,
    metalness: 0.45,
    roughness: 0.22,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const accentTrimMat = new THREE.MeshStandardMaterial({
    color: primaryAccent,
    emissive: primaryAccent,
    emissiveIntensity: isSelected ? 0.58 : 0.38,
    metalness: 0.35,
    roughness: 0.32,
    transparent: dimmed,
    opacity: opacityScale,
  });
  const glowMat = new THREE.MeshBasicMaterial({
    color: primaryAccent,
    transparent: true,
    opacity: (isSelected ? 0.94 : 0.8) * opacityScale,
  });
  const softGlowMat = new THREE.MeshBasicMaterial({
    color: primaryAccent,
    transparent: true,
    opacity: (isSelected ? 0.34 : 0.22) * opacityScale,
    side: THREE.DoubleSide,
    depthWrite: false,
  });

  // 1. ARCHITECTURAL CONCRETE COMPOUND + OFF-GRID SOLAR BATTERY SHELTER + TELEMETRY RING
  const rBase = Math.max(15.5, mastH * 0.076);
  const rTop = Math.max(5.6, rBase * 0.35);

  // Deep-anchored stepped octagonal concrete foundation pad (never floats on steep slopes)
  batch.addCylinderZ(0, 0, -5.8, rBase * 1.48, rBase * 1.66, 20.4, 8, concreteMat, Math.PI / 8);
  batch.addCylinderZ(0, 0, 5.2, rBase * 1.18, rBase * 1.3, 2.4, 8, slateSteelMat, Math.PI / 8);

  // Modern off-grid LiFePO4 battery / BTS shelter on deep ridge footing with angled rooftop solar PV array
  const shelterDist = rBase * 1.38;
  const sPos = new THREE.Vector3(shelterDist, -rBase * 0.35, 7.6);
  batch.addBox(13.6, 10.0, 18.0, new THREE.Vector3(sPos.x, sPos.y, -6.1), concreteMat);
  batch.addBox(12.5, 9.0, 9.4, sPos, galvanizedMat);
  batch.addBox(13.0, 9.5, 1.1, sPos.clone().add(new THREE.Vector3(0, 0, 5.1)), slateSteelMat);
  // Dual tilted rooftop solar arrays
  batch.addBox(
    13.8,
    10.4,
    0.7,
    sPos.clone().add(new THREE.Vector3(0, 0, 7.3)),
    solarCellMat,
    new THREE.Euler(0.24, 0, 0)
  );
  // Ice-bridge cable gantry connecting shelter to tower trunk
  batch.addStrut(
    sPos.clone().add(new THREE.Vector3(-6.2, 0.5, 2.4)),
    new THREE.Vector3(rBase * 0.35, 0, 11.2),
    0.9,
    0.9,
    slateSteelMat,
    4
  );

  // Glowing perimeter collar + rotating telemetry reticle + animated expanding radar pulse
  const collarR = rBase * 1.66;
  const baseCollar = new THREE.Mesh(new THREE.RingGeometry(collarR, collarR + 3.2, 32), glowMat);
  baseCollar.position.z = 3.2;
  group.add(baseCollar);

  const groundAura = new THREE.Mesh(
    new THREE.RingGeometry(collarR + 3, collarR + (isSelected ? 42 : 28), 36),
    new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: (isSelected ? 0.14 : 0.08) * opacityScale,
      side: THREE.DoubleSide,
      depthWrite: false,
    })
  );
  groundAura.position.z = 2.6;
  group.add(groundAura);

  const reticleGroup = new THREE.Group();
  reticleGroup.position.z = 3.0;
  const reticleRadius = collarR + (isSelected ? 22 : 14);
  reticleGroup.add(new THREE.Mesh(new THREE.RingGeometry(reticleRadius - 2.0, reticleRadius, 48), softGlowMat));
  const tickMat = new THREE.MeshBasicMaterial({
    color: primaryAccent,
    transparent: true,
    opacity: (isSelected ? 0.85 : 0.45) * opacityScale,
    side: THREE.DoubleSide,
  });
  for (let t = 0; t < 6; t++) {
    const ang = (t * Math.PI) / 3;
    const tick = new THREE.Mesh(new THREE.PlaneGeometry(2.6, isSelected ? 12 : 8), tickMat);
    tick.position.set(Math.cos(ang) * (reticleRadius + 5.5), Math.sin(ang) * (reticleRadius + 5.5), 0.4);
    tick.rotation.z = ang - Math.PI / 2;
    reticleGroup.add(tick);
  }
  group.add(reticleGroup);
  if (!dimmed) {
    anim.spinRings.push({ obj: reticleGroup, speed: isSelected ? 0.38 : 0.14 });
  }

  if (!dimmed) {
    const pulseMat = new THREE.MeshBasicMaterial({
      color: primaryAccent,
      transparent: true,
      opacity: 0.46,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const pulseMesh = new THREE.Mesh(new THREE.RingGeometry(0.92, 1.0, 48), pulseMat);
    pulseMesh.position.z = 2.8;
    const baseR = collarR + (isSelected ? 16 : 8);
    pulseMesh.scale.set(baseR, baseR, 1);
    group.add(pulseMesh);
    anim.pulseRings.push({
      mesh: pulseMesh,
      mat: pulseMat,
      phase: index * 1.7,
      baseRadius: baseR,
    });
  }

  // 2. MAIN STRUCTURAL TOWER BODY (3 Authentic Next-Gen Archetypes)
  const platformZ = mastH * 0.83;
  const crownTopZ = mastH * 0.95;
  const zStart = 6.2;
  const trunkSpan = platformZ - zStart;
  let headTrunkR = rTop;

  if (tower.structureType === 'monopole') {
    // TAPERED 16-SIDED GALVANIZED STEEL MONOPOLE with bolted slip-joint flange collars & ladder rail
    const monoBaseR = Math.max(8.5, rBase * 0.56);
    const monoTopR = Math.max(4.4, rTop * 0.82);
    headTrunkR = monoTopR;

    const segs = 4;
    const segH = (crownTopZ - zStart) / segs;
    for (let s = 0; s < segs; s++) {
      const f0 = s / segs;
      const f1 = (s + 1) / segs;
      const r0 = monoBaseR + (monoTopR - monoBaseR) * f0;
      const r1 = monoBaseR + (monoTopR - monoBaseR) * f1;
      const zMid = zStart + (s + 0.5) * segH;
      batch.addCylinderZ(0, 0, zMid, r1, r0, segH + 0.6, 16, galvanizedMat);

      // Bolted flange collar ring at each slip-joint
      if (s < segs - 1) {
        const zJoint = zStart + (s + 1) * segH;
        batch.addCylinderZ(0, 0, zJoint, r1 * 1.15, r1 * 1.15, 2.2, 16, slateSteelMat);
        if (s === 1 || s === 2) {
          batch.addTorusZ(zJoint, r1 * 1.18, 0.55, 6, 20, accentTrimMat);
        }
      }
    }

    // Recessed dark-steel base access door + exterior climbing safety rail
    batch.addBox(3.8, 2.0, 12.0, new THREE.Vector3(0, monoBaseR * 0.94, zStart + 8), slateSteelMat);
    batch.addStrut(
      new THREE.Vector3(-monoBaseR * 1.08, 0, zStart),
      new THREE.Vector3(-monoTopR * 1.12, 0, platformZ),
      0.55,
      0.45,
      slateSteelMat,
      5
    );
    // 4 sleek vertical telemetry ribs along the tapered shaft
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2 + Math.PI / 4;
      batch.addStrut(
        new THREE.Vector3(Math.cos(ang) * monoBaseR * 1.02, Math.sin(ang) * monoBaseR * 1.02, zStart + 8),
        new THREE.Vector3(Math.cos(ang) * monoTopR * 1.04, Math.sin(ang) * monoTopR * 1.04, platformZ - 6),
        0.55,
        0.4,
        accentTrimMat,
        4
      );
    }
  } else if (tower.structureType === 'guyed') {
    // SLENDER TRIANGULAR 8-BAY GALVANIZED LATTICE GUYED MAST + 3 CONCRETE ANCHOR PIERS + DUAL GUY CABLES
    const mastR = Math.max(5.8, rTop * 1.02);
    headTrunkR = mastR;
    const bays = 8;
    const bayH = (crownTopZ - zStart) / bays;

    // Central waveguide cable riser
    batch.addStrut(
      new THREE.Vector3(0, 0, zStart),
      new THREE.Vector3(0, 0, platformZ + 4),
      0.85,
      0.75,
      rruDarkMat,
      6
    );

    for (let b = 0; b < bays; b++) {
      const z0 = zStart + b * bayH;
      const z1 = z0 + bayH;
      const pts0: THREE.Vector3[] = [];
      const pts1: THREE.Vector3[] = [];
      for (let k = 0; k < 3; k++) {
        const ang = (k * Math.PI * 2) / 3;
        pts0.push(new THREE.Vector3(Math.cos(ang) * mastR, Math.sin(ang) * mastR, z0));
        pts1.push(new THREE.Vector3(Math.cos(ang) * mastR, Math.sin(ang) * mastR, z1));
      }
      for (let k = 0; k < 3; k++) {
        const next = (k + 1) % 3;
        batch.addStrut(pts0[k], pts1[k], 1.1, 1.05, galvanizedMat, 5);
        batch.addStrut(pts1[k], pts1[next], 0.62, 0.62, slateSteelMat, 4);
        batch.addStrut(pts0[k], pts1[next], 0.5, 0.5, slateSteelMat, 4);
        batch.addStrut(pts0[next], pts1[k], 0.5, 0.5, slateSteelMat, 4);
      }
    }

    // Torque-arm star collars + 3 concrete guy anchor piers + dual-tier tension cables
    const anchorDist = mastH * 0.42;
    const guyHeights = [zStart + trunkSpan * 0.45, zStart + trunkSpan * 0.82];
    for (const gz of guyHeights) {
      batch.addTorusZ(gz, mastR * 1.42, 0.72, 6, 18, slateSteelMat);
      batch.addTorusZ(gz + 0.9, mastR * 1.48, 0.42, 6, 18, accentTrimMat);
    }

    const stayMat = new THREE.LineBasicMaterial({
      color: isLight ? 0x334155 : 0xcbd5e1,
      transparent: true,
      opacity: 0.72 * opacityScale,
    });
    for (let k = 0; k < 3; k++) {
      const ang = (k * Math.PI * 2) / 3;
      const ax = Math.cos(ang) * anchorDist;
      const ay = Math.sin(ang) * anchorDist;
      // Deep concrete guy-anchor footing so slope anchors stay embedded in ridge terrain
      batch.addCylinderZ(ax, ay, -3.5, 3.2, 5.2, 25.0, 6, concreteMat);
      batch.addCylinderZ(ax, ay, 9.8, 1.5, 2.0, 2.4, 6, slateSteelMat);

      for (const gz of guyHeights) {
        const pts = [
          new THREE.Vector3(Math.cos(ang) * mastR * 1.4, Math.sin(ang) * mastR * 1.4, gz),
          new THREE.Vector3(ax, ay, 10.5),
        ];
        group.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), stayMat));
      }
    }
  } else {
    // HEAVY-DUTY 240 KPH GALVANIZED 4-LEG SELF-SUPPORTING MACRO LATTICE (default 'lattice')
    // 6 finely proportioned tapered bays (12 X-braced sub-bays) with internal ladder & accent collars
    const totalBays = 10;
    const baySpan = trunkSpan / totalBays;
    const radiusAt = (frac: number) => rBase + (rTop - rBase) * Math.pow(frac, 0.84);

    // 4 concrete leg anchor pedestals
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2 + Math.PI / 4;
      batch.addCylinderZ(Math.cos(ang) * rBase, Math.sin(ang) * rBase, 6.4, 2.4, 3.0, 5.2, 6, concreteMat);
    }

    // Internal climbing ladder + shielded coax waveguide spine + subtle glowing fiber conduit
    batch.addStrut(
      new THREE.Vector3(rTop * 0.32, -0.8, zStart),
      new THREE.Vector3(rTop * 0.32, -0.8, platformZ),
      0.38,
      0.38,
      galvanizedMat,
      4
    );
    batch.addStrut(
      new THREE.Vector3(rTop * 0.32, 0.8, zStart),
      new THREE.Vector3(rTop * 0.32, 0.8, platformZ),
      0.38,
      0.38,
      galvanizedMat,
      4
    );
    batch.addStrut(
      new THREE.Vector3(-rTop * 0.25, 0, zStart),
      new THREE.Vector3(-rTop * 0.25, 0, platformZ + 10),
      1.05,
      0.85,
      rruDarkMat,
      6
    );
    batch.addStrut(
      new THREE.Vector3(0, 0, zStart + 4),
      new THREE.Vector3(0, 0, platformZ),
      0.75,
      0.55,
      accentTrimMat,
      6
    );

    for (let bay = 0; bay < totalBays; bay++) {
      const f0 = bay / totalBays;
      const f1 = (bay + 1) / totalBays;
      const z0 = zStart + bay * baySpan;
      const z1 = zStart + (bay + 1) * baySpan;
      const r0 = radiusAt(f0);
      const r1 = radiusAt(f1);

      const legR0 = 1.65 - f0 * 0.65;
      const legR1 = 1.65 - f1 * 0.65;
      const braceR = Math.max(0.42, 0.78 - f0 * 0.28);

      const pts0: THREE.Vector3[] = [];
      const pts1: THREE.Vector3[] = [];
      for (let k = 0; k < 4; k++) {
        const ang = (k * Math.PI) / 2 + Math.PI / 4;
        pts0.push(new THREE.Vector3(Math.cos(ang) * r0, Math.sin(ang) * r0, z0));
        pts1.push(new THREE.Vector3(Math.cos(ang) * r1, Math.sin(ang) * r1, z1));
      }

      for (let k = 0; k < 4; k++) {
        const next = (k + 1) % 4;
        batch.addStrut(pts0[k], pts1[k], legR0, legR1, galvanizedMat, 6);
        batch.addStrut(pts1[k], pts1[next], braceR * 1.15, braceR * 1.15, slateSteelMat, 4);
        batch.addStrut(pts0[k], pts1[next], braceR, braceR, slateSteelMat, 4);
        batch.addStrut(pts0[next], pts1[k], braceR, braceR, slateSteelMat, 4);
      }

      // Precision architectural accent collar rings at 40% & 70% height
      if (bay === 3 || bay === 6) {
        batch.addTorusZ(z1, r1 * 1.07, 0.68, 6, 4, accentTrimMat, Math.PI / 4);
      }
    }

    // Upper straight lattice head trunk from platform to crown
    {
      const pts0: THREE.Vector3[] = [];
      const pts1: THREE.Vector3[] = [];
      for (let k = 0; k < 4; k++) {
        const ang = (k * Math.PI) / 2 + Math.PI / 4;
        pts0.push(new THREE.Vector3(Math.cos(ang) * rTop, Math.sin(ang) * rTop, platformZ));
        pts1.push(new THREE.Vector3(Math.cos(ang) * rTop, Math.sin(ang) * rTop, crownTopZ));
      }
      for (let k = 0; k < 4; k++) {
        const next = (k + 1) % 4;
        batch.addStrut(pts0[k], pts1[k], 1.0, 0.92, galvanizedMat, 5);
        batch.addStrut(pts1[k], pts1[next], 0.68, 0.68, slateSteelMat, 4);
        batch.addStrut(pts0[k], pts1[next], 0.52, 0.52, slateSteelMat, 4);
        batch.addStrut(pts0[next], pts1[k], 0.52, 0.52, slateSteelMat, 4);
      }
    }
  }

  // 3. CANTILEVERED SERVICE PLATFORM ("Crow's Nest") + SAFETY HANDRAIL + ACCENT RIM
  const platR = Math.max(13.5, headTrunkR * 2.25);
  const railH = Math.max(6.8, mastH * 0.032);
  addMaintenancePlatform(
    batch,
    platformZ,
    headTrunkR,
    platR,
    railH,
    8,
    slateSteelMat,
    galvanizedMat,
    slateSteelMat
  );
  batch.addTorusZ(platformZ + 0.9, platR * 1.02, 0.52, 6, 8, accentTrimMat, Math.PI / 8);

  // 4. REALISTIC PAIRED 4G/5G SECTOR RADOME PANELS + RRUs
  // If tower uses default all-round coverage (1 omni sector), draw a balanced 3-face x 2-panel
  // macro headframe (matching real Philippine 3-sector towers) + top omni whip.
  const enabledSectors: SectorAntenna[] = tower.sectors.filter((s) => s.enabled);
  const isOmniDefault =
    enabledSectors.length === 1 && enabledSectors[0].horizontalBeamwidthDeg >= 350;

  const panelH = Math.max(19.5, mastH * 0.088);
  const panelW = Math.max(3.6, panelH * 0.19);
  const panelD = Math.max(2.1, panelW * 0.58);
  const antennaZ = platformZ + railH + panelH * 0.34;
  const mountR = platR * 1.04;

  if (isOmniDefault) {
    const tilt = enabledSectors[0].mechanicalTiltDeg;
    for (const az of [0, 120, 240]) {
      addSectorPanelCluster(
        batch,
        az,
        tilt,
        antennaZ,
        mountR,
        panelH,
        panelW,
        panelD,
        true,
        radomeWhiteMat,
        slateSteelMat,
        galvanizedMat,
        rruDarkMat,
        accentTrimMat
      );
    }
  } else {
    for (const sec of enabledSectors) {
      addSectorPanelCluster(
        batch,
        sec.azimuthDeg,
        sec.mechanicalTiltDeg,
        antennaZ,
        mountR,
        panelH,
        panelW,
        panelD,
        true,
        radomeWhiteMat,
        slateSteelMat,
        galvanizedMat,
        rruDarkMat,
        accentTrimMat
      );
    }
  }

  // 5. UPPER SHROUDED MICROWAVE DRUM DISH (secondary intra-island / diversity backhaul hardware)
  const mwAz = (index * 115 + 35) * (Math.PI / 180);
  const mwZ = platformZ - Math.max(20, mastH * 0.11);
  addShroudedMicrowaveDrum(
    batch,
    new THREE.Vector3(Math.sin(mwAz) * headTrunkR * 1.05, Math.cos(mwAz) * headTrunkR * 1.05, mwZ),
    mwAz,
    Math.max(5.8, mastH * 0.028),
    Math.max(5.8, mastH * 0.026),
    radomeWhiteMat,
    galvanizedMat,
    rruDarkMat,
    slateSteelMat
  );

  // 6. LIGHTNING ARRESTOR FINIAL, GPS TIMING DOME & AVIATION OBSTRUCTION BEACON
  const finialTopZ = crownTopZ + Math.max(26, mastH * 0.11);
  batch.addStrut(
    new THREE.Vector3(0, 0, crownTopZ),
    new THREE.Vector3(0, 0, finialTopZ),
    0.85,
    0.22,
    galvanizedMat,
    8
  );
  // Subtle accent beacon collar ring at crown base
  batch.addTorusZ(crownTopZ + 4.5, headTrunkR * 1.12, 0.58, 6, 24, accentTrimMat);

  // GPS timing dome on small offset bracket
  batch.addStrut(
    new THREE.Vector3(0, 0, crownTopZ + 2),
    new THREE.Vector3(headTrunkR * 0.9, 0, crownTopZ + 5),
    0.35,
    0.35,
    galvanizedMat,
    4
  );
  batch.addCylinderZ(headTrunkR * 0.9, 0, crownTopZ + 6.4, 1.4, 1.7, 2.2, 10, radomeWhiteMat);

  batch.flushInto(group);

  // Pulsing crown aviation beacon (crisp architectural strobe orb + clean halo)
  const beaconZ = finialTopZ - 3.0;
  const beaconCore = new THREE.Mesh(
    new THREE.SphereGeometry(2.4, 12, 12),
    new THREE.MeshBasicMaterial({
      color: secondaryAccent,
      transparent: dimmed,
      opacity: opacityScale,
    })
  );
  beaconCore.position.z = beaconZ;
  group.add(beaconCore);

  const beaconAuraMat = new THREE.MeshBasicMaterial({
    color: primaryAccent,
    transparent: true,
    opacity: (isSelected ? 0.34 : 0.22) * opacityScale,
    depthWrite: false,
  });
  const beaconAura = new THREE.Mesh(new THREE.SphereGeometry(7.2, 16, 16), beaconAuraMat);
  beaconAura.position.z = beaconZ;
  group.add(beaconAura);

  if (!dimmed) {
    anim.beaconGlows.push({
      mat: beaconAuraMat,
      baseOpacity: isSelected ? 0.34 : 0.22,
      phase: index * 2.1,
    });
  }

  return group;
}
