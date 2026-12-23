import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  PlaneGeometry,
  RepeatWrapping,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
  Vector2,
  Vector3,
  Vector4,
} from 'three';
import type { DemGrid } from '../rf/demLoader';

const OCEAN_VERT = `
varying vec2 vLocalXY;
void main() {
  vLocalXY = position.xy;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

const OCEAN_FRAG = `
precision highp float;
precision highp int;
precision highp sampler2D;

uniform float uTime;
uniform vec2 uSwashPhase;     // Time angles of the two shoreline waves, kept within one turn
uniform int uMode;            // 0 = dark maritime, 1 = light daylight, 2 = night chart
uniform vec3 uCamLocal;       // Real 3D camera position in local meters (East=+X, North=+Y, Up=+Z)
uniform sampler2D uCoastTex;  // R = smoothed land mask [0..1], G = tight shore proximity [0..1] (~420 m)
uniform vec4 uCoastRect;      // (minX, maxX, minY, maxY) in local meters
uniform float uHasCoast;      // 1.0 once DEM mask is uploaded
uniform sampler2D uNoiseTex;  // Repeating wave field, see buildNoiseTile
uniform float uRough;         // 0 = calm sea, 1 = storm waves

varying vec2 vLocalXY;

// Smooth random wave field (value, slope x, slope y), read from a ready-made tile. Working it out here
// with the usual fract(sin(x) * 43758.5) trick breaks into blocks and streaks on older graphics chips,
// whose sin() is only accurate close to zero.
// The blur level is given outright because these reads sit inside if-blocks, where the graphics chip is
// free to guess it wrong.
vec3 gradNoised(vec2 p, float cellsPerPx) {
  float lod = log2(max(cellsPerPx * NOISE_TEXELS_PER_CELL, 1.0));
  return (textureLod(uNoiseTex, p * NOISE_TILE_INV, lod).rgb * 2.0 - 1.0) * NOISE_RANGE;
}

// Two narrowly crossed Amihan trade-wind wave trains (22 deg apart -> natural elongated diamond wavelets)
const vec2 DIR_A = vec2(-0.743, -0.669);
const vec2 PERP_A = vec2(0.669, -0.743);
const vec2 DIR_B = vec2(-0.423, -0.906);
const vec2 PERP_B = vec2(0.906, -0.423);

void main() {
  // Real 3D camera view direction (East=+X, North=+Y, Up=+Z)
  vec3 toCam = uCamLocal - vec3(vLocalXY, 0.0);
  float camDist = length(toCam);
  vec3 V = toCam / max(camDist, 1.0);

  // Seamless atmospheric horizon & distance fade: melts completely into MapLibre's sky haze at grazing pitch
  float mPerPx = max(length(fwidth(vLocalXY)), 1.0);
  float horizonGrazing = smoothstep(0.035, 0.14, V.z);
  float lodFade = 1.0 - smoothstep(130.0, 340.0, mPerPx);
  float edgeFade = 1.0 - smoothstep(0.55, 0.98, length(vLocalXY) / 76000.0);
  float sheetFade = horizonGrazing * lodFade * edgeFade;
  if (sheetFade <= 0.002) discard;

  // Sample exact DEM coastline & tight shore-proximity mask (~420 m offshore)
  float landMask = 0.0;
  float shoreProx = 0.0;
  if (uHasCoast > 0.5) {
    vec2 uv = vec2(
      (vLocalXY.x - uCoastRect.x) / (uCoastRect.y - uCoastRect.x),
      (uCoastRect.w - vLocalXY.y) / (uCoastRect.w - uCoastRect.z)
    );
    if (uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0) {
      vec4 cm = texture2D(uCoastTex, uv);
      landMask = cm.r;
      float rectFeather =
        smoothstep(0.0, 0.03, uv.x) * smoothstep(0.0, 0.03, 1.0 - uv.x) *
        smoothstep(0.0, 0.03, uv.y) * smoothstep(0.0, 0.03, 1.0 - uv.y);
      shoreProx = cm.g * rectFeather;
    }
  }

  // Exact shoreline clip: keep beaches and low coastal flats completely dry
  float waterMask = 1.0 - smoothstep(0.22, 0.54, landMask);
  if (waterMask <= 0.004) discard;

  // Project local position onto the two narrowly-crossed anisotropic wind frames (4.0:1 fine elongated ripples)
  vec2 baseA = vec2(dot(vLocalXY, DIR_A), dot(vLocalXY, PERP_A) * 0.25);
  vec2 baseB = vec2(dot(vLocalXY, DIR_B), dot(vLocalXY, PERP_B) * 0.27);

  // Fine, velvety Nyquist-bandlimited ocean ripples (145 m -> 44 m -> 13 m)
  vec2 grad = vec2(0.0);
  float crest = 0.0;
  float waveLen = 145.0;
  float amp = 0.14 * (1.0 + 1.2 * uRough);
  float speed = 0.26;

  for (int i = 0; i < OCTAVES; i++) {
    float nyq = 1.0 - smoothstep(waveLen * 0.15, waveLen * 0.44, mPerPx);
    if (nyq > 0.005) {
      float invL = 1.0 / waveLen;
      float tShift = uTime * speed;
      vec3 na = gradNoised(baseA * invL + vec2(tShift, -tShift * 0.12), mPerPx * invL);
      vec3 nb = gradNoised(baseB * (invL * 1.23) + vec2(tShift * 0.85, tShift * 0.15), mPerPx * invL * 1.23);

      float w = amp * nyq;
      crest += (na.x * 0.56 + nb.x * 0.44) * w;

      vec2 gaW = DIR_A * na.y + PERP_A * (na.z * 0.25);
      vec2 gbW = DIR_B * nb.y + PERP_B * (nb.z * 0.27);
      grad += (gaW * 0.56 + gbW * 0.44) * w * 1.9;
    }
    waveLen *= 0.30;
    amp *= 0.88;
    speed *= 1.45;
  }

  // Gentle, silky ocean normal (avoids harsh zebra contrast while keeping unmistakable flowing ripples)
  vec3 N = normalize(vec3(-grad.x * 0.38, -grad.y * 0.38, 1.0));

  float NdotV = clamp(dot(N, V), 0.001, 1.0);
  float fresnel = 0.03 + 0.97 * pow(1.0 - NdotV, 4.2);

  // Primary NW directional sun/moon light (azimuth 315 deg) + soft counter-sky bounce
  vec3 L = normalize(uMode == 1 ? vec3(-0.56, 0.56, 0.61) : vec3(-0.62, 0.62, 0.48));
  vec3 Lsky = normalize(vec3(0.45, -0.45, 0.77));
  vec3 H = normalize(L + V);
  vec3 Hsky = normalize(Lsky + V);

  float NdotH = max(dot(N, H), 0.0);
  float NdotHsky = max(dot(N, Hsky), 0.0);

  // Tasteful, editorial water sheen: delicate satin glints (never clipped solid-white streaks)
  float detailSparkle = 1.0 - smoothstep(10.0, 85.0, mPerPx);
  float specSatin = pow(NdotH, 30.0) * 0.14 + pow(NdotHsky, 22.0) * 0.07;
  float specGlint = pow(NdotH, 160.0) * (0.14 + 0.34 * detailSparkle);
  float slopeLight = clamp(dot(N.xy, L.xy) * 2.6, -0.45, 0.75);
  float waveFacet = smoothstep(-0.07, 0.14, crest + slopeLight * 0.14);

  // Whisper-thin, calm shoreline swash strictly within ~380 m of the coast
  float swashLod = 1.0 - smoothstep(26.0, 88.0, mPerPx);
  float swash = 0.0;
  if (shoreProx > 0.22 && swashLod > 0.01) {
    float zone = smoothstep(0.28, 0.94, shoreProx);
    vec3 coastVar = gradNoised(vLocalXY * 0.0026 + vec2(uTime * 0.025, -uTime * 0.02), mPerPx * 0.0026);
    float train = sin(shoreProx * 14.0 + uSwashPhase.x + coastVar.x * 2.0);
    float breakup = smoothstep(-0.30, 0.45, coastVar.x + crest * 1.4);
    float ribbon = smoothstep(0.68, 0.97, train) * zone * (0.35 + 0.65 * breakup);
    float lap = smoothstep(0.86, 0.985, shoreProx) * (0.50 + 0.50 * sin(uSwashPhase.y + coastVar.x * 3.0));
    swash = clamp(ribbon * 0.48 + lap * 0.52, 0.0, 1.0) * swashLod;
  }

  vec3 deepCol;
  vec3 skyReflCol;
  vec3 glintCol;
  vec3 swashCol;
  float baseAlpha;

  if (uMode == 1) {
    // Daylight tropical sea: serene sapphire-teal sheen + subtle champagne sunlight glints
    deepCol = vec3(0.09, 0.33, 0.49);
    skyReflCol = vec3(0.54, 0.76, 0.88);
    glintCol = vec3(0.98, 0.96, 0.89);
    swashCol = vec3(0.95, 0.98, 1.0);
    baseAlpha = 0.07 + fresnel * 0.22 + waveFacet * 0.09;
  } else if (uMode == 2) {
    // Night chart: subtle architectural midnight-cyan ripple sheen
    deepCol = vec3(0.03, 0.11, 0.18);
    skyReflCol = vec3(0.16, 0.36, 0.48);
    glintCol = vec3(0.56, 0.84, 0.94);
    swashCol = vec3(0.52, 0.82, 0.92);
    baseAlpha = 0.06 + fresnel * 0.20 + waveFacet * 0.08;
  } else {
    // Maritime twilight: calm deep slate-teal reflection + subtle cool silver-moonlight ripples
    deepCol = vec3(0.04, 0.14, 0.23);
    skyReflCol = vec3(0.24, 0.46, 0.59);
    glintCol = vec3(0.76, 0.90, 0.98);
    swashCol = vec3(0.78, 0.92, 0.97);
    baseAlpha = 0.07 + fresnel * 0.22 + waveFacet * 0.09;
  }

  // Storm: the sea turns grey-green and the wave tops break into foam
  deepCol = mix(deepCol, uMode == 1 ? vec3(0.23, 0.35, 0.40) : vec3(0.08, 0.14, 0.17), 0.7 * uRough);
  skyReflCol = mix(skyReflCol, uMode == 1 ? vec3(0.62, 0.70, 0.74) : vec3(0.27, 0.36, 0.41), 0.7 * uRough);
  baseAlpha += 0.1 * uRough;
  float foam = uRough * smoothstep(0.1, 0.24, crest) * (1.0 - smoothstep(16.0, 70.0, mPerPx));

  vec3 col = mix(deepCol, skyReflCol, clamp(fresnel * 0.78 + waveFacet * 0.38, 0.0, 1.0));
  col += glintCol * (specSatin + specGlint);
  col = mix(col, swashCol, max(swash * 0.62, foam * 0.75));

  float alpha = clamp(
    (baseAlpha + specSatin * 0.24 + specGlint * 0.34 + swash * 0.32 + foam * 0.3) * waterMask * sheetFade,
    0.0,
    0.48
  );
  gl_FragColor = vec4(col, alpha);
}
`;

export type OceanMode = 'dark' | 'light' | 'night';

/** Wave cells per side before the tile repeats, and texels per cell. */
const NOISE_CELLS = 64;
const NOISE_TEXELS_PER_CELL = 8;
/** Largest value or slope the field can reach: maps [-range, range] onto a colour byte. */
const NOISE_RANGE = [0.75, 2.4, 2.4] as const;

/**
 * Repeating 2D gradient noise with its own slopes: R = height, G and B = slope along x and y.
 * Built once on the CPU (~5 ms), where the maths is the same on every device.
 */
export function buildNoiseTile(cells = NOISE_CELLS, perCell = NOISE_TEXELS_PER_CELL): Uint8Array {
  // Small fixed-seed generator, so the sea looks the same on every visit
  let seed = 0x2f6e2b1;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const gx = new Float32Array(cells * cells);
  const gy = new Float32Array(cells * cells);
  for (let i = 0; i < gx.length; i++) {
    const a = random() * Math.PI * 2;
    gx[i] = Math.cos(a);
    gy[i] = Math.sin(a);
  }
  const size = cells * perCell;
  const out = new Uint8Array(size * size * 4);
  const byte = (v: number, range: number) =>
    Math.max(0, Math.min(255, Math.round((v / range) * 127.5 + 127.5)));

  for (let row = 0; row < size; row++) {
    const cy = Math.floor(row / perCell);
    const fy = (row % perCell) / perCell;
    const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const duy = 30 * fy * fy * (fy * (fy - 2) + 1);
    const r0 = cy * cells;
    const r1 = ((cy + 1) % cells) * cells;
    for (let col = 0; col < size; col++) {
      const cx = Math.floor(col / perCell);
      const fx = (col % perCell) / perCell;
      const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
      const dux = 30 * fx * fx * (fx * (fx - 2) + 1);
      const c1 = (cx + 1) % cells;
      const a = r0 + cx;
      const b = r0 + c1;
      const c = r1 + cx;
      const d = r1 + c1;
      const va = gx[a] * fx + gy[a] * fy;
      const vb = gx[b] * (fx - 1) + gy[b] * fy;
      const vc = gx[c] * fx + gy[c] * (fy - 1);
      const vd = gx[d] * (fx - 1) + gy[d] * (fy - 1);
      const k1 = vb - va;
      const k2 = vc - va;
      const k3 = va - vb - vc + vd;
      const uxy = ux * uy;
      const value = va + k1 * ux + k2 * uy + k3 * uxy;
      const slopeX =
        gx[a] + (gx[b] - gx[a]) * ux + (gx[c] - gx[a]) * uy + (gx[a] - gx[b] - gx[c] + gx[d]) * uxy + dux * (k1 + k3 * uy);
      const slopeY =
        gy[a] + (gy[b] - gy[a]) * ux + (gy[c] - gy[a]) * uy + (gy[a] - gy[b] - gy[c] + gy[d]) * uxy + duy * (k2 + k3 * ux);
      const p = (row * size + col) * 4;
      out[p] = byte(value, NOISE_RANGE[0]);
      out[p + 1] = byte(slopeX, NOISE_RANGE[1]);
      out[p + 2] = byte(slopeY, NOISE_RANGE[2]);
      out[p + 3] = 255;
    }
  }
  return out;
}

/** Side of the sea sheet, in metres. The shader fades it out well before this. */
const SHEET_M = 160_000;
/** Squares per side of the sheet: see the constructor. */
const SHEET_SEGMENTS = 48;

/**
 * Single-draw-call editorial animated 3D ocean surface:
 *  - Anisotropic gradient-noise wind swells from a ready-made tile (narrow 22° cross-spread, zero grid/blobs)
 *  - Real 3D camera-driven Schlick Fresnel sky reflections, horizon fog melt, and sunlit glints
 *  - Tight (~420 m) whisper-thin coastal swash masked cleanly to the Burias Island DEM coastline
 */
export class OceanWaterSurface {
  readonly mesh: Mesh;
  private mat: ShaderMaterial;
  private coastTex: DataTexture | null = null;
  private noiseTex: DataTexture;
  private toLocal: (lng: number, lat: number, altM: number) => Vector3;

  constructor(toLocal: (lng: number, lat: number, altM: number) => Vector3, octaves = 3) {
    this.toLocal = toLocal;
    const dummy = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat, UnsignedByteType);
    dummy.needsUpdate = true;
    this.coastTex = dummy;

    const noiseSize = NOISE_CELLS * NOISE_TEXELS_PER_CELL;
    const noise = new DataTexture(buildNoiseTile(), noiseSize, noiseSize, RGBAFormat, UnsignedByteType);
    noise.wrapS = RepeatWrapping;
    noise.wrapT = RepeatWrapping;
    noise.magFilter = LinearFilter;
    noise.minFilter = LinearMipmapLinearFilter;
    noise.generateMipmaps = true;
    noise.needsUpdate = true;
    this.noiseTex = noise;

    this.mat = new ShaderMaterial({
      defines: {
        OCTAVES: octaves,
        NOISE_TILE_INV: (1 / NOISE_CELLS).toFixed(8),
        NOISE_TEXELS_PER_CELL: NOISE_TEXELS_PER_CELL.toFixed(1),
        NOISE_RANGE: `vec3(${NOISE_RANGE.map((v) => v.toFixed(4)).join(', ')})`,
      },
      vertexShader: OCEAN_VERT,
      fragmentShader: OCEAN_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      // The sheet lies less than a metre above the seabed of the map. Seen from kilometres away that is
      // less than one depth step on many graphics chips, and the two then flicker through each other in
      // stripes and wedges. Leaning it slightly towards the camera settles which one is in front.
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -4,
      uniforms: {
        uTime: { value: 0 },
        uSwashPhase: { value: new Vector2(0, 0) },
        uMode: { value: 0 },
        uCamLocal: { value: new Vector3(0, -14000, 9000) },
        uCoastTex: { value: dummy },
        uCoastRect: { value: new Vector4(-40000, 40000, -40000, 40000) },
        uHasCoast: { value: 0 },
        uNoiseTex: { value: noise },
        uRough: { value: 0 },
      },
    });

    // Many small squares rather than two giant triangles: clipping a 160 km triangle that passes under
    // the camera leaves older drivers with too few digits, and the sea then shows up as a torn wedge.
    const geo = new PlaneGeometry(SHEET_M, SHEET_M, SHEET_SEGMENTS, SHEET_SEGMENTS);
    this.mesh = new Mesh(geo, this.mat);
    this.mesh.position.set(0, 0, 0.7);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -5;
  }

  /**
   * Build a crisp 512x424 coastline & tight (~420 m) shore-proximity mask from `visualDem` (~4 ms).
   * R = smoothed land mask, G = normalized coastal swash proximity [0..1] over ~420 m offshore.
   */
  setCoastlineDem(dem: DemGrid): void {
    const tw = 512;
    const th = 424;
    const total = tw * th;
    const land = new Uint8Array(total);
    const { width: dw, height: dh, elevations, bounds } = dem;

    const dcMap = new Int32Array(tw);
    const colScale = (dw - 1) / (tw - 1);
    for (let c = 0; c < tw; c++) dcMap[c] = (c * colScale + 0.5) | 0;
    const rowScale = (dh - 1) / (th - 1);

    for (let r = 0; r < th; r++) {
      const dr = (r * rowScale + 0.5) | 0;
      const dOff = dr * dw;
      const tOff = r * tw;
      for (let c = 0; c < tw; c++) {
        land[tOff + c] = elevations[dOff + dcMap[c]] > 0.75 ? 1 : 0;
      }
    }

    // Tight 2-pass Chamfer distance transform: ~4.2 texels ≈ 420 m coastal swash band (zero neon halo!)
    const maxDist = 46;
    const dist = new Uint16Array(total);
    for (let i = 0; i < total; i++) dist[i] = land[i] ? 0 : maxDist;

    for (let r = 1; r < th - 1; r++) {
      const ro = r * tw;
      for (let c = 1; c < tw - 1; c++) {
        const i = ro + c;
        let d = dist[i];
        if (d === 0) continue;
        const a = dist[i - 1] + 10;
        const b = dist[i - tw] + 10;
        const e = dist[i - tw - 1] + 14;
        const f = dist[i - tw + 1] + 14;
        if (a < d) d = a;
        if (b < d) d = b;
        if (e < d) d = e;
        if (f < d) d = f;
        dist[i] = d;
      }
    }
    for (let r = th - 2; r >= 1; r--) {
      const ro = r * tw;
      for (let c = tw - 2; c >= 1; c--) {
        const i = ro + c;
        let d = dist[i];
        if (d === 0) continue;
        const a = dist[i + 1] + 10;
        const b = dist[i + tw] + 10;
        const e = dist[i + tw - 1] + 14;
        const f = dist[i + tw + 1] + 14;
        if (a < d) d = a;
        if (b < d) d = b;
        if (e < d) d = e;
        if (f < d) d = f;
        dist[i] = d;
      }
    }

    const rgba = new Uint8Array(total * 4);
    const invMax = 255 / maxDist;
    for (let r = 0; r < th; r++) {
      const ro = r * tw;
      for (let c = 0; c < tw; c++) {
        const i = ro + c;
        let lSum = land[i] * 4;
        if (c > 0) lSum += land[i - 1];
        if (c < tw - 1) lSum += land[i + 1];
        if (r > 0) lSum += land[i - tw];
        if (r < th - 1) lSum += land[i + tw];
        const p = i * 4;
        rgba[p] = (lSum * 255) >> 3;
        rgba[p + 1] = Math.max(0, Math.min(255, ((maxDist - dist[i]) * invMax) | 0));
        rgba[p + 2] = 0;
        rgba[p + 3] = 255;
      }
    }

    this.coastTex?.dispose();
    const tex = new DataTexture(rgba, tw, th, RGBAFormat, UnsignedByteType);
    tex.minFilter = LinearFilter;
    tex.magFilter = LinearFilter;
    tex.wrapS = ClampToEdgeWrapping;
    tex.wrapT = ClampToEdgeWrapping;
    tex.needsUpdate = true;
    this.coastTex = tex;

    const sw = this.toLocal(bounds.minLng, bounds.minLat, 0);
    const ne = this.toLocal(bounds.maxLng, bounds.maxLat, 0);
    this.mat.uniforms.uCoastTex.value = tex;
    this.mat.uniforms.uCoastRect.value.set(sw.x, ne.x, sw.y, ne.y);
    this.mat.uniforms.uHasCoast.value = 1;
  }

  setOctaves(octaves: number): void {
    if (this.mat.defines.OCTAVES === octaves) return;
    this.mat.defines.OCTAVES = octaves;
    this.mat.needsUpdate = true;
  }

  setMode(mode: OceanMode): void {
    this.mat.uniforms.uMode.value = mode === 'light' ? 1 : mode === 'night' ? 2 : 0;
  }

  /** 0 = calm, 1 = storm. */
  setRoughness(rough: number): void {
    this.mat.uniforms.uRough.value = rough;
  }

  /** The wave field and what a shader needs to read it, for the clouds. */
  sharedNoise(): { texture: DataTexture; defines: Record<string, string> } {
    const { NOISE_TILE_INV, NOISE_TEXELS_PER_CELL: perCell, NOISE_RANGE: range } = this.mat.defines as Record<string, string>;
    return { texture: this.noiseTex, defines: { NOISE_TILE_INV, NOISE_TEXELS_PER_CELL: perCell, NOISE_RANGE: range } };
  }

  setCameraPos(x: number, y: number, z: number): void {
    (this.mat.uniforms.uCamLocal.value as Vector3).set(x, y, z);
  }

  tick(seconds: number): void {
    const turn = Math.PI * 2;
    this.mat.uniforms.uTime.value = seconds % 10000;
    (this.mat.uniforms.uSwashPhase.value as Vector2).set((seconds * 1.05) % turn, (seconds * 1.25) % turn);
  }

  dispose(): void {
    this.coastTex?.dispose();
    this.coastTex = null;
    this.noiseTex.dispose();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
