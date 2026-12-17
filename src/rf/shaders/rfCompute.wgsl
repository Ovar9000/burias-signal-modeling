// Isolated Offscreen WebGPU Compute Shader for Terrain-Aware RF Propagation
// Traceability: docs/RF_METHODOLOGY_AND_VERIFICATION.md Section 2
// Exact parity with src/rf/propagation.ts and src/rf/shaders/rfFallback.glsl.ts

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
  modelId: u32,            // 0=FSPL, 1=Hata Rural, 2=COST-231, 3=Terrain-aware empirical
  diffractionEnabled: u32, // 0 or 1
  combineMode: u32,        // 0=max-rsrp, 1=sum-mw
  overWaterBonus: u32,     // 0 or 1
  foliageLevel: u32,       // 0=open, 1=mixed, 2=dense-coconut
  sectorCount: u32,
  rxHeightAglM: f32,
  kFactor: f32,
  maxRadiusM: f32,
  pad0: f32,
  pad1: f32,
  pad2: f32,
};

struct SectorGpu {
  lng: f32,
  lat: f32,
  txAmslM: f32,
  txAglM: f32,
  freqMHz: f32,
  eirpBaseDbm: f32,    // per-resource-element EIRP: txPowerDbm - feederLossDb + peakGainDbi - 10log10(12*N_RB)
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
  let inv2kRe = 1.0 / (2.0 * max(params.kFactor, 0.25) * R_EARTH_M);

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
    let lambdaM = C_LIGHT / (max(sec.freqMHz, 1.0) * 1e6);
    let fsplDb = 20.0 * log10f((4.0 * PI * distM) / lambdaM);

    // Base propagation model
    var baseLoss = fsplDb;
    if (params.modelId == 1u) {
      let f = clamp(sec.freqMHz, 150.0, 2000.0);
      let logF = log10f(f);
      let hb = clamp(sec.txAglM, 10.0, 200.0);
      let hm = clamp(params.rxHeightAglM, 1.0, 10.0);
      let aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      let logHb = log10f(hb);
      let lUrban = 69.55 + 26.16 * logF - 13.82 * logHb - aHm + (44.9 - 6.55 * logHb) * log10f(max(distKm, 0.1));
      let lOpen = lUrban - 4.78 * logF * logF + 18.33 * logF - 40.94;
      baseLoss = max(fsplDb, lOpen);
    } else if (params.modelId == 2u) {
      let f = clamp(sec.freqMHz, 500.0, 3800.0);
      let logF = log10f(f);
      let hb = clamp(sec.txAglM, 10.0, 200.0);
      let hm = clamp(params.rxHeightAglM, 1.0, 10.0);
      let aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
      let logHb = log10f(hb);
      let lCost = 46.3 + 33.9 * logF - 13.82 * logHb - aHm + (44.9 - 6.55 * logHb) * log10f(max(distKm, 0.1)) - 8.0;
      baseLoss = max(fsplDb, lCost);
    } else if (params.modelId == 3u) {
      if (isOverWater) {
        let htSea = max(sec.txAmslM - rxGroundM, 1.0);
        let hrSea = max(params.rxHeightAglM, 1.0);
        baseLoss = max(fsplDb, 40.0 * log10f(distM) - 20.0 * log10f(htSea) - 20.0 * log10f(hrSea));
      } else {
        let f = clamp(sec.freqMHz, 150.0, 3800.0);
        let logF = log10f(f);
        let hb = clamp(sec.txAmslM - rxGroundM, 10.0, 200.0);
        let hm = clamp(params.rxHeightAglM, 1.0, 10.0);
        let aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
        let logHb = log10f(hb);
        let distTerm = (44.9 - 6.55 * logHb) * log10f(max(distKm, 0.1));
        var urban = 46.3 + 33.9 * logF - 13.82 * logHb - aHm + distTerm;
        if (f <= 1500.0) {
          urban = 69.55 + 26.16 * logF - 13.82 * logHb - aHm + distTerm;
        }
        let openAreaLoss = urban - 4.78 * logF * logF + 18.33 * logF - 40.94;
        baseLoss = max(fsplDb, openAreaLoss);
      }
    }

    // Rain fade (ITU-R P.530)
    var rainLoss: f32 = 0.0;
    if (sec.gammaR > 0.0) {
      let rFactor = 1.0 / (1.0 + distKm / max(sec.rainD0, 4.0));
      rainLoss = sec.gammaR * distKm * rFactor;
    }

    // Coconut canopy foliage vs over-water bonus
    var clutterLoss: f32 = 0.0;
    if (isOverWater) {
      clutterLoss = select(0.0, -1.5, params.overWaterBonus == 1u);
    } else {
      let freqScale = pow(max(sec.freqMHz, 400.0) / 700.0, 0.38);
      if (params.foliageLevel == 0u) {
        clutterLoss = 2.2 * freqScale;
      } else if (params.foliageLevel == 1u) {
        clutterLoss = 7.0 * freqScale;
      } else {
        clutterLoss = 13.0 * freqScale;
      }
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

    // Exact diffraction-free upper bound early-out (0.000 dB error)
    let rsrpNoDiff = sec.eirpBaseDbm - patternAtten - (baseLoss + rainLoss + clutterLoss);
    if (params.combineMode == 0u && rsrpNoDiff <= bestRsrp) {
      continue;
    }
    if (params.combineMode == 1u && rsrpNoDiff <= -155.0) {
      continue;
    }

    // Deygout terrain diffraction (matches calcTerrainDiffractionDb), ~1 sample per 50 m
    var diffLoss: f32 = 0.0;
    if (params.diffractionEnabled == 1u && distM > 120.0) {
      let steps: u32 = u32(clamp(ceil(distM / 50.0), 16.0, 160.0));
      let invSteps = 1.0 / f32(steps);
      let txGx = (sec.lng - params.demMinLng) * demScaleX;
      let txGy = (params.demMaxLat - sec.lat) * demScaleY;
      let dGx = rxGx - txGx;
      let dGy = rxGy - txGy;
      let twoDistOverLambda = (2.0 * distM) / lambdaM;
      let dh = rxAmslM - sec.txAmslM;

      var maxV: f32 = -10.0;
      var domIdx: u32 = 0u;
      var domH: f32 = 0.0;
      for (var i: u32 = 1u; i < steps; i = i + 1u) {
        let frac = f32(i) * invSteps;
        let hTerrain = sampleDemGrid(txGx + dGx * frac, txGy + dGy * frac);
        let d1 = frac * distM;
        let d2 = distM - d1;
        let bulge = (d1 * d2) * inv2kRe;
        let losH = sec.txAmslM + dh * frac;
        let vParam = ((hTerrain + bulge) - losH) * sqrt(twoDistOverLambda / (d1 * d2));
        if (vParam > maxV) {
          maxV = vParam;
          domIdx = i;
          domH = hTerrain;
        }
      }
      if (maxV > -0.78) {
        diffLoss = calcKnifeEdgeLoss(maxV);
        if (maxV > 0.0) {
          let domFrac = f32(domIdx) * invSteps;
          let spanL = domFrac * distM;
          let spanR = distM - spanL;
          let twoSpanLOverLambda = (2.0 * spanL) / lambdaM;
          let twoSpanROverLambda = (2.0 * spanR) / lambdaM;
          let dhL = domH - sec.txAmslM;
          let dhR = rxAmslM - domH;
          var maxL: f32 = -10.0;
          var maxR: f32 = -10.0;
          for (var i: u32 = 1u; i < steps; i = i + 1u) {
            if (i == domIdx) {
              continue;
            }
            let frac = f32(i) * invSteps;
            let hTerrain = sampleDemGrid(txGx + dGx * frac, txGy + dGy * frac);
            if (i < domIdx) {
              let d1 = frac * distM;
              let d2 = spanL - d1;
              let bulge = (d1 * d2) * inv2kRe;
              let losH = sec.txAmslM + dhL * (d1 / spanL);
              maxL = max(maxL, ((hTerrain + bulge) - losH) * sqrt(twoSpanLOverLambda / (d1 * d2)));
            } else {
              let d1 = (frac - domFrac) * distM;
              let d2 = spanR - d1;
              let bulge = (d1 * d2) * inv2kRe;
              let losH = domH + dhR * (d1 / spanR);
              maxR = max(maxR, ((hTerrain + bulge) - losH) * sqrt(twoSpanROverLambda / (d1 * d2)));
            }
          }
          diffLoss = diffLoss + 0.5 * calcKnifeEdgeLoss(maxL) + 0.5 * calcKnifeEdgeLoss(maxR);
        }
        diffLoss = min(diffLoss, 48.0);
      }
    }

    let rsrp = rsrpNoDiff - diffLoss;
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
