import {
  ClampToEdgeWrapping,
  DataTexture,
  LinearFilter,
  Mesh,
  PlaneGeometry,
  RGBAFormat,
  ShaderMaterial,
  UnsignedByteType,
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

uniform float uTime;
uniform int uMode;            // 0 = dark terrain, 1 = light terrain, 2 = night chart
uniform sampler2D uCoastTex;  // R = land mask [0..1], G = shore proximity [0..1]
uniform vec4 uCoastRect;      // (minX, maxX, minY, maxY) in local meters
uniform float uHasCoast;      // 1.0 once DEM mask is uploaded

varying vec2 vLocalXY;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

// Smooth cubic value noise + exact analytical gradient (val, d/dx, d/dy)
vec3 noised(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);

  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));

  float k1 = b - a;
  float k2 = c - a;
  float k3 = a - b - c + d;

  return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y, du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
}

// Irrational rotation matrix to eliminate any axis-aligned or checkerboard wave repetition
const mat2 ROT = mat2(0.80, -0.60, 0.60, 0.80);

void main() {
  // Screen-space meters-per-pixel LOD (prevents horizon moire & blends gently into distant sea)
  float mPerPx = max(length(fwidth(vLocalXY)), 1.0);
  float horizonFade = 1.0 - smoothstep(140.0, 420.0, mPerPx);
  float edgeDist = length(vLocalXY) / 76000.0;
  float sheetFade = (1.0 - smoothstep(0.55, 1.0, edgeDist)) * horizonFade;
  if (sheetFade <= 0.002) discard;

  // Sample exact DEM coastline & shore-distance mask inside Burias visual DEM bounds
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
        smoothstep(0.0, 0.04, uv.x) * smoothstep(0.0, 0.04, 1.0 - uv.x) *
        smoothstep(0.0, 0.04, uv.y) * smoothstep(0.0, 0.04, 1.0 - uv.y);
      shoreProx = cm.g * rectFeather;
    }
  }

  // Exact coastline clip: keep low coastal beaches & land strictly dry
  float waterMask = 1.0 - smoothstep(0.24, 0.56, landMask);
  if (waterMask <= 0.004) discard;

  // Compact 3-octave domain-rotated FBM waves (fast ANGLE/D3D11 compile, zero grid moire)
  float h = 0.0;
  vec2 g = vec2(0.0);
  vec2 p = vLocalXY * (1.0 / 820.0);
  mat2 rotAcc = mat2(1.0, 0.0, 0.0, 1.0);
  float amp = 0.44;
  float cellM = 820.0;
  float driftSign = 1.0;

  for (int i = 0; i < 3; i++) {
    float nyq = 1.0 - smoothstep(cellM * 0.14, cellM * 0.48, mPerPx);
    if (nyq > 0.005) {
      vec2 drift = vec2(-0.22 * driftSign, -0.15 + 0.28 * float(i)) * uTime;
      vec3 n = noised(p + drift);
      float w = amp * nyq;
      h += (n.x - 0.5) * w;
      g += (n.yz * rotAcc) * w * (1.7 + 0.45 * float(i));
    }
    p = (ROT * p) * 2.75;
    rotAcc = ROT * rotAcc;
    cellM /= 2.75;
    amp *= 0.68;
    driftSign = -driftSign;
  }

  vec3 N = normalize(vec3(-g.x * 0.55, -g.y * 0.55, 1.0));

  // Cohesive NW directional sunlight/moonlight matching terrain hillshading (azimuth 315 deg)
  vec3 L = normalize(vec3(-0.62, 0.62, 0.48));
  vec3 V = normalize(vec3(0.14, -0.48, 0.86));
  vec3 H = normalize(L + V);

  float diff = clamp(dot(N, L), 0.0, 1.0);
  float specBroad = pow(max(dot(N, H), 0.0), 14.0);
  float detailSparkle = 1.0 - smoothstep(14.0, 120.0, mPerPx);
  float specSparkle = pow(max(dot(N, H), 0.0), 46.0) * (0.25 + 0.75 * detailSparkle);
  float swellCrest = smoothstep(-0.10, 0.28, h);

  // Organic inward-rolling shoreline surf ribbons along coves, lagoons & islets
  float surfZone = smoothstep(0.46, 0.96, shoreProx);
  float foam = 0.0;
  if (surfZone > 0.004) {
    vec3 warpN = noised(vLocalXY * 0.0022 + vec2(uTime * 0.06, -uTime * 0.05));
    float rawWave = sin(shoreProx * 22.0 + uTime * 1.45 + warpN.x * 2.9);
    float breakup = smoothstep(0.18, 0.82, warpN.x * 0.7 + (h + 0.5) * 0.3);
    float surfLine = smoothstep(0.56, 0.95, rawWave) * surfZone * (0.45 + 0.55 * breakup);
    float beachLip = smoothstep(0.84, 0.985, shoreProx) * (0.55 + 0.45 * sin(uTime * 1.65 + warpN.x * 4.0));
    foam = clamp(surfLine * 0.74 + beachLip * 0.76, 0.0, 1.0) * (1.0 - smoothstep(95.0, 260.0, mPerPx));
  }

  float shallowGlow = smoothstep(0.52, 0.96, shoreProx) * (0.75 + 0.25 * swellCrest);

  vec3 swellCol;
  vec3 glintCol;
  vec3 foamCol;
  float baseAlpha;

  if (uMode == 1) {
    swellCol = mix(vec3(0.10, 0.38, 0.56), vec3(0.22, 0.68, 0.76), clamp(shallowGlow * 0.78 + swellCrest * 0.28, 0.0, 1.0));
    glintCol = vec3(1.0, 0.98, 0.90);
    foamCol = vec3(0.96, 0.99, 1.0);
    baseAlpha = 0.14 + swellCrest * 0.14 + shallowGlow * 0.12;
  } else if (uMode == 2) {
    swellCol = mix(vec3(0.03, 0.11, 0.20), vec3(0.12, 0.40, 0.56), clamp(shallowGlow * 0.7 + swellCrest * 0.28, 0.0, 1.0));
    glintCol = vec3(0.56, 0.88, 0.98);
    foamCol = vec3(0.56, 0.88, 0.96);
    baseAlpha = 0.13 + swellCrest * 0.13 + shallowGlow * 0.10;
  } else {
    swellCol = mix(vec3(0.04, 0.16, 0.28), vec3(0.14, 0.48, 0.58), clamp(shallowGlow * 0.76 + swellCrest * 0.28, 0.0, 1.0));
    glintCol = vec3(0.72, 0.92, 1.0);
    foamCol = vec3(0.80, 0.95, 0.99);
    baseAlpha = 0.15 + swellCrest * 0.14 + shallowGlow * 0.11;
  }

  vec3 col = swellCol * (0.78 + 0.42 * diff);
  col += glintCol * (specBroad * 0.24 + specSparkle * 0.62);
  col = mix(col, foamCol, foam * 0.85);

  float alpha = clamp(
    (baseAlpha + specBroad * 0.14 + specSparkle * 0.30 + foam * 0.50) * waterMask * sheetFade,
    0.0,
    0.78
  );
  gl_FragColor = vec4(col, alpha);
}
`;

export type OceanMode = 'dark' | 'light' | 'night';

/**
 * Single-draw-call animated 3D ocean surface with compact 3-octave domain-rotated FBM swells,
 * strict per-octave Nyquist anti-aliasing, sunlit specular sheen, and organic inward-rolling
 * shoreline surf ripples masked cleanly to the Burias Island DEM coastline.
 */
export class OceanWaterSurface {
  readonly mesh: Mesh;
  private mat: ShaderMaterial;
  private coastTex: DataTexture | null = null;
  private toLocal: (lng: number, lat: number, altM: number) => Vector3;

  constructor(toLocal: (lng: number, lat: number, altM: number) => Vector3) {
    this.toLocal = toLocal;
    const dummy = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1, RGBAFormat, UnsignedByteType);
    dummy.needsUpdate = true;
    this.coastTex = dummy;

    this.mat = new ShaderMaterial({
      vertexShader: OCEAN_VERT,
      fragmentShader: OCEAN_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      uniforms: {
        uTime: { value: 0 },
        uMode: { value: 0 },
        uCoastTex: { value: dummy },
        uCoastRect: { value: new Vector4(-40000, 40000, -40000, 40000) },
        uHasCoast: { value: 0 },
      },
    });

    const geo = new PlaneGeometry(160_000, 160_000, 1, 1);
    this.mesh = new Mesh(geo, this.mat);
    this.mesh.position.set(0, 0, 0.8);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -5;
  }

  /**
   * Build a compact 384x318 coastline & shore-proximity mask from `visualDem` in ~3-4 ms.
   * R = smoothed land mask, G = normalized shore proximity [0..1] over ~2.4 km offshore.
   */
  setCoastlineDem(dem: DemGrid): void {
    const tw = 384;
    const th = 318;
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

    // Fast 2-pass Chamfer distance transform (10/14 weights) for smooth coastal surf band
    const maxDist = 200; // ~20 texels ≈ 2.6 km offshore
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
    for (let r = 0; r < th; r++) {
      const ro = r * tw;
      for (let c = 0; c < tw; c++) {
        const i = ro + c;
        let lSum = land[i] * 4;
        if (c > 0) lSum += land[i - 1];
        if (c < tw - 1) lSum += land[i + 1];
        if (r > 0) lSum += land[i - tw];
        if (r < th - 1) lSum += land[i + tw];
        const landSmooth = Math.round((lSum / 8) * 255);
        const prox = Math.max(0, Math.min(255, Math.round((1 - dist[i] / maxDist) * 255)));
        const p = i * 4;
        rgba[p] = landSmooth;
        rgba[p + 1] = prox;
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

  setMode(mode: OceanMode): void {
    this.mat.uniforms.uMode.value = mode === 'light' ? 1 : mode === 'night' ? 2 : 0;
  }

  tick(seconds: number): void {
    this.mat.uniforms.uTime.value = seconds % 10000;
  }

  dispose(): void {
    this.coastTex?.dispose();
    this.coastTex = null;
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
