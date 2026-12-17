/**
 * Automatic WebGL2 Fragment Shader Fallback (GLSL ES 3.00)
 * Exact mathematical parity with src/rf/shaders/rfCompute.wgsl and src/rf/propagation.ts.
 * Runs offscreen so older laptops, Intel Macs, Linux machines, and browsers without WebGPU
 * get identical real-time terrain-aware RF propagation.
 */

export const RF_FALLBACK_VERT_GLSL = `#version 300 es
precision highp float;
const vec2 POS[4] = vec2[4](
  vec2(-1.0, -1.0),
  vec2( 1.0, -1.0),
  vec2(-1.0,  1.0),
  vec2( 1.0,  1.0)
);
out vec2 vUv;
void main() {
  vec2 p = POS[gl_VertexID];
  vUv = p * 0.5 + 0.5;
  gl_Position = vec4(p, 0.0, 1.0);
}
`;

export const RF_FALLBACK_FRAG_GLSL = `#version 300 es
precision highp float;

#define MAX_SECTORS 32

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uDemTex; // R32F or normalized height texture
uniform float uDemMaxScale; // 1.0 for R32F, or 1000.0 if RGBA8 normalized fallback
uniform vec4 uOutBounds;   // (minLng, maxLng, minLat, maxLat)
uniform vec4 uDemBounds;   // (minLng, maxLng, minLat, maxLat)
uniform int uModelId;
uniform int uDiffEnabled;
uniform int uCombineMode;
uniform int uOverWaterBonus;
uniform int uFoliageLevel;
uniform int uSectorCount;
uniform float uRxHeightAglM;
uniform float uKFactor;
uniform float uMaxRadiusM;
uniform vec2 uOutSize;     // output grid size in pixels

// Packed sector arrays (3 vec4 per sector = 12 floats)
// A: (lng, lat, txAmslM, txAglM)
// B: (freqMHz, eirpBaseDbm [per resource element], azimuthDeg, hpbwDeg)
// C: (vpbwDeg, totalTiltDeg, gammaR, rainD0)
uniform vec4 uSecA[MAX_SECTORS];
uniform vec4 uSecB[MAX_SECTORS];
uniform vec4 uSecC[MAX_SECTORS];

const float C_LIGHT = 299792458.0;
const float R_EARTH_M = 6371000.0;
const float PI = 3.14159265359;
const float DEG_TO_RAD = 0.01745329252;
const float RAD_TO_DEG = 57.2957795131;

float log10f(float x) {
  return log(max(x, 1e-12)) * 0.4342944819;
}

float sampleDem(float lng, float lat) {
  float u = clamp((lng - uDemBounds.x) / (uDemBounds.y - uDemBounds.x), 0.0, 1.0);
  float v = clamp((uDemBounds.w - lat) / (uDemBounds.w - uDemBounds.z), 0.0, 1.0);
  // Same corner-aligned grid convention as the WebGPU and CPU paths (u=0 -> first sample center)
  vec2 demSize = vec2(textureSize(uDemTex, 0));
  vec2 uv = (vec2(u, v) * (demSize - 1.0) + 0.5) / demSize;
  vec4 tex = texture(uDemTex, uv);
  if (uDemMaxScale > 1.5) {
    // Packed 16-bit elevation in R + G/256
    return (tex.r * 255.0 * 16.0 + tex.g * 255.0 / 16.0);
  }
  return tex.r;
}

float calcKnifeEdgeLoss(float v) {
  if (v <= -0.78) return 0.0;
  float term = sqrt((v - 0.1) * (v - 0.1) + 1.0) + (v - 0.1);
  return max(0.0, 6.9 + 20.0 * log10f(max(term, 1e-6)));
}

// Knife-edge v for terrain sample i of steps on the chord (aFrac, aH) -> (bFrac, bH)
float edgeV(vec4 sA, float rxLng, float rxLat, int i, int steps, float aFrac, float aH, float bFrac, float bH, float distM, float lambdaM) {
  float frac = float(i) / float(steps);
  float hTerrain = sampleDem(mix(sA.x, rxLng, frac), mix(sA.y, rxLat, frac));
  float span = (bFrac - aFrac) * distM;
  float d1 = (frac - aFrac) * distM;
  float d2 = span - d1;
  if (d1 <= 0.0 || d2 <= 0.0) return -10.0;
  float bulge = (d1 * d2) / (2.0 * max(uKFactor, 0.25) * R_EARTH_M);
  float losH = mix(aH, bH, d1 / span);
  float obs = (hTerrain + bulge) - losH;
  return obs * sqrt((2.0 * span) / (lambdaM * d1 * d2));
}

float shortestAngleDelta(float a, float b) {
  float d = mod(a - b + 180.0, 360.0) - 180.0;
  return d < -180.0 ? d + 360.0 : d;
}

void main() {
  // Framebuffer row 0 is the southern edge (minLat); gpuSolver.ts flips vertically on readPixels to north-up.
  // Pixel i samples at i / (size - 1), matching the WebGPU and CPU grids exactly.
  vec2 pix = gl_FragCoord.xy - 0.5;
  vec2 fracXY = pix / max(uOutSize - 1.0, vec2(1.0));
  float rxLng = mix(uOutBounds.x, uOutBounds.y, fracXY.x);
  float rxLat = mix(uOutBounds.z, uOutBounds.w, fracXY.y);

  float rxGroundM = sampleDem(rxLng, rxLat);
  float rxAmslM = rxGroundM + uRxHeightAglM;
  bool isOverWater = rxGroundM <= 0.6;

  float bestRsrp = -160.0;
  float sumMw = 0.0;

  for (int i = 0; i < MAX_SECTORS; i++) {
    if (i >= uSectorCount) break;
    vec4 sA = uSecA[i];
    vec4 sB = uSecB[i];
    vec4 sC = uSecC[i];

    float midLatCos = cos(0.5 * (rxLat + sA.y) * DEG_TO_RAD);
    float dEast = (rxLng - sA.x) * midLatCos * 111194.9;
    float dNorth = (rxLat - sA.y) * 111194.9;
    float distM = max(sqrt(dEast * dEast + dNorth * dNorth), 25.0);
    if (distM > uMaxRadiusM) continue;

    float distKm = distM * 0.001;
    float freqMHz = max(sB.x, 1.0);
    float lambdaM = C_LIGHT / (freqMHz * 1e6);
    float fsplDb = 20.0 * log10f((4.0 * PI * distM) / lambdaM);

    float baseLoss = fsplDb;
    if (uModelId == 1) {
      float f = clamp(freqMHz, 150.0, 2000.0);
      float logF = log10f(f);
      float hb = clamp(sA.w, 10.0, 200.0);
      float hm = clamp(uRxHeightAglM, 1.0, 10.0);
      float aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      float lUrban = 69.55 + 26.16 * logF - 13.82 * log10f(hb) - aHm + (44.9 - 6.55 * log10f(hb)) * log10f(max(distKm, 0.1));
      float lOpen = lUrban - 4.78 * logF * logF + 18.33 * logF - 40.94;
      baseLoss = max(fsplDb, lOpen);
    } else if (uModelId == 2) {
      float f = clamp(freqMHz, 500.0, 3800.0);
      float logF = log10f(f);
      float hb = clamp(sA.w, 10.0, 200.0);
      float hm = clamp(uRxHeightAglM, 1.0, 10.0);
      float aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      float lCost = 46.3 + 33.9 * logF - 13.82 * log10f(hb) - aHm + (44.9 - 6.55 * log10f(hb)) * log10f(max(distKm, 0.1)) - 8.0;
      baseLoss = max(fsplDb, lCost);
    } else if (uModelId == 3) {
      // Terrain-aware empirical (matches calcTerrainEmpiricalLossDb)
      float f = clamp(freqMHz, 150.0, 3800.0);
      float logF = log10f(f);
      float hb = clamp(sA.z - rxGroundM, 10.0, 200.0);
      float hm = clamp(uRxHeightAglM, 1.0, 10.0);
      float aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      float distTerm = (44.9 - 6.55 * log10f(hb)) * log10f(max(distKm, 0.1));
      float urban = f <= 1500.0
        ? 69.55 + 26.16 * logF - 13.82 * log10f(hb) - aHm + distTerm
        : 46.3 + 33.9 * logF - 13.82 * log10f(hb) - aHm + distTerm;
      float openAreaLoss = urban - 4.78 * logF * logF + 18.33 * logF - 40.94;
      baseLoss = max(fsplDb, openAreaLoss);
      if (isOverWater) {
        // Plane-earth (two-ray) over open sea (matches calcPlaneEarthSeaLossDb)
        float htSea = max(sA.z - rxGroundM, 1.0);
        float hrSea = max(uRxHeightAglM, 1.0);
        baseLoss = max(fsplDb, 40.0 * log10f(distM) - 20.0 * log10f(htSea) - 20.0 * log10f(hrSea));
      }
    }

    // Deygout terrain diffraction (matches calcTerrainDiffractionDb), ~1 sample per 50 m
    float diffLoss = 0.0;
    if (uDiffEnabled == 1 && distM > 120.0) {
      int steps = int(clamp(ceil(distM / 50.0), 16.0, 160.0));
      float maxV = -10.0;
      int domIdx = 0;
      for (int st = 1; st < 160; st++) {
        if (st >= steps) break;
        float vParam = edgeV(sA, rxLng, rxLat, st, steps, 0.0, sA.z, 1.0, rxAmslM, distM, lambdaM);
        if (vParam > maxV) {
          maxV = vParam;
          domIdx = st;
        }
      }
      if (maxV > -0.78) {
        diffLoss = calcKnifeEdgeLoss(maxV);
        if (maxV > 0.0) {
          float domFrac = float(domIdx) / float(steps);
          float domH = sampleDem(mix(sA.x, rxLng, domFrac), mix(sA.y, rxLat, domFrac));
          float maxL = -10.0;
          float maxR = -10.0;
          for (int st = 1; st < 160; st++) {
            if (st >= steps) break;
            if (st < domIdx) {
              maxL = max(maxL, edgeV(sA, rxLng, rxLat, st, steps, 0.0, sA.z, domFrac, domH, distM, lambdaM));
            } else if (st > domIdx) {
              maxR = max(maxR, edgeV(sA, rxLng, rxLat, st, steps, domFrac, domH, 1.0, rxAmslM, distM, lambdaM));
            }
          }
          diffLoss += 0.5 * calcKnifeEdgeLoss(maxL) + 0.5 * calcKnifeEdgeLoss(maxR);
        }
        diffLoss = min(diffLoss, 48.0);
      }
    }

    float rainLoss = 0.0;
    if (sC.z > 0.0) {
      float rFactor = 1.0 / (1.0 + distKm / max(sC.w, 4.0));
      rainLoss = sC.z * distKm * rFactor;
    }

    float clutterLoss = 0.0;
    if (isOverWater) {
      clutterLoss = uOverWaterBonus == 1 ? -1.5 : 0.0;
    } else {
      float freqScale = pow(max(freqMHz, 400.0) / 700.0, 0.38);
      if (uFoliageLevel == 0) clutterLoss = 2.2 * freqScale;
      else if (uFoliageLevel == 1) clutterLoss = 7.0 * freqScale;
      else clutterLoss = 13.0 * freqScale;
    }

    float bearingDeg = atan(dEast, dNorth) * RAD_TO_DEG;
    if (bearingDeg < 0.0) bearingDeg += 360.0;
    float horizAtten = 0.0;
    if (sB.w < 355.0) {
      float dPhi = abs(shortestAngleDelta(bearingDeg, sB.z));
      float rH = dPhi / max(sB.w, 5.0);
      horizAtten = min(12.0 * rH * rH, 25.0);
    }
    float depressionDeg = atan(sA.z - rxAmslM, distM) * RAD_TO_DEG;
    float dTheta = depressionDeg - sC.y;
    float rV = dTheta / max(sC.x, 3.0);
    float vertAtten = min(12.0 * rV * rV, 20.0);
    float patternAtten = min(horizAtten + vertAtten, 28.0);

    float rsrp = sB.y - patternAtten - (baseLoss + diffLoss + rainLoss + clutterLoss);
    bestRsrp = max(bestRsrp, rsrp);
    if (rsrp > -155.0) {
      sumMw += pow(10.0, rsrp * 0.1);
    }
  }

  float finalRsrp = uCombineMode == 1
    ? (sumMw > 0.0 ? 10.0 * log10f(sumMw) : -160.0)
    : bestRsrp;

  // Encode RSRP [-160 .. -30] into normalized [0 .. 1] in R channel (12-bit precision via R+G)
  float norm = clamp((finalRsrp + 160.0) / 130.0, 0.0, 1.0);
  float scaled = norm * 65535.0;
  float hi = floor(scaled / 256.0) / 255.0;
  float lo = mod(scaled, 256.0) / 255.0;
  fragColor = vec4(hi, lo, 0.0, 1.0);
}
`;
