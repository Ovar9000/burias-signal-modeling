// Isolated Offscreen WebGPU Compute Shader for Terrain-Aware RF Propagation
// Traceability: docs/RF_METHODOLOGY_AND_VERIFICATION.md Section 2
// Exact parity with src/rf/propagation.ts and src/rf/shaders/rfFallback.glsl.ts
//
// Physics:
//  - Default modelId=3: ITU-R P.1812-6 / P.526-15 single-pass Delta-Bullington diffraction
//    (terrain + smooth-earth spherical diffraction) + ITU-R P.833-10 slant-path canopy clutter
//    + path-water-fraction over-sea clarity (no Hata+diffraction double-counting, no coast cliffs).
//  - Cuts DEM memory reads ~2x vs 2-pass Deygout while preserving exact 0.000 dB early-out.

struct GridParams {
  outWidth: u32,
  outHeight: u32,
  demWidth: u32,
  demHeight: u32,
  minLng: f32,
  maxLng: f32,
  minLat: f32,
  maxLat: f32,
  demMinLng: f32,
  demMaxLng: f32,
  demMinLat: f32,
  demMaxLat: f32,
  modelId: u32,            // 0=FSPL, 1=Hata Rural, 2=COST-231, 3=ITU-R P.1812 Delta-Bullington
  diffractionEnabled: u32, // 0 or 1
  combineMode: u32,        // 0=max-rsrp, 1=sum-mw
  overWaterBonus: u32,     // 0 or 1
  foliageLevel: u32,       // 0=open, 1=mixed, 2=dense-coconut
  sectorCount: u32,
  rxHeightAglM: f32,
  kFactor: f32,
  maxRadiusM: f32,
  diffStepM: f32,          // Terrain raymarch spacing (m), e.g. 50 / 25 / 18
  diffMaxSteps: u32,       // Max terrain samples per ray (16..384)
  pad2: f32,
};

struct SectorGpu {
  lng: f32,
  lat: f32,
  txAmslM: f32,
  txAglM: f32,
  freqMHz: f32,
  eirpBaseDbm: f32,    // per-resource-element EIRP: txPowerDbm - feederLossDb + peakGainDbi - 10log10(12*N_RB) - fadeMarginDb
  azimuthDeg: f32,
  hpbwDeg: f32,
  vpbwDeg: f32,
  totalTiltDeg: f32,
  gammaR: f32,         // ITU-R P.838 specific rain attenuation dB/km
  rainD0: f32,         // ITU-R P.530 distance factor d0 (km)
};

@group(0) @binding(0) var<uniform> params: GridParams;
@group(0) @binding(1) var<storage, read> demData: array<f32>;
@group(0) @binding(2) var<storage, read> sectors: array<SectorGpu>;
@group(0) @binding(3) var<storage, read_write> outRsrp: array<f32>;

const C_LIGHT: f32 = 299792458.0;
const R_EARTH_M: f32 = 6371000.0;
const PI: f32 = 3.14159265359;
const DEG_TO_RAD: f32 = 0.01745329252;
const RAD_TO_DEG: f32 = 57.2957795131;

fn log10f(x: f32) -> f32 {
  return log(max(x, 1e-12)) * 0.4342944819;
}

fn sampleDemGrid(fxIn: f32, fyIn: f32) -> f32 {
  let maxX = f32(params.demWidth - 1u);
  let maxY = f32(params.demHeight - 1u);
  let fx = clamp(fxIn, 0.0, maxX);
  let fy = clamp(fyIn, 0.0, maxY);
  let x0 = u32(floor(fx));
  let y0 = u32(floor(fy));
  let x1 = min(params.demWidth - 1u, x0 + 1u);
  let y1 = min(params.demHeight - 1u, y0 + 1u);
  let tx = fx - f32(x0);
  let ty = fy - f32(y0);
  let w = params.demWidth;
  let r0 = y0 * w;
  let r1 = y1 * w;
  let top = mix(demData[r0 + x0], demData[r0 + x1], tx);
  let bot = mix(demData[r1 + x0], demData[r1 + x1], tx);
  return mix(top, bot, ty);
}

fn calcKnifeEdgeLoss(v: f32) -> f32 {
  if (v <= -0.78) {
    return 0.0;
  }
  let term = sqrt((v - 0.1) * (v - 0.1) + 1.0) + (v - 0.1);
  return max(0.0, 6.9 + 20.0 * log10f(max(term, 1e-6)));
}

fn fxSph(xIn: f32) -> f32 {
  let x = max(xIn, 1e-4);
  if (x >= 1.6) {
    return 11.0 + 10.0 * log10f(x) - 17.6 * x;
  }
  return -20.0 * log10f(x) - 5.6488 * pow(x, 1.425);
}

fn gySph(yIn: f32) -> f32 {
  let b = max(yIn, 1e-4);
  if (b > 2.0) {
    return 17.6 * sqrt(b - 1.1) - 5.0 * log10f(b - 1.1) - 8.0;
  }
  return 20.0 * log10f(b + 0.1 * b * b * b);
}

fn calcSphericalDiff(distM: f32, freqMHz: f32, htEff: f32, hrEff: f32, ae: f32, lambdaM: f32) -> f32 {
  let aeKm = ae * 0.001;
  let dKm = max(distM, 1.0) * 0.001;
  let ht = max(htEff, 1.0);
  let hr = max(hrEff, 1.0);
  let f = max(freqMHz, 1.0);

  let f13 = pow(f, 0.33333334);
  let f23 = f13 * f13;
  let ae13 = pow(aeKm, -0.33333334);
  let ae23 = ae13 * ae13;

  let X = 2.188 * f13 * ae23 * dKm;
  let Y1 = 9.575e-3 * f23 * ae13 * ht;
  let Y2 = 9.575e-3 * f23 * ae13 * hr;

  let dLos = sqrt(2.0 * ae * ht) + sqrt(2.0 * ae * hr);
  if (distM >= dLos) {
    return max(0.0, -(fxSph(X) + gySph(Y1) + gySph(Y2)));
  }

  let cVal = (ht - hr) / (ht + hr);
  let mVal = (distM * distM) / (4.0 * ae * (ht + hr));
  let bG = clamp(0.5 * (1.0 + cVal / (1.0 + mVal)), 0.01, 0.99);
  let d1G = bG * distM;
  let d2G = distM - d1G;
  let hClear = ht + (hr - ht) * bG - (d1G * d2G) / (2.0 * ae);
  let f1G = sqrt((lambdaM * d1G * d2G) / max(distM, 1.0));
  if (hClear >= f1G) {
    return 0.0;
  }

  let xLos = 2.188 * f13 * ae23 * (dLos * 0.001);
  let lAtLos = max(0.0, -(fxSph(xLos) + gySph(Y1) + gySph(Y2)));
  let frac = clamp(1.0 - hClear / max(f1G, 0.5), 0.0, 1.0);
  return lAtLos * frac * 0.6;
}

fn calcSlantCanopyClutter(
  foliageLevel: u32,
  freqMHz: f32,
  rxHeightAglM: f32,
  isOverWater: bool,
  waterFraction: f32,
  overWaterBonus: u32,
  arrivalAngleRad: f32
) -> f32 {
  let wf = clamp(waterFraction, 0.0, 1.0);
  let seaBonus = select(0.0, -1.5 * wf, overWaterBonus == 1u);
  if (isOverWater) {
    return seaBonus;
  }

  var canopyH: f32 = 18.0;
  var gammaBase: f32 = 0.28;
  var amBase: f32 = 24.0;
  if (foliageLevel == 0u) {
    canopyH = 5.0;
    gammaBase = 0.08;
    amBase = 6.0;
  } else if (foliageLevel == 1u) {
    canopyH = 12.0;
    gammaBase = 0.16;
    amBase = 15.0;
  }

  let hBelow = max(0.0, canopyH - rxHeightAglM);
  if (hBelow <= 0.0) {
    return seaBonus;
  }

  let fScale = pow(max(freqMHz, 400.0) / 700.0, 0.39);
  let gamma = gammaBase * fScale;
  let aM = amBase * fScale;
  let sinA = max(sin(max(0.0, arrivalAngleRad)), 0.07);
  let dCanopy = min(hBelow / sinA, 220.0);
  let aCanopy = aM * (1.0 - exp(-(dCanopy * gamma) / max(aM, 0.1)));
  return aCanopy + seaBonus;
}

fn shortestAngleDelta(a: f32, b: f32) -> f32 {
  var d = (a - b + 180.0) - floor((a - b + 180.0) / 360.0) * 360.0 - 180.0;
  if (d < -180.0) {
    d = d + 360.0;
  }
  return d;
}

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= params.outWidth || gid.y >= params.outHeight) {
    return;
  }

  let u = f32(gid.x) / f32(max(params.outWidth - 1u, 1u));
  let v = f32(gid.y) / f32(max(params.outHeight - 1u, 1u));
  let rxLng = mix(params.minLng, params.maxLng, u);
  let rxLat = mix(params.maxLat, params.minLat, v);

  let demScaleX = f32(params.demWidth - 1u) / (params.demMaxLng - params.demMinLng);
  let demScaleY = f32(params.demHeight - 1u) / (params.demMaxLat - params.demMinLat);
  let rxGx = (rxLng - params.demMinLng) * demScaleX;
  let rxGy = (params.demMaxLat - rxLat) * demScaleY;

  let rxGroundM = sampleDemGrid(rxGx, rxGy);
  let rxAmslM = rxGroundM + params.rxHeightAglM;
  let isOverWater = rxGroundM <= 0.6;
  let ae = max(params.kFactor, 0.25) * R_EARTH_M;
  let inv2ae = 1.0 / (2.0 * ae);
  let minClutter = select(0.0, -1.5, params.overWaterBonus == 1u);

  var bestRsrp: f32 = -160.0;
  var sumMw: f32 = 0.0;

  for (var sIdx: u32 = 0u; sIdx < params.sectorCount; sIdx = sIdx + 1u) {
    let sec = sectors[sIdx];
    let midLatCos = cos(0.5 * (rxLat + sec.lat) * DEG_TO_RAD);
    let dEast = (rxLng - sec.lng) * midLatCos * 111194.9;
    let dNorth = (rxLat - sec.lat) * 111194.9;
    let distM = max(sqrt(dEast * dEast + dNorth * dNorth), 25.0);

    if (distM > params.maxRadiusM) {
      continue;
    }

    let distKm = distM * 0.001;
    let freqMHz = max(sec.freqMHz, 1.0);
    let lambdaM = C_LIGHT / (freqMHz * 1e6);
    let fsplDb = 20.0 * log10f((4.0 * PI * distM) / lambdaM);

    // Base propagation model (model 0=FSPL, 1=Hata Rural, 2=COST-231, 3=P.1812 FSPL + Delta-Bullington)
    var baseLoss = fsplDb;
    if (params.modelId == 1u) {
      let f = clamp(freqMHz, 150.0, 2000.0);
      let logF = log10f(f);
      let hb = clamp(sec.txAglM, 10.0, 200.0);
      let hm = clamp(params.rxHeightAglM, 1.0, 10.0);
      let aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      let logHb = log10f(hb);
      let lUrban = 69.55 + 26.16 * logF - 13.82 * logHb - aHm + (44.9 - 6.55 * logHb) * log10f(max(distKm, 0.1));
      let lOpen = lUrban - 4.78 * logF * logF + 18.33 * logF - 40.94;
      baseLoss = max(fsplDb, lOpen);
    } else if (params.modelId == 2u) {
      let f = clamp(freqMHz, 500.0, 3800.0);
      let logF = log10f(f);
      let hb = clamp(sec.txAglM, 10.0, 200.0);
      let hm = clamp(params.rxHeightAglM, 1.0, 10.0);
      let aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      let logHb = log10f(hb);
      let lCost = 46.3 + 33.9 * logF - 13.82 * logHb - aHm + (44.9 - 6.55 * logHb) * log10f(max(distKm, 0.1)) - 8.0;
      baseLoss = max(fsplDb, lCost);
    }

    // Rain fade (ITU-R P.530)
    var rainLoss: f32 = 0.0;
    if (sec.gammaR > 0.0) {
      let rFactor = 1.0 / (1.0 + distKm / max(sec.rainD0, 4.0));
      rainLoss = sec.gammaR * distKm * rFactor;
    }

    // 3D Sector Antenna Pattern Gain Roll-Off
    var bearingDeg = atan2(dEast, dNorth) * RAD_TO_DEG;
    if (bearingDeg < 0.0) {
      bearingDeg = bearingDeg + 360.0;
    }
    var horizAtten: f32 = 0.0;
    if (sec.hpbwDeg < 355.0) {
      let dPhi = abs(shortestAngleDelta(bearingDeg, sec.azimuthDeg));
      let ratioH = dPhi / max(sec.hpbwDeg, 5.0);
      horizAtten = min(12.0 * ratioH * ratioH, 25.0);
    }
    let depressionDeg = atan2(sec.txAmslM - rxAmslM, distM) * RAD_TO_DEG;
    let dTheta = depressionDeg - sec.totalTiltDeg;
    let ratioV = dTheta / max(sec.vpbwDeg, 3.0);
    let vertAtten = min(12.0 * ratioV * ratioV, 20.0);
    let patternAtten = min(horizAtten + vertAtten, 28.0);

    // Exact upper-bound early-out before raymarch (0.000 dB error: diffLoss >= 0, clutter >= minClutter)
    let rsrpUpper = sec.eirpBaseDbm - patternAtten - (baseLoss + rainLoss + minClutter);
    if (params.combineMode == 0u && rsrpUpper <= bestRsrp) {
      continue;
    }
    if (params.combineMode == 1u && rsrpUpper <= -155.0) {
      continue;
    }

    // Single-pass ITU-R P.1812-6 Delta-Bullington diffraction + path water fraction + arrival angle
    var diffLoss: f32 = 0.0;
    var waterFrac: f32 = select(0.0, 1.0, isOverWater);
    var arrAngleRad: f32 = atan(max(0.0, (sec.txAmslM - rxAmslM) / distM));

    if (params.diffractionEnabled == 1u && distM > 120.0) {
      let stepM = max(params.diffStepM, 5.0);
      let maxSt = f32(clamp(params.diffMaxSteps, 16u, 384u));
      let steps: u32 = u32(clamp(ceil(distM / stepM), 16.0, maxSt));
      let nF = f32(steps + 1u);
      let invSteps = 1.0 / f32(steps);
      let txGx = (sec.lng - params.demMinLng) * demScaleX;
      let txGy = (params.demMaxLat - sec.lat) * demScaleY;
      let dGx = rxGx - txGx;
      let dGy = rxGy - txGy;
      let twoDistOverLambda = (2.0 * distM) / lambdaM;
      let dh = rxAmslM - sec.txAmslM;
      let sTr = dh / distM;
      let txGroundM = sec.txAmslM - sec.txAglM;

      var sumH: f32 = txGroundM + rxGroundM;
      var sumFh: f32 = -0.5 * txGroundM + 0.5 * rxGroundM;
      var waterCount: u32 = select(0u, 1u, txGroundM <= 0.6) + select(0u, 1u, isOverWater);

      var sTim: f32 = -1e9;
      var sRim: f32 = -1e9;
      var vLosMax: f32 = -10.0;

      for (var i: u32 = 1u; i < steps; i = i + 1u) {
        let frac = f32(i) * invSteps;
        let hTerrain = sampleDemGrid(txGx + dGx * frac, txGy + dGy * frac);
        sumH = sumH + hTerrain;
        sumFh = sumFh + (frac - 0.5) * hTerrain;
        if (hTerrain <= 0.6) {
          waterCount = waterCount + 1u;
        }
        let d1 = frac * distM;
        let d2 = distM - d1;
        let hEff = hTerrain + (d1 * d2) * inv2ae;
        let sT = (hEff - sec.txAmslM) / d1;
        let sR = (hEff - rxAmslM) / d2;
        sTim = max(sTim, sT);
        sRim = max(sRim, sR);
        let losH = sec.txAmslM + dh * frac;
        let vParam = (hEff - losH) * sqrt(twoDistOverLambda / (d1 * d2));
        vLosMax = max(vLosMax, vParam);
      }

      var lBActual: f32 = 0.0;
      var arrSlope: f32 = max(0.0, (sec.txAmslM - rxAmslM) / distM);
      if (sTim < sTr) {
        lBActual = calcKnifeEdgeLoss(vLosMax);
      } else {
        let dB = clamp((rxAmslM - sec.txAmslM + sRim * distM) / max(sTim + sRim, 1e-9), 1.0, distM - 1.0);
        let hB = sec.txAmslM + sTim * dB;
        let losB = sec.txAmslM + dh * (dB / distM);
        let vB = (hB - losB) * sqrt(twoDistOverLambda / (dB * (distM - dB)));
        lBActual = calcKnifeEdgeLoss(vB);
        arrSlope = max(0.0, sRim);
      }

      let hMean = sumH / nF;
      let varF = (nF * (nF + 1.0)) / (12.0 * (nF - 1.0));
      let slopeF = sumFh / max(varF, 1e-9);
      let hst = min(txGroundM, hMean - 0.5 * slopeF);
      let hsr = min(rxGroundM, hMean + 0.5 * slopeF);
      let htEff = max(1.0, sec.txAmslM - hst);
      let hrEff = max(1.0, rxAmslM - hsr);

      let fT = clamp(sqrt(2.0 * ae * htEff) / distM, 0.01, 0.99);
      let fR = clamp(sqrt(2.0 * ae * hrEff) / distM, 0.01, 0.99);
      let sTimS = (fT * (1.0 - fT) * distM * inv2ae - htEff) / (fT * distM);
      let sRimS = (fR * (1.0 - fR) * distM * inv2ae - hrEff) / (fR * distM);
      let sTrS = (hrEff - htEff) / distM;

      var lBSmooth: f32 = 0.0;
      if (sTimS < sTrS) {
        let dHalf = 0.5 * distM;
        let vS = (dHalf * dHalf * inv2ae - 0.5 * (htEff + hrEff)) * sqrt(twoDistOverLambda / (dHalf * dHalf));
        lBSmooth = calcKnifeEdgeLoss(vS);
      } else {
        let dBs = clamp((hrEff - htEff + sRimS * distM) / max(sTimS + sRimS, 1e-9), 1.0, distM - 1.0);
        let hBs = htEff + sTimS * dBs;
        let losBs = htEff + (hrEff - htEff) * (dBs / distM);
        let vBs = (hBs - losBs) * sqrt(twoDistOverLambda / (dBs * (distM - dBs)));
        lBSmooth = calcKnifeEdgeLoss(vBs);
      }

      let lSph = calcSphericalDiff(distM, freqMHz, htEff, hrEff, ae, lambdaM);
      diffLoss = min(lBActual + max(0.0, lSph - lBSmooth), 55.0);
      waterFrac = f32(waterCount) / nF;
      arrAngleRad = atan(arrSlope);
    }

    let clutterLoss = calcSlantCanopyClutter(
      params.foliageLevel,
      freqMHz,
      params.rxHeightAglM,
      isOverWater,
      waterFrac,
      params.overWaterBonus,
      arrAngleRad
    );

    let rsrp = sec.eirpBaseDbm - patternAtten - (baseLoss + rainLoss + clutterLoss + diffLoss);
    if (rsrp > bestRsrp) {
      bestRsrp = rsrp;
    }
    if (rsrp > -155.0) {
      sumMw = sumMw + pow(10.0, rsrp * 0.1);
    }
  }

  var finalRsrp = bestRsrp;
  if (params.combineMode == 1u) {
    finalRsrp = select(-160.0, 10.0 * log10f(sumMw), sumMw > 0.0);
  }

  outRsrp[gid.y * params.outWidth + gid.x] = finalRsrp;
}
