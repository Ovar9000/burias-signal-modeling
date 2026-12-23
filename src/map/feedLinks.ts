import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Color,
  CylinderGeometry,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  LinearSRGBColorSpace,
  MathUtils,
  Mesh,
  MeshBasicMaterial,
  MeshPhongMaterial,
  ShaderMaterial,
  Vector2,
  Vector3,
} from 'three';
import { FEED_DISH } from '../data/presets';
import type { FeedHop, FeedNetwork, FeedNode } from '../types/rf';

type ToLocal = (lng: number, lat: number, altM: number) => Vector3;

export interface FeedLinkOptions {
  exaggeration: number;
  /** Beams to draw at full strength; null means all of them */
  focusHopIds: Set<string> | null;
  /** Beam whose clear-space tube is drawn */
  tubeHopId: string | null;
  /** Leave out beams to new towers (the "Today" view) */
  existingOnly: boolean;
}

/** Height of a new tower as drawn (much taller than life so it reads at island scale). */
export function drawnSpireHeightM(heightAglM: number, exaggeration: number): number {
  return Math.max(heightAglM * Math.max(exaggeration, 1) * 4.4, 170);
}

/** Height of a plain lattice mast as drawn: town towers, mainland sources and relays. */
export function drawnMastHeightM(heightAglM: number, exaggeration: number): number {
  return Math.max(heightAglM * Math.max(exaggeration, 1) * 3.1, 105);
}

/** Height above ground where a node's dish is drawn (just below the service platform). */
function drawnDishHeightM(node: FeedNode, exaggeration: number): number {
  return node.kind === 'tower'
    ? drawnSpireHeightM(node.dishHeightAglM + FEED_DISH.belowTopM, exaggeration) * 0.77
    : drawnMastHeightM(node.dishHeightAglM, exaggeration) * 0.76;
}

const BEAM_VERT = `
attribute vec3 aAlong;
attribute float aSide;
attribute float aDist;
uniform vec2 uResolution;
uniform float uWidthPx;
varying float vSide;
varying float vDist;
void main() {
  vec4 clip = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  vec4 ahead = projectionMatrix * modelViewMatrix * vec4(position + aAlong, 1.0);
  // Screen-space direction without dividing by w, so it stays stable near the camera plane
  vec2 dir = (ahead.xy * clip.w - clip.xy * ahead.w) * uResolution;
  dir = length(dir) > 0.0 ? normalize(dir) : vec2(1.0, 0.0);
  clip.xy += vec2(-dir.y, dir.x) * aSide * (uWidthPx / uResolution) * clip.w;
  vSide = aSide;
  vDist = aDist;
  gl_Position = clip;
}`;

const BEAM_FRAG = `
precision highp float;
uniform vec3 uColor;
uniform vec3 uHead;
uniform float uTime;
uniform float uOpacity;
uniform float uLength;
uniform float uSpacing;
uniform float uDotted;
uniform float uStopAt;
varying float vSide;
varying float vDist;
void main() {
  // Edge smoothing can sample just outside the ribbon, where 1.0 - x would go negative and pow() of a
  // negative number is not a number: some graphics chips draw that as black or flashing dots.
  float x = min(abs(vSide), 1.0);
  float core = 1.0 - smoothstep(0.10, 0.24, x);
  float halo = pow(1.0 - x, 2.6) * 0.34;

  float line = 0.62;
  if (uDotted > 0.5) {
    float d = fract(vDist / (uLength / 64.0));
    line = 0.62 * smoothstep(0.0, 0.12, d) * (1.0 - smoothstep(0.42, 0.54, d));
  }

  // Light travels from the source toward the tower: bright head, fading tail behind it
  float phase = fract(vDist / uSpacing - uTime);
  float tail = pow(phase, 9.0) * (1.0 - smoothstep(0.985, 1.0, phase));

  float reach = 1.0;
  if (uStopAt > 0.0) {
    reach = 1.0 - smoothstep(uStopAt - uLength * 0.02, uStopAt, vDist);
    line *= mix(0.28, 1.0, reach);
  }
  tail *= reach;

  float a = (core * line + halo * (0.45 + 0.55 * line) + tail * (core + halo * 2.4)) * uOpacity;
  gl_FragColor = vec4(mix(uColor, uHead, clamp(tail * core * 1.3, 0.0, 1.0)), clamp(a, 0.0, 1.0));
}`;

/** Same in both themes: the map under the beams is always dark or mid-toned. */
const COLORS = { clear: 0x58dcf2, marginal: 0xf0be56, blocked: 0xf2616b, head: 0xffffff };

/**
 * Draws the beams that bring the network to each tower: a glowing line between the dishes with
 * light running along it from the source outward. Dotted means "likely, not confirmed"; a beam
 * that stops short is blocked by the hill it stops at.
 */
export class FeedLinks {
  readonly group = new Group();
  private time = { value: 0 };
  private resolution = { value: new Vector2(1280, 800) };
  private toLocal: ToLocal;

  constructor(toLocal: ToLocal) {
    this.toLocal = toLocal;
  }

  get active(): boolean {
    return this.group.children.length > 0;
  }

  tick(seconds: number, widthPx: number, heightPx: number): void {
    this.time.value = (seconds * 0.42) % 1000;
    this.resolution.value.set(widthPx, heightPx);
  }

  sync(network: FeedNetwork, opts: FeedLinkOptions): void {
    for (const h of network.hops) {
      if (opts.existingOnly && !h.assumed) continue;
      const focused = !opts.focusHopIds || opts.focusHopIds.has(h.id);
      const points = this.beamPoints(h, opts.exaggeration);
      this.addBeam(h, points, focused);
      this.addDish(points[0], points[1]);
      this.addDish(points[points.length - 1], points[points.length - 2]);
      if (h.id === opts.tubeHopId) this.addClearSpaceTube(h, points, opts);
    }
  }

  /** Beam path in local metres: true clearance over the terrain, easing onto the drawn dishes. */
  private beamPoints(h: FeedHop, exag: number): Vector3[] {
    const s = h.analysis.samples;
    const n = Math.min(s.length, 97);
    const liftFrom = drawnDishHeightM(h.from, exag) - h.from.dishHeightAglM * exag;
    const liftTo = drawnDishHeightM(h.to, exag) - h.to.dishHeightAglM * exag;
    const out: Vector3[] = [];
    for (let i = 0; i < n; i++) {
      const f = i / (n - 1);
      const p = s[Math.round(f * (s.length - 1))];
      const lift =
        liftFrom * (1 - MathUtils.smoothstep(f, 0, 0.3)) + liftTo * MathUtils.smoothstep(f, 0.7, 1);
      out.push(this.toLocal(p.lng, p.lat, (p.losHeightM - p.earthBulgeM) * exag + lift));
    }
    return out;
  }

  private addBeam(h: FeedHop, pts: Vector3[], focused: boolean): void {
    const n = pts.length;
    const position = new Float32Array(n * 6);
    const along = new Float32Array(n * 6);
    const side = new Float32Array(n * 2);
    const dist = new Float32Array(n * 2);
    const index: number[] = [];
    let travelled = 0;
    const dir = new Vector3();
    for (let i = 0; i < n; i++) {
      if (i > 0) travelled += pts[i].distanceTo(pts[i - 1]);
      dir.subVectors(pts[Math.min(n - 1, i + 1)], pts[Math.max(0, i - 1)]).normalize();
      for (let k = 0; k < 2; k++) {
        const v = i * 2 + k;
        position.set([pts[i].x, pts[i].y, pts[i].z], v * 3);
        along.set([dir.x, dir.y, dir.z], v * 3);
        side[v] = k === 0 ? -1 : 1;
        dist[v] = travelled;
      }
      if (i < n - 1) index.push(i * 2, i * 2 + 1, i * 2 + 3, i * 2, i * 2 + 3, i * 2 + 2);
    }

    const geo = new BufferGeometry();
    geo.setAttribute('position', new BufferAttribute(position, 3));
    geo.setAttribute('aAlong', new BufferAttribute(along, 3));
    geo.setAttribute('aSide', new BufferAttribute(side, 1));
    geo.setAttribute('aDist', new BufferAttribute(dist, 1));
    geo.setIndex(index);

    const a = h.analysis;
    const strength = (h.assumed ? 0.62 : 1) * (focused ? 1 : 0.3);
    const makeMaterial = (opacity: number, depthTest: boolean) =>
      new ShaderMaterial({
        vertexShader: BEAM_VERT,
        fragmentShader: BEAM_FRAG,
        transparent: true,
        depthWrite: false,
        depthTest,
        side: DoubleSide,
        blending: AdditiveBlending,
        uniforms: {
          uTime: this.time,
          uResolution: this.resolution,
          uWidthPx: { value: h.assumed ? 11 : 15 },
          uColor: { value: new Color().setHex(COLORS[a.status], LinearSRGBColorSpace) },
          uHead: { value: new Color().setHex(COLORS.head, LinearSRGBColorSpace) },
          uOpacity: { value: opacity },
          uLength: { value: travelled },
          uSpacing: { value: MathUtils.clamp(travelled / 4, 900, 7000) },
          uDotted: { value: h.assumed ? 1 : 0 },
          uStopAt: {
            value: a.status === 'blocked' ? (a.worstObstructionKm / a.distanceKm) * travelled : 0,
          },
        },
      });

    // Full strength where in view, plus a faint trace where a hill is in front of it
    const visible = new Mesh(geo, makeMaterial(strength, true));
    const trace = new Mesh(geo, makeMaterial(strength * 0.2, false));
    for (const m of [trace, visible]) {
      m.frustumCulled = false;
      m.renderOrder = 10;
      this.group.add(m);
    }
  }

  /** High-performance shrouded white microwave drum dish aimed along the beam. */
  private addDish(at: Vector3, toward: Vector3): void {
    const aim = new Vector3().subVectors(toward, at).normalize();
    const dish = new Group();
    const r = 8.4;
    const depth = r * 0.72;

    const shroudMat = new MeshPhongMaterial({
      color: 0xeaf0f5,
      specular: 0x8294a6,
      shininess: 52,
    });
    const radomeMat = new MeshPhongMaterial({
      color: 0xf7f9fc,
      specular: 0x6c7a88,
      shininess: 48,
    });
    const gasketMat = new MeshPhongMaterial({
      color: 0x334155,
      specular: 0x5c6e80,
      shininess: 42,
    });

    // Cylindrical shroud drum
    const shroud = new Mesh(new CylinderGeometry(r, r * 0.98, depth, 20), shroudMat);
    // Tapered rear reflector cone
    const rear = new Mesh(
      new CylinderGeometry(r * 0.94, r * 0.38, depth * 0.52, 16),
      shroudMat
    );
    rear.position.y = -depth * 0.68;
    // Weatherproof dark rim collar
    const rim = new Mesh(new CylinderGeometry(r * 1.03, r * 1.03, depth * 0.09, 20), gasketMat);
    rim.position.y = depth * 0.49;
    // Convex matte radome cover
    const cover = new Mesh(new CylinderGeometry(r * 0.86, r * 0.98, depth * 0.15, 20), radomeMat);
    cover.position.y = depth * 0.55;
    // Rear steel standoff arm connecting back into the mast
    const mountArm = new Mesh(new CylinderGeometry(1.0, 1.0, 10, 6), gasketMat);
    mountArm.position.y = -depth * 1.05;

    dish.add(shroud, rear, rim, cover, mountArm);
    dish.position.copy(at).addScaledVector(aim, 10.5);
    dish.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), aim);
    this.group.add(dish);
  }

  /** The space around the beam that has to stay open, colored by how much of it is. */
  private addClearSpaceTube(h: FeedHop, pts: Vector3[], opts: FeedLinkOptions): void {
    const samples = h.analysis.samples;
    const sides = 18;
    const position: number[] = [];
    const color: number[] = [];
    const index: number[] = [];
    const tint = {
      clear: new Color(COLORS.clear),
      marginal: new Color(COLORS.marginal),
      blocked: new Color(COLORS.blocked),
    };
    const up = new Vector3(0, 0, 1);
    for (let i = 0; i < pts.length; i++) {
      const s = samples[Math.round((i / (pts.length - 1)) * (samples.length - 1))];
      const dir = new Vector3()
        .subVectors(pts[Math.min(pts.length - 1, i + 1)], pts[Math.max(0, i - 1)])
        .normalize();
      const right = new Vector3().crossVectors(dir, up).normalize();
      const over = new Vector3().crossVectors(right, dir);
      const radius = s.fresnelRadiusM * opts.exaggeration * 2.4;
      const c = s.clearanceRatio >= 0.6 ? tint.clear : s.clearanceRatio >= 0 ? tint.marginal : tint.blocked;
      for (let j = 0; j < sides; j++) {
        const ang = (j / sides) * Math.PI * 2;
        const p = pts[i].clone().addScaledVector(right, Math.cos(ang) * radius).addScaledVector(over, Math.sin(ang) * radius);
        position.push(p.x, p.y, p.z);
        color.push(c.r, c.g, c.b);
      }
      if (i === pts.length - 1) continue;
      for (let j = 0; j < sides; j++) {
        const a = i * sides + j;
        const b = i * sides + ((j + 1) % sides);
        index.push(a, b, b + sides, a, b + sides, a + sides);
      }
    }
    const geo = new BufferGeometry();
    geo.setAttribute('position', new Float32BufferAttribute(position, 3));
    geo.setAttribute('color', new Float32BufferAttribute(color, 3));
    geo.setIndex(index);
    const tube = new Mesh(
      geo,
      new MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.13,
        side: DoubleSide,
        depthWrite: false,
      })
    );
    tube.frustumCulled = false;
    this.group.add(tube);
  }
}
