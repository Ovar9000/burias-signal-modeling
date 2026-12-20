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
uniform int uMode;            // 0 = dark maritime, 1 = light daylight, 2 = night chart
uniform vec3 uCamLocal;       // Real 3D camera position in local meters (East=+X, North=+Y, Up=+Z)
uniform sampler2D uCoastTex;  // R = smoothed land mask [0..1], G = tight shore proximity [0..1] (~420 m)
uniform vec4 uCoastRect;      // (minX, maxX, minY, maxY) in local meters
uniform float uHasCoast;      // 1.0 once DEM mask is uploaded

varying vec2 vLocalXY;

// Unit-circle pseudo-random 2D gradient for smooth C2 Perlin gradient noise (zero blocky pillows)
vec2 hashGrad(vec2 p) {
  float h = fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  float ang = h * 6.2831853;
  return vec2(cos(ang), sin(ang));
}

// Quintic C2 2D gradient noise returning (value in [-0.7..0.7], dVal/dx, dVal/dy)
vec3 gradNoised(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  vec2 ga = hashGrad(i);
  vec2 gb = hashGrad(i + vec2(1.0, 0.0));
  vec2 gc = hashGrad(i + vec2(0.0, 1.0));
  vec2 gd = hashGrad(i + vec2(1.0, 1.0));

  float va = dot(ga, f);
  float vb = dot(gb, f - vec2(1.0, 0.0));
  float vc = dot(gc, f - vec2(0.0, 1.0));
  float vd = dot(gd, f - vec2(1.0, 1.0));

  float k1 = vb - va;
  float k2 = vc - va;
  float k3 = va - vb - vc + vd;
  float val = va + k1 * u.x + k2 * u.y + k3 * u.x * u.y;

  vec2 grad = ga
    + (gb - ga) * u.x
    + (gc - ga) * u.y
    + (ga - gb - gc + gd) * (u.x * u.y)
    + du * vec2(k1 + k3 * u.y, k2 + k3 * u.x);

  return vec3(val, grad);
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

  // Fine, velvety 3-octave Nyquist-bandlimited ocean ripples (145 m -> 44 m -> 13 m)
  vec2 grad = vec2(0.0);
  float crest = 0.0;
  float waveLen = 145.0;
  float amp = 0.14;
  float speed = 0.26;

  for (int i = 0; i < 3; i++) {
    float nyq = 1.0 - smoothstep(waveLen * 0.15, waveLen * 0.44, mPerPx);
    if (nyq > 0.005) {
      float invL = 1.0 / waveLen;
      float tShift = uTime * speed;
      vec3 na = gradNoised(baseA * invL + vec2(tShift, -tShift * 0.12));
      vec3 nb = gradNoised(baseB * (invL * 1.23) + vec2(tShift * 0.85, tShift * 0.15));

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
    vec3 coastVar = gradNoised(vLocalXY * 0.0026 + vec2(uTime * 0.025, -uTime * 0.02));
    float train = sin(shoreProx * 14.0 + uTime * 1.05 + coastVar.x * 2.0);
    float breakup = smoothstep(-0.30, 0.45, coastVar.x + crest * 1.4);
    float ribbon = smoothstep(0.68, 0.97, train) * zone * (0.35 + 0.65 * breakup);
    float lap = smoothstep(0.86, 0.985, shoreProx) * (0.50 + 0.50 * sin(uTime * 1.25 + coastVar.x * 3.0));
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

  vec3 col = mix(deepCol, skyReflCol, clamp(fresnel * 0.78 + waveFacet * 0.38, 0.0, 1.0));
  col += glintCol * (specSatin + specGlint);
  col = mix(col, swashCol, swash * 0.62);

  float alpha = clamp(
    (baseAlpha + specSatin * 0.24 + specGlint * 0.34 + swash * 0.32) * waterMask * sheetFade,
    0.0,
    0.48
  );
  gl_FragColor = vec4(col, alpha);
}
`;

export type OceanMode = 'dark' | 'light' | 'night';

/**
 * Single-draw-call editorial animated 3D ocean surface:
 *  - Anisotropic 3-octave C2 gradient-noise wind swells (narrow 22° cross-spread, zero grid/blobs)
 *  - Real 3D camera-driven Schlick Fresnel sky reflections, horizon fog melt, and sunlit glints
 *  - Tight (~420 m) whisper-thin coastal swash masked cleanly to the Burias Island DEM coastline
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
        uCamLocal: { value: new Vector3(0, -14000, 9000) },
        uCoastTex: { value: dummy },
        uCoastRect: { value: new Vector4(-40000, 40000, -40000, 40000) },
        uHasCoast: { value: 0 },
      },
    });

    const geo = new PlaneGeometry(160_000, 160_000, 1, 1);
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

  setMode(mode: OceanMode): void {
    this.mat.uniforms.uMode.value = mode === 'light' ? 1 : mode === 'night' ? 2 : 0;
  }

  setCameraPos(x: number, y: number, z: number): void {
    (this.mat.uniforms.uCamLocal.value as Vector3).set(x, y, z);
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
