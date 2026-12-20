/**
 * Automatic WebGL2 Fragment Shader Fallback (GLSL ES 3.00)
 * Exact mathematical parity with src/rf/shaders/rfCompute.wgsl and src/rf/propagation.ts.
 *
 * Physics & Optimizations (0.000 dB error):
 *  - Default uModelId=3: ITU-R P.1812-6 / P.526-15 single-pass Delta-Bullington diffraction
 *    + ITU-R P.833-10 slant-path canopy clutter + path-water-fraction over-sea clarity.
 *  - Evaluates exact upper bound BEFORE terrain raymarch to skip shadowed/weak sectors completely.
 *  - Single-pass raymarch cuts DEM texture reads ~2x vs 2-pass Deygout.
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
uniform float uDemMaxScale; // 1.0 for R32F, or 4096.0 if RGBA8 packed fallback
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
uniform float uDiffStepM;
uniform int uDiffMaxSteps;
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

vec2 geoToDemUv(float lng, float lat, vec2 demSize, vec2 invDemSpan) {
  float u = clamp((lng - uDemBounds.x) * invDemSpan.x, 0.0, 1.0);
  float v = clamp((uDemBounds.w - lat) * invDemSpan.y, 0.0, 1.0);
  return (vec2(u, v) * (demSize - 1.0) + 0.5) / demSize;
}

float sampleDemUv(vec2 uv) {
  vec4 tex = texture(uDemTex, uv);
  if (uDemMaxScale > 1.5) {
    return (tex.r * 255.0 * 16.0 + tex.g * 255.0 / 16.0);
  }
  return tex.r;
}

float calcKnifeEdgeLoss(float v) {
  if (v <= -0.78) return 0.0;
  float term = sqrt((v - 0.1) * (v - 0.1) + 1.0) + (v - 0.1);
  return max(0.0, 6.9 + 20.0 * log10f(max(term, 1e-6)));
}

float fxSph(float xIn) {
  float x = max(xIn, 1e-4);
  if (x >= 1.6) return 11.0 + 10.0 * log10f(x) - 17.6 * x;
  return -20.0 * log10f(x) - 5.6488 * pow(x, 1.425);
}

float gySph(float yIn) {
  float b = max(yIn, 1e-4);
  if (b > 2.0) return 17.6 * sqrt(b - 1.1) - 5.0 * log10f(b - 1.1) - 8.0;
  return 20.0 * log10f(b + 0.1 * b * b * b);
}

float calcSphericalDiff(float distM, float freqMHz, float htEff, float hrEff, float ae, float lambdaM) {
  float aeKm = ae * 0.001;
  float dKm = max(distM, 1.0) * 0.001;
  float ht = max(htEff, 1.0);
  float hr = max(hrEff, 1.0);
  float f = max(freqMHz, 1.0);

  float f13 = pow(f, 0.33333334);
  float f23 = f13 * f13;
  float ae13 = pow(aeKm, -0.33333334);
  float ae23 = ae13 * ae13;

  float X = 2.188 * f13 * ae23 * dKm;
  float Y1 = 9.575e-3 * f23 * ae13 * ht;
  float Y2 = 9.575e-3 * f23 * ae13 * hr;

  float dLos = sqrt(2.0 * ae * ht) + sqrt(2.0 * ae * hr);
  if (distM >= dLos) {
    return max(0.0, -(fxSph(X) + gySph(Y1) + gySph(Y2)));
  }

  float cVal = (ht - hr) / (ht + hr);
  float mVal = (distM * distM) / (4.0 * ae * (ht + hr));
  float bG = clamp(0.5 * (1.0 + cVal / (1.0 + mVal)), 0.01, 0.99);
  float d1G = bG * distM;
  float d2G = distM - d1G;
  float hClear = ht + (hr - ht) * bG - (d1G * d2G) / (2.0 * ae);
  float f1G = sqrt((lambdaM * d1G * d2G) / max(distM, 1.0));
  if (hClear >= f1G) return 0.0;

  float xLos = 2.188 * f13 * ae23 * (dLos * 0.001);
  float lAtLos = max(0.0, -(fxSph(xLos) + gySph(Y1) + gySph(Y2)));
  float frac = clamp(1.0 - hClear / max(f1G, 0.5), 0.0, 1.0);
  return lAtLos * frac * 0.6;
}

float calcSlantCanopyClutter(
  int foliageLevel,
  float freqMHz,
  float rxHeightAglM,
  bool isOverWater,
  float waterFraction,
  int overWaterBonus,
  float arrivalAngleRad
) {
  float wf = clamp(waterFraction, 0.0, 1.0);
  float seaBonus = overWaterBonus == 1 ? -1.5 * wf : 0.0;
  if (isOverWater) return seaBonus;

  float canopyH = 18.0;
  float gammaBase = 0.28;
  float amBase = 24.0;
  if (foliageLevel == 0) {
    canopyH = 5.0;
    gammaBase = 0.08;
    amBase = 6.0;
  } else if (foliageLevel == 1) {
    canopyH = 12.0;
    gammaBase = 0.16;
    amBase = 15.0;
  }

  float hBelow = max(0.0, canopyH - rxHeightAglM);
  if (hBelow <= 0.0) return seaBonus;

  float fScale = pow(max(freqMHz, 400.0) / 700.0, 0.39);
  float gamma = gammaBase * fScale;
  float aM = amBase * fScale;
  float sinA = max(sin(max(0.0, arrivalAngleRad)), 0.07);
  float dCanopy = min(hBelow / sinA, 220.0);
  float aCanopy = aM * (1.0 - exp(-(dCanopy * gamma) / max(aM, 0.1)));
  return aCanopy + seaBonus;
}

float shortestAngleDelta(float a, float b) {
  float d = mod(a - b + 180.0, 360.0) - 180.0;
  return d < -180.0 ? d + 360.0 : d;
}

void main() {
  // Framebuffer row 0 is the southern edge (minLat); gpuSolver.ts flips vertically on readPixels to north-up.
  vec2 pix = gl_FragCoord.xy - 0.5;
  vec2 fracXY = pix / max(uOutSize - 1.0, vec2(1.0));
  float rxLng = mix(uOutBounds.x, uOutBounds.y, fracXY.x);
  float rxLat = mix(uOutBounds.z, uOutBounds.w, fracXY.y);

  vec2 demSize = vec2(textureSize(uDemTex, 0));
  vec2 invDemSpan = 1.0 / vec2(uDemBounds.y - uDemBounds.x, uDemBounds.w - uDemBounds.z);
  vec2 rxUv = geoToDemUv(rxLng, rxLat, demSize, invDemSpan);

  float rxGroundM = sampleDemUv(rxUv);
  float rxAmslM = rxGroundM + uRxHeightAglM;
  bool isOverWater = rxGroundM <= 0.6;
  float ae = max(uKFactor, 0.25) * R_EARTH_M;
  float inv2ae = 1.0 / (2.0 * ae);
  float minClutter = uOverWaterBonus == 1 ? -1.5 : 0.0;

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
    }

    float rainLoss = 0.0;
    if (sC.z > 0.0) {
      float rFactor = 1.0 / (1.0 + distKm / max(sC.w, 4.0));
      rainLoss = sC.z * distKm * rFactor;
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

    // Exact upper bound before raymarch (0.000 dB error)
    float rsrpUpper = sB.y - patternAtten - (baseLoss + rainLoss + minClutter);
    if (uCombineMode == 0 && rsrpUpper <= bestRsrp) continue;
    if (uCombineMode == 1 && rsrpUpper <= -155.0) continue;

    // Single-pass ITU-R P.1812-6 Delta-Bullington diffraction + path water fraction + arrival angle
    float diffLoss = 0.0;
    float waterFrac = isOverWater ? 1.0 : 0.0;
    float arrAngleRad = atan(max(0.0, (sA.z - rxAmslM) / distM));

    if (uDiffEnabled == 1 && distM > 120.0) {
      float stepM = max(uDiffStepM, 5.0);
      int maxSt = clamp(uDiffMaxSteps, 16, 384);
      int steps = int(clamp(ceil(distM / stepM), 16.0, float(maxSt)));
      float nF = float(steps + 1);
      float invSteps = 1.0 / float(steps);
      vec2 txUv = geoToDemUv(sA.x, sA.y, demSize, invDemSpan);
      vec2 duv = rxUv - txUv;
      float twoDistOverLambda = (2.0 * distM) / lambdaM;
      float dh = rxAmslM - sA.z;
      float sTr = dh / distM;
      float txGroundM = sA.z - sA.w;

      float sumH = txGroundM + rxGroundM;
      float sumFh = -0.5 * txGroundM + 0.5 * rxGroundM;
      int waterCount = (txGroundM <= 0.6 ? 1 : 0) + (isOverWater ? 1 : 0);

      float sTim = -1e9;
      float sRim = -1e9;
      float vLosMax = -10.0;

      for (int st = 1; st < 384; st++) {
        if (st >= steps) break;
        float frac = float(st) * invSteps;
        float hTerrain = sampleDemUv(txUv + duv * frac);
        sumH += hTerrain;
        sumFh += (frac - 0.5) * hTerrain;
        if (hTerrain <= 0.6) waterCount += 1;

        float d1 = frac * distM;
        float d2 = distM - d1;
        float hEff = hTerrain + (d1 * d2) * inv2ae;
        sTim = max(sTim, (hEff - sA.z) / d1);
        sRim = max(sRim, (hEff - rxAmslM) / d2);
        float losH = sA.z + dh * frac;
        vLosMax = max(vLosMax, (hEff - losH) * sqrt(twoDistOverLambda / (d1 * d2)));
      }

      float lBActual = 0.0;
      float arrSlope = max(0.0, (sA.z - rxAmslM) / distM);
      if (sTim < sTr) {
        lBActual = calcKnifeEdgeLoss(vLosMax);
      } else {
        float dB = clamp((rxAmslM - sA.z + sRim * distM) / max(sTim + sRim, 1e-9), 1.0, distM - 1.0);
        float hB = sA.z + sTim * dB;
        float losB = sA.z + dh * (dB / distM);
        float vB = (hB - losB) * sqrt(twoDistOverLambda / (dB * (distM - dB)));
        lBActual = calcKnifeEdgeLoss(vB);
        arrSlope = max(0.0, sRim);
      }

      float hMean = sumH / nF;
      float varF = (nF * (nF + 1.0)) / (12.0 * (nF - 1.0));
      float slopeF = sumFh / max(varF, 1e-9);
      float hst = min(txGroundM, hMean - 0.5 * slopeF);
      float hsr = min(rxGroundM, hMean + 0.5 * slopeF);
      float htEff = max(1.0, sA.z - hst);
      float hrEff = max(1.0, rxAmslM - hsr);

      float fT = clamp(sqrt(2.0 * ae * htEff) / distM, 0.01, 0.99);
      float fR = clamp(sqrt(2.0 * ae * hrEff) / distM, 0.01, 0.99);
      float sTimS = (fT * (1.0 - fT) * distM * inv2ae - htEff) / (fT * distM);
      float sRimS = (fR * (1.0 - fR) * distM * inv2ae - hrEff) / (fR * distM);
      float sTrS = (hrEff - htEff) / distM;

      float lBSmooth = 0.0;
      if (sTimS < sTrS) {
        float dHalf = 0.5 * distM;
        float vS = (dHalf * dHalf * inv2ae - 0.5 * (htEff + hrEff)) * sqrt(twoDistOverLambda / (dHalf * dHalf));
        lBSmooth = calcKnifeEdgeLoss(vS);
      } else {
        float dBs = clamp((hrEff - htEff + sRimS * distM) / max(sTimS + sRimS, 1e-9), 1.0, distM - 1.0);
        float hBs = htEff + sTimS * dBs;
        float losBs = htEff + (hrEff - htEff) * (dBs / distM);
        float vBs = (hBs - losBs) * sqrt(twoDistOverLambda / (dBs * (distM - dBs)));
        lBSmooth = calcKnifeEdgeLoss(vBs);
      }

      float lSph = calcSphericalDiff(distM, freqMHz, htEff, hrEff, ae, lambdaM);
      diffLoss = min(lBActual + max(0.0, lSph - lBSmooth), 55.0);
      waterFrac = float(waterCount) / nF;
      arrAngleRad = atan(arrSlope);
    }

    float clutterLoss = calcSlantCanopyClutter(
      uFoliageLevel,
      freqMHz,
      uRxHeightAglM,
      isOverWater,
      waterFrac,
      uOverWaterBonus,
      arrAngleRad
    );

    float rsrp = sB.y - patternAtten - (baseLoss + rainLoss + clutterLoss + diffLoss);
    bestRsrp = max(bestRsrp, rsrp);
    if (rsrp > -155.0) {
      sumMw += pow(10.0, rsrp * 0.1);
    }
  }

  float finalRsrp = uCombineMode == 1
    ? (sumMw > 0.0 ? 10.0 * log10f(sumMw) : -160.0)
    : bestRsrp;

  // Encode RSRP [-160 .. -30] into normalized [0 .. 1] in R+G (16-bit precision)
  float norm = clamp((finalRsrp + 160.0) / 130.0, 0.0, 1.0);
  float scaled = norm * 65535.0;
  float hi = floor(scaled / 256.0) / 255.0;
  float lo = mod(scaled, 256.0) / 255.0;
  fragColor = vec4(hi, lo, 0.0, 1.0);
}
`;
