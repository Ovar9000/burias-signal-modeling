import { DoubleSide, Mesh, PlaneGeometry, ShaderMaterial, Vector2, Vector3, Vector4, type DataTexture } from 'three';
import type { OceanMode } from '../oceanWater';
import { lightningAt, STORM_CENTER, type WeatherLook } from './weatherLook';

/** Height of the clouds and side of the sheet they are painted on, in metres. */
const DECK_M = 3_400;
const SHEET_M = 900_000;
const SHEET_SEGMENTS = 48;
/** The island's long axis: clouds thin out along it, so they never hide the signal colours. */
const ISLAND_AXIS = [
  [122.9, 13.16],
  [123.31, 12.84],
] as const;
/** Seconds for the typhoon to turn once. A real one takes most of a day. */
const TURN_S = 150;

const VERT = `
varying vec2 vPos;
void main() {
  vPos = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  // At eye level the map only draws a few kilometres deep. Keep the clouds beyond that, behind everything.
  gl_Position.z = min(gl_Position.z, gl_Position.w - 1e-4 * abs(gl_Position.w));
}
`;

const FRAG = `
precision highp float;
precision highp int;
precision highp sampler2D;

uniform sampler2D uNoiseTex;   // The repeating wave field the sea uses: value, slope x, slope y
uniform vec3 uCam;             // Camera in local metres
uniform vec4 uIsland;          // Two ends of the island's long axis
uniform vec2 uEye;             // Centre of the typhoon
uniform vec2 uDrift;           // How far the wind has carried the clouds
uniform vec2 uAlong;           // Direction cloud bands run in
uniform float uTurn;           // Angle the typhoon has turned
uniform float uCover;          // 0 = clear sky, 1 = overcast
uniform float uShow;           // Fades the whole sheet in and out
uniform int uPattern;          // 0 = scattered, 1 = bands, 2 = spiral
uniform vec3 uLit;
uniform vec3 uShade;
uniform vec3 uFlash;           // Lightning: position x, y and strength

varying vec2 vPos;

vec3 field(vec2 cells, float cellsPerPx) {
  float lod = log2(max(cellsPerPx * NOISE_TEXELS_PER_CELL, 1.0));
  return (textureLod(uNoiseTex, cells * NOISE_TILE_INV, lod).rgb * 2.0 - 1.0) * NOISE_RANGE;
}

void main() {
  vec3 toCam = uCam - vec3(vPos, DECK);
  float camDist = length(toCam);
  float above = step(0.0, toCam.z);

  // Melt into the haze at the horizon, at the edge of the sheet, and while the camera passes through
  float show = uShow
    * smoothstep(0.012, 0.06, abs(toCam.z) / camDist)
    * (1.0 - smoothstep(0.62, 0.98, length(vPos) / (0.5 * SHEET)))
    * smoothstep(0.12, 0.55, abs(toCam.z) / DECK);

  // From above, keep the view of the island open
  vec2 axis = uIsland.zw - uIsland.xy;
  vec2 rel = vPos - uIsland.xy;
  float away = length(rel - axis * clamp(dot(rel, axis) / dot(axis, axis), 0.0, 1.0));
  show *= mix(1.0, mix(0.1, 1.0, smoothstep(16000.0, 85000.0, away)), above);
  if (show < 0.004) discard;

  float mPerPx = max(length(fwidth(vPos)), 1.0);
  float bias = mix(-0.62, 0.5, uCover);
  vec2 q = vPos - uDrift;
  float stretch = 1.0;

  if (uPattern == 1) {
    q = vec2(dot(q, uAlong) * 0.34, dot(q, vec2(-uAlong.y, uAlong.x)));
  } else if (uPattern == 2) {
    vec2 c = vPos - uEye;
    float r = length(c);
    // Turning each ring a little further than the one inside it winds the clouds into trailing arms
    float a = 1.55 * log(max(r, 9000.0) / 60000.0) - uTurn;
    q = mat2(cos(a), sin(a), -sin(a), cos(a)) * c;
    stretch = 1.25;
    float wall = exp(-pow((r - 34000.0) / 30000.0, 2.0));
    bias += 0.75 * wall - 0.62 * smoothstep(120000.0, 330000.0, r) + 0.12;
    bias = mix(-1.4, bias, smoothstep(8000.0, 19000.0, r));   // the eye itself is clear
  }

  float px = mPerPx * stretch;
  vec3 big = field(q / 52000.0, px / 52000.0);
  vec3 mid = field(q / 17000.0 + 7.3, px / 17000.0);
  float d = big.x * 1.05 + mid.x * 0.5;
  vec2 slope = big.yz * 1.05 + mid.yz * 0.5;
#ifdef FINE
  vec3 small = field(q / 5600.0 + 3.1, px / 5600.0);
  d += small.x * 0.26;
  slope += small.yz * 0.26;
#endif

  float cloud = smoothstep(-0.02, 0.5, d + bias);
  if (cloud < 0.01) discard;

  // Tops facing the north-west sun are bright; from below everything is a grey ceiling
  float light = above > 0.5
    ? clamp(0.56 + dot(slope, vec2(0.16, -0.16)) + 0.2 * cloud, 0.0, 1.0)
    : clamp(0.34 - 0.26 * cloud + 0.1 * slope.x, 0.0, 1.0);
  vec3 col = mix(uShade, uLit, light);
  float near = 1.0 - smoothstep(0.0, 70000.0, length(vPos - uFlash.xy));
  col += vec3(0.62, 0.68, 0.85) * uFlash.z * near * near;

  gl_FragColor = vec4(col, cloud * show * mix(0.9, 0.62, above));
}
`;

const COLORS: Record<OceanMode, { lit: [number, number, number]; shade: [number, number, number] }> = {
  dark: { lit: [0.66, 0.74, 0.81], shade: [0.17, 0.23, 0.3] },
  light: { lit: [0.98, 0.99, 1], shade: [0.55, 0.62, 0.69] },
  night: { lit: [0.44, 0.55, 0.64], shade: [0.1, 0.15, 0.21] },
};

export interface SharedNoise {
  texture: DataTexture;
  defines: Record<string, string>;
}

/** Moving clouds in the 3D scene: drifting showers, long monsoon bands, or a turning typhoon. */
export class CloudDeck {
  readonly mesh: Mesh;
  private readonly mat: ShaderMaterial;
  private look: WeatherLook | null = null;
  private pattern: WeatherLook['cloudPattern'] = 'scattered';
  private show = 0;
  private cover = 0;

  constructor(toLocal: (lng: number, lat: number, altM: number) => Vector3, noise: SharedNoise, fine: boolean) {
    const eye = toLocal(STORM_CENTER.lng, STORM_CENTER.lat, 0);
    const [a, b] = ISLAND_AXIS.map(([lng, lat]) => toLocal(lng, lat, 0));
    this.mat = new ShaderMaterial({
      defines: {
        ...noise.defines,
        DECK: DECK_M.toFixed(1),
        SHEET: SHEET_M.toFixed(1),
        ...(fine ? { FINE: '' } : {}),
      },
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: DoubleSide,
      uniforms: {
        uNoiseTex: { value: noise.texture },
        uCam: { value: new Vector3(0, 0, 20_000) },
        uIsland: { value: new Vector4(a.x, a.y, b.x, b.y) },
        uEye: { value: new Vector2(eye.x, eye.y) },
        uDrift: { value: new Vector2() },
        uAlong: { value: new Vector2(0.77, 0.64) },
        uTurn: { value: 0 },
        uCover: { value: 0 },
        uShow: { value: 0 },
        uPattern: { value: 0 },
        uLit: { value: new Vector3(...COLORS.dark.lit) },
        uShade: { value: new Vector3(...COLORS.dark.shade) },
        uFlash: { value: new Vector3() },
      },
    });
    this.mesh = new Mesh(new PlaneGeometry(SHEET_M, SHEET_M, SHEET_SEGMENTS, SHEET_SEGMENTS), this.mat);
    this.mesh.position.z = DECK_M;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20; // over towers and beams
    this.mesh.visible = false;
  }

  set(look: WeatherLook, mode: OceanMode): void {
    this.look = look;
    (this.mat.uniforms.uLit.value as Vector3).set(...COLORS[mode].lit);
    (this.mat.uniforms.uShade.value as Vector3).set(...COLORS[mode].shade);
  }

  /** @param step share of the way to the wanted look to cover in this frame; 1 = jump there */
  tick(seconds: number, dt: number, step: number, cam: Vector3): void {
    const { look, mat } = this;
    if (!look) return;
    const u = mat.uniforms;
    // Another pattern cannot melt into this one: let the old clouds go first
    const changing = look.clouds > 0 && look.cloudPattern !== this.pattern;
    if (changing && (this.show < 0.05 || step >= 1)) {
      this.pattern = look.cloudPattern;
      this.cover = look.clouds;
      this.show = 0;
    }
    const wanted = look.clouds > 0 && look.cloudPattern === this.pattern ? 1 : 0;
    this.show += (wanted - this.show) * step;
    if (wanted) this.cover += (look.clouds - this.cover) * step;
    this.mesh.visible = this.show > 0.01;
    if (!this.mesh.visible) return;

    // Clouds cross the view in minutes, not hours
    const drift = u.uDrift.value as Vector2;
    drift.x = (drift.x + look.wind[0] * 55 * dt) % (52_000 * 64);
    drift.y = (drift.y + look.wind[1] * 55 * dt) % (52_000 * 64);
    u.uTurn.value = ((u.uTurn.value as number) + (dt * Math.PI * 2) / TURN_S) % (Math.PI * 2);
    u.uPattern.value = this.pattern === 'spiral' ? 2 : this.pattern === 'bands' ? 1 : 0;
    u.uCover.value = this.cover;
    u.uShow.value = this.show;
    (u.uCam.value as Vector3).copy(cam);
    const { glow, place } = lightningAt(seconds, look.lightningEvery);
    const eye = u.uEye.value as Vector2;
    const turn = place * Math.PI * 2;
    const from = this.pattern === 'spiral' ? eye : { x: 0, y: 0 };
    (u.uFlash.value as Vector3).set(from.x + Math.cos(turn) * 90_000, from.y + Math.sin(turn) * 90_000, glow);
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
