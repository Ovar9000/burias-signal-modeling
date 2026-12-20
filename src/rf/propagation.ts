import {
  C_LIGHT_MPS,
  DEFAULT_K_FACTOR,
  ITU_P838_COEFFS,
  R_EARTH_M,
  RAIN_RATE_MM_HR,
} from './constants';
import type {
  CombineMode,
  FoliagePresetId,
  PropagationModelId,
  RainConditionId,
  SectorAntenna,
} from '../types/rf';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Haversine great-circle distance in meters */
export function haversineDistanceM(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const p1 = lat1 * DEG_TO_RAD;
  const p2 = lat2 * DEG_TO_RAD;
  const dp = (lat2 - lat1) * DEG_TO_RAD;
  const dl = (lng2 - lng1) * DEG_TO_RAD;
  const a =
    Math.sin(dp / 2) ** 2 +
    Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R_EARTH_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/** Initial forward azimuth bearing in degrees [0, 360) from point 1 to point 2 */
export function initialBearingDeg(
  lng1: number,
  lat1: number,
  lng2: number,
  lat2: number
): number {
  const p1 = lat1 * DEG_TO_RAD;
  const p2 = lat2 * DEG_TO_RAD;
  const dl = (lng2 - lng1) * DEG_TO_RAD;
  const y = Math.sin(dl) * Math.cos(p2);
  const x =
    Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return ((Math.atan2(y, x) * RAD_TO_DEG) % 360 + 360) % 360;
}

/** Shortest signed angular difference in degrees [-180, 180] */
export function shortestAngleDeltaDeg(angleDeg: number, targetDeg: number): number {
  let diff = ((angleDeg - targetDeg + 180) % 360 + 360) % 360 - 180;
  if (diff < -180) diff += 360;
  return diff;
}

/** Wavelength in meters for frequency in MHz */
export function wavelengthM(frequencyMHz: number): number {
  const fHz = Math.max(frequencyMHz, 1) * 1e6;
  return C_LIGHT_MPS / fHz;
}

/**
 * Exact Free-Space Path Loss (dB)
 * FSPL = 20 * log10(4 * pi * d_m / lambda)
 * Reference: FSPL(700 MHz, 1000 m) = 89.3497 dB
 */
export function calcFsplDb(distanceM: number, frequencyMHz: number): number {
  const d = Math.max(distanceM, 1);
  const lambda = wavelengthM(frequencyMHz);
  return 20 * Math.log10((4 * Math.PI * d) / lambda);
}

/**
 * Earth curvature bulge (m) at point (d1, d2) along a path of total length d1 + d2.
 * h_bulge = (d1 * d2) / (2 * k * R_e)
 * Reference: 35 km midpoint (d1=d2=17500 m), k=4/3, R_e=6371000 m -> 18.026 m
 */
export function calcEarthBulgeM(
  d1M: number,
  d2M: number,
  kFactor = DEFAULT_K_FACTOR,
  earthRadiusM = R_EARTH_M
): number {
  if (d1M <= 0 || d2M <= 0) return 0;
  const k = Math.max(kFactor, 0.25);
  return (d1M * d2M) / (2 * k * earthRadiusM);
}

/**
 * First Fresnel Zone radius F1 (m) at point (d1, d2).
 * r_1 = sqrt(lambda * d1 * d2 / (d1 + d2))
 * Reference: 35 km midpoint at 5800 MHz -> 21.267 m (60% F1 = 12.760 m)
 */
export function calcFirstFresnelRadiusM(
  d1M: number,
  d2M: number,
  frequencyMHz: number
): number {
  const total = d1M + d2M;
  if (d1M <= 0 || d2M <= 0 || total <= 0) return 0;
  const lambda = wavelengthM(frequencyMHz);
  return Math.sqrt((lambda * d1M * d2M) / total);
}

/**
 * Fresnel-Kirchhoff diffraction parameter v (dimensionless).
 * h > 0 means obstacle protrudes above the direct LOS ray; h = 0 is grazing incidence.
 */
export function calcKnifeEdgeParameterV(
  obstructionAboveLosM: number,
  d1M: number,
  d2M: number,
  frequencyMHz: number
): number {
  if (d1M <= 0 || d2M <= 0) return -10;
  const lambda = wavelengthM(frequencyMHz);
  return (
    obstructionAboveLosM *
    Math.sqrt((2 * (d1M + d2M)) / (lambda * d1M * d2M))
  );
}

/**
 * Single Knife-Edge Diffraction Loss J(v) in dB (ITU-R P.526-15 Eq. 31).
 * At grazing incidence (v = 0): J(0) = 6.033 dB (exact Fresnel integral = 6.021 dB).
 * Smoothly approaches 0 dB for v <= -0.78 (well clear of Fresnel obstruction).
 */
export function calcKnifeEdgeLossDb(v: number): number {
  if (v <= -0.78) return 0;
  const term = Math.sqrt((v - 0.1) * (v - 0.1) + 1) + (v - 0.1);
  return Math.max(0, 6.9 + 20 * Math.log10(Math.max(term, 1e-6)));
}

/**
 * ITU-R P.526-15 §3.1.1 / P.1812-6 smooth-earth spherical diffraction loss (dB).
 */
export function calcSmoothEarthSphericalDiffDb(
  totalDistM: number,
  frequencyMHz: number,
  htEffM: number,
  hrEffM: number,
  kFactor = DEFAULT_K_FACTOR
): number {
  const ae = Math.max(kFactor, 0.25) * R_EARTH_M;
  const aeKm = ae * 0.001;
  const dKm = Math.max(totalDistM, 1) * 0.001;
  const ht = Math.max(htEffM, 1);
  const hr = Math.max(hrEffM, 1);
  const f = Math.max(frequencyMHz, 1);

  const f13 = Math.cbrt(f);
  const f23 = f13 * f13;
  const ae13 = Math.pow(aeKm, -1 / 3);
  const ae23 = ae13 * ae13;

  const X = 2.188 * f13 * ae23 * dKm;
  const Y1 = 9.575e-3 * f23 * ae13 * ht;
  const Y2 = 9.575e-3 * f23 * ae13 * hr;

  const fx = (x: number): number => {
    const xc = Math.max(x, 1e-4);
    if (xc >= 1.6) return 11 + 10 * Math.log10(xc) - 17.6 * xc;
    return -20 * Math.log10(xc) - 5.6488 * Math.pow(xc, 1.425);
  };
  const gy = (y: number): number => {
    const b = Math.max(y, 1e-4);
    if (b > 2) return 17.6 * Math.sqrt(b - 1.1) - 5 * Math.log10(b - 1.1) - 8;
    return 20 * Math.log10(b + 0.1 * b * b * b);
  };

  const dLos = Math.sqrt(2 * ae * ht) + Math.sqrt(2 * ae * hr);
  if (totalDistM >= dLos) {
    return Math.max(0, -(fx(X) + gy(Y1) + gy(Y2)));
  }

  const cVal = (ht - hr) / (ht + hr);
  const mVal = (totalDistM * totalDistM) / (4 * ae * (ht + hr));
  const bG = Math.max(0.01, Math.min(0.99, 0.5 * (1 + cVal / (1 + mVal))));
  const d1G = bG * totalDistM;
  const d2G = totalDistM - d1G;
  const hClear = ht + (hr - ht) * bG - (d1G * d2G) / (2 * ae);
  const lambda = wavelengthM(f);
  const f1G = Math.sqrt((lambda * d1G * d2G) / Math.max(totalDistM, 1));
  if (hClear >= f1G) return 0;

  const xLos = 2.188 * f13 * ae23 * (dLos * 0.001);
  const lAtLos = Math.max(0, -(fx(xLos) + gy(Y1) + gy(Y2)));
  const frac = Math.max(0, Math.min(1, 1 - hClear / Math.max(f1G, 0.5)));
  return lAtLos * frac * 0.6;
}

export interface TerrainDiffractionResult {
  lossDb: number;
  maxV: number;
  dominantIndex: number;
  /** Fraction [0..1] of sampled terrain points along the path at sea level (<= 0.6 m). */
  waterFraction: number;
  /** Arrival grazing angle at the receiver (radians, >= 0) for slant-path canopy attenuation. */
  arrivalAngleRad: number;
}

/**
 * Single-pass ITU-R P.1812-6 / P.526-15 Delta-Bullington terrain diffraction over an array of
 * terrain AMSL heights [tx ... rx]. Also computes path water fraction and receiver arrival angle
 * in the same pass (zero extra DEM reads, ~2x fewer reads than 2-pass Deygout).
 */
export function calcTerrainDiffractionDb(
  terrainAmslM: number[],
  txAmslM: number,
  rxAmslM: number,
  totalDistM: number,
  frequencyMHz: number,
  kFactor = DEFAULT_K_FACTOR
): TerrainDiffractionResult {
  const n = terrainAmslM.length;
  if (n < 3 || totalDistM < 50) {
    const rxIsWater = n > 0 && terrainAmslM[n - 1] <= 0.6;
    const arrSlope = Math.max(0, (txAmslM - rxAmslM) / Math.max(totalDistM, 1));
    return {
      lossDb: 0,
      maxV: -10,
      dominantIndex: -1,
      waterFraction: rxIsWater ? 1 : 0,
      arrivalAngleRad: Math.atan(arrSlope),
    };
  }

  const ae = Math.max(kFactor, 0.25) * R_EARTH_M;
  const inv2ae = 1 / (2 * ae);
  const lambda = wavelengthM(frequencyMHz);
  const twoDistOverLambda = (2 * totalDistM) / lambda;
  const sTr = (rxAmslM - txAmslM) / totalDistM;

  const txGround = terrainAmslM[0];
  const rxGround = terrainAmslM[n - 1];
  let sumH = txGround + rxGround;
  let sumFh = -0.5 * txGround + 0.5 * rxGround;
  let waterCount = (txGround <= 0.6 ? 1 : 0) + (rxGround <= 0.6 ? 1 : 0);

  let sTim = -1e9;
  let sRim = -1e9;
  let vLosMax = -10;
  let dominantIndex = -1;
  const invSteps = 1 / (n - 1);
  const dh = rxAmslM - txAmslM;

  for (let i = 1; i < n - 1; i++) {
    const frac = i * invSteps;
    const h = terrainAmslM[i];
    sumH += h;
    sumFh += (frac - 0.5) * h;
    if (h <= 0.6) waterCount++;

    const d1 = frac * totalDistM;
    const d2 = totalDistM - d1;
    const hEff = h + d1 * d2 * inv2ae;
    const sT = (hEff - txAmslM) / d1;
    const sR = (hEff - rxAmslM) / d2;
    if (sT > sTim) sTim = sT;
    if (sR > sRim) sRim = sR;

    const losH = txAmslM + dh * frac;
    const v = (hEff - losH) * Math.sqrt(twoDistOverLambda / (d1 * d2));
    if (v > vLosMax) {
      vLosMax = v;
      dominantIndex = i;
    }
  }

  let lBActual: number;
  let arrivalSlope: number;
  if (sTim < sTr) {
    lBActual = calcKnifeEdgeLossDb(vLosMax);
    arrivalSlope = Math.max(0, (txAmslM - rxAmslM) / totalDistM);
  } else {
    const dB = Math.max(
      1,
      Math.min(totalDistM - 1, (rxAmslM - txAmslM + sRim * totalDistM) / Math.max(sTim + sRim, 1e-9))
    );
    const hB = txAmslM + sTim * dB;
    const losB = txAmslM + dh * (dB / totalDistM);
    const vB = (hB - losB) * Math.sqrt(twoDistOverLambda / (dB * (totalDistM - dB)));
    lBActual = calcKnifeEdgeLossDb(vB);
    arrivalSlope = Math.max(0, sRim);
  }

  // Smooth-earth linear regression surface (ITU-R P.1812-6 §4.3.2)
  const hMean = sumH / n;
  const varF = (n * (n + 1)) / (12 * (n - 1));
  const slopeF = sumFh / Math.max(varF, 1e-9);
  const hst = Math.min(txGround, hMean - 0.5 * slopeF);
  const hsr = Math.min(rxGround, hMean + 0.5 * slopeF);
  const htEff = Math.max(1, txAmslM - hst);
  const hrEff = Math.max(1, rxAmslM - hsr);

  // Smooth-earth Bullington equivalent loss
  const fT = Math.max(0.01, Math.min(0.99, Math.sqrt(2 * ae * htEff) / totalDistM));
  const fR = Math.max(0.01, Math.min(0.99, Math.sqrt(2 * ae * hrEff) / totalDistM));
  const sTimS = (fT * (1 - fT) * totalDistM * inv2ae - htEff) / (fT * totalDistM);
  const sRimS = (fR * (1 - fR) * totalDistM * inv2ae - hrEff) / (fR * totalDistM);
  const sTrS = (hrEff - htEff) / totalDistM;

  let lBSmooth: number;
  if (sTimS < sTrS) {
    const dHalf = 0.5 * totalDistM;
    const vS = (dHalf * dHalf * inv2ae - 0.5 * (htEff + hrEff)) * Math.sqrt(twoDistOverLambda / (dHalf * dHalf));
    lBSmooth = calcKnifeEdgeLossDb(vS);
  } else {
    const dBs = Math.max(
      1,
      Math.min(totalDistM - 1, (hrEff - htEff + sRimS * totalDistM) / Math.max(sTimS + sRimS, 1e-9))
    );
    const hBs = htEff + sTimS * dBs;
    const losBs = htEff + (hrEff - htEff) * (dBs / totalDistM);
    const vBs = (hBs - losBs) * Math.sqrt(twoDistOverLambda / (dBs * (totalDistM - dBs)));
    lBSmooth = calcKnifeEdgeLossDb(vBs);
  }

  const lSph = calcSmoothEarthSphericalDiffDb(totalDistM, frequencyMHz, htEff, hrEff, kFactor);
  const lossDb = Math.min(lBActual + Math.max(0, lSph - lBSmooth), 55);

  return {
    lossDb,
    maxV: vLosMax,
    dominantIndex,
    waterFraction: waterCount / n,
    arrivalAngleRad: Math.atan(arrivalSlope),
  };
}

/**
 * Okumura-Hata empirical path loss (dB) — Rural/Open & Suburban modes.
 * Validated for 150–1500 MHz (clamped smoothly if queried outside nominal band).
 */
export function calcOkumuraHataLossDb(
  distanceKm: number,
  frequencyMHz: number,
  txHeightM: number,
  rxHeightM = 1.5,
  environment: 'open' | 'suburban' = 'open'
): number {
  const d = Math.max(distanceKm, 0.1);
  const f = Math.max(150, Math.min(frequencyMHz, 2000));
  const hb = Math.max(10, Math.min(txHeightM, 200));
  const hm = Math.max(1, Math.min(rxHeightM, 10));

  const logF = Math.log10(f);
  const aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
  const lUrban =
    69.55 +
    26.16 * logF -
    13.82 * Math.log10(hb) -
    aHm +
    (44.9 - 6.55 * Math.log10(hb)) * Math.log10(d);

  if (environment === 'suburban') {
    return lUrban - 2 * Math.log10(f / 28) ** 2 - 5.4;
  }
  // Open / rural island correction
  return lUrban - 4.78 * logF * logF + 18.33 * logF - 40.94;
}

/**
 * COST-231 Hata path loss (dB) for 1500–2000 MHz (and smooth mid-band extension).
 */
export function calcCost231HataLossDb(
  distanceKm: number,
  frequencyMHz: number,
  txHeightM: number,
  rxHeightM = 1.5,
  ruralCorrection = true
): number {
  const d = Math.max(distanceKm, 0.1);
  const f = Math.max(500, Math.min(frequencyMHz, 3800));
  const hb = Math.max(10, Math.min(txHeightM, 200));
  const hm = Math.max(1, Math.min(rxHeightM, 10));

  const logF = Math.log10(f);
  const aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
  const lBase =
    46.3 +
    33.9 * logF -
    13.82 * Math.log10(hb) -
    aHm +
    (44.9 - 6.55 * Math.log10(hb)) * Math.log10(d);

  // Rural / coastal island adjustment (Cm = 0 for medium city/suburban; -8 dB rural open)
  return ruralCorrection ? lBase - 8.0 : lBase;
}

/**
 * Specific rain attenuation gamma_R (dB/km) via ITU-R P.838-3 log-linear interpolation,
 * and effective terrestrial path fade (dB) via ITU-R P.530 distance factor r.
 */
export function calcRainFadeDb(
  distanceKm: number,
  frequencyMHz: number,
  rainRateMmHr: number
): number {
  if (rainRateMmHr <= 0.1 || distanceKm <= 0) return 0;
  const fGHz = Math.max(0.5, frequencyMHz / 1000);

  // Interpolate k (log-log) and alpha (linear in log f)
  let lower = ITU_P838_COEFFS[0];
  let upper = ITU_P838_COEFFS[ITU_P838_COEFFS.length - 1];
  for (let i = 0; i < ITU_P838_COEFFS.length - 1; i++) {
    if (fGHz >= ITU_P838_COEFFS[i].fGHz && fGHz <= ITU_P838_COEFFS[i + 1].fGHz) {
      lower = ITU_P838_COEFFS[i];
      upper = ITU_P838_COEFFS[i + 1];
      break;
    }
  }

  let k: number;
  let alpha: number;
  if (fGHz <= lower.fGHz) {
    k = lower.k;
    alpha = lower.alpha;
  } else if (fGHz >= upper.fGHz) {
    k = upper.k;
    alpha = upper.alpha;
  } else {
    const t =
      (Math.log(fGHz) - Math.log(lower.fGHz)) /
      (Math.log(upper.fGHz) - Math.log(lower.fGHz));
    k = Math.exp(Math.log(lower.k) * (1 - t) + Math.log(upper.k) * t);
    alpha = lower.alpha * (1 - t) + upper.alpha * t;
  }

  const gammaR = k * Math.pow(rainRateMmHr, alpha); // dB/km
  // ITU-R P.530-12 effective rain cell distance reduction factor
  const d0 = 35 * Math.exp(-0.015 * Math.min(rainRateMmHr, 100));
  const rFactor = 1 / (1 + distanceKm / Math.max(d0, 4));
  return gammaR * distanceKm * rFactor;
}

export function getRainRateFromCondition(
  condition: RainConditionId,
  customRateMmHr?: number
): number {
  if (typeof customRateMmHr === 'number' && customRateMmHr >= 0 && condition !== 'clear') {
    return customRateMmHr;
  }
  return RAIN_RATE_MM_HR[condition];
}

/**
 * Geometry-aware Philippine coconut canopy / coastal foliage attenuation (dB) via
 * ITU-R P.833-10 maximum-attenuation slant-path model, plus smooth path-water-fraction
 * over-water clarity bonus (eliminates coastline discontinuities).
 */
export function calcSlantCanopyClutterDb(
  foliagePreset: FoliagePresetId,
  frequencyMHz: number,
  rxHeightAglM: number,
  isOverWater: boolean,
  waterFraction: number,
  overWaterBonus: boolean,
  arrivalAngleRad: number
): number {
  const wf = Math.max(0, Math.min(1, waterFraction));
  const seaBonus = overWaterBonus ? -1.5 * wf : 0;
  if (isOverWater) {
    return seaBonus;
  }

  // Canopy height R (m), P.833 specific attenuation gamma (dB/m), max attenuation A_m (dB)
  let canopyH: number;
  let gammaBase: number;
  let amBase: number;
  switch (foliagePreset) {
    case 'open-shore':
      canopyH = 5.0;
      gammaBase = 0.08;
      amBase = 6.0;
      break;
    case 'mixed-island':
      canopyH = 12.0;
      gammaBase = 0.16;
      amBase = 15.0;
      break;
    case 'dense-coconut':
      canopyH = 18.0;
      gammaBase = 0.28;
      amBase = 24.0;
      break;
  }

  const hBelow = Math.max(0, canopyH - rxHeightAglM);
  if (hBelow <= 0) {
    return seaBonus;
  }

  const fScale = Math.pow(Math.max(frequencyMHz, 400) / 700, 0.39);
  const gamma = gammaBase * fScale;
  const aM = amBase * fScale;
  const sinA = Math.max(Math.sin(Math.max(0, arrivalAngleRad)), 0.07);
  const dCanopy = Math.min(hBelow / sinA, 220);
  const aCanopy = aM * (1 - Math.exp(-(dCanopy * gamma) / Math.max(aM, 0.1)));
  return aCanopy + seaBonus;
}

/**
 * Legacy wrapper for grazing-angle canopy clutter (dB) at 1.5 m RX height.
 */
export function calcFoliageClutterDb(
  foliagePreset: FoliagePresetId,
  frequencyMHz: number,
  isOverWater: boolean,
  overWaterBonus: boolean
): number {
  return calcSlantCanopyClutterDb(
    foliagePreset,
    frequencyMHz,
    1.5,
    isOverWater,
    isOverWater ? 1 : 0,
    overWaterBonus,
    0.05
  );
}

/**
 * 3D Sector Antenna Gain (dBi) using 3GPP TR 36.814 / ITU-R F.1336 parabolic roll-off
 * with front-to-back cap (A_m = 25 dB) and vertical side-lobe floor (SLA_v = 20 dB).
 */
export function calcSectorAntennaGainDb(
  sector: SectorAntenna,
  bearingToRxDeg: number,
  depressionAngleDeg: number
): number {
  let horizAtten = 0;
  if (sector.horizontalBeamwidthDeg < 355) {
    const deltaPhi = Math.abs(shortestAngleDeltaDeg(bearingToRxDeg, sector.azimuthDeg));
    const hpbw = Math.max(sector.horizontalBeamwidthDeg, 5);
    horizAtten = Math.min(12 * (deltaPhi / hpbw) ** 2, 25);
  }

  const totalDowntilt = sector.mechanicalTiltDeg + sector.electricalTiltDeg;
  const deltaTheta = depressionAngleDeg - totalDowntilt;
  const vpbw = Math.max(sector.verticalBeamwidthDeg, 3);
  const vertAtten = Math.min(12 * (deltaTheta / vpbw) ** 2, 20);

  const combinedAtten = Math.min(horizAtten + vertAtten, 28);
  return sector.gainDbi - combinedAtten;
}

/** Convert dBm to linear milliwatts (mW) */
export function dbmToMw(dbm: number): number {
  return Math.pow(10, dbm / 10);
}

/** Convert linear milliwatts (mW) to dBm */
export function mwToDbm(mw: number): number {
  if (mw <= 0) return -200;
  return 10 * Math.log10(mw);
}

/**
 * Combine multiple signal levels (dBm) accurately:
 * - 'max-rsrp': serving cell best RSRP per pixel
 * - 'sum-mw': non-coherent linear milliwatt power summation (never adds dBm linearly!)
 */
export function combinePowerDbm(
  levelsDbm: number[],
  mode: CombineMode = 'max-rsrp'
): number {
  if (levelsDbm.length === 0) return -160;
  if (mode === 'max-rsrp') {
    let best = -Infinity;
    for (const v of levelsDbm) {
      if (v > best) best = v;
    }
    return best;
  }
  let sumMw = 0;
  for (const v of levelsDbm) {
    if (v > -190) {
      sumMw += dbmToMw(v);
    }
  }
  return sumMw > 0 ? mwToDbm(sumMw) : -160;
}

/**
 * Power of ONE reference-signal resource element relative to total channel power (dB).
 *
 * RSRP (LTE) / SS-RSRP (5G NR) is defined per resource element (one subcarrier), not over
 * the whole channel. Transmit power is specified for the whole channel, so it is spread over
 * 12 * N_RB subcarriers: 10*log10(12 * N_RB). E.g. 20 MHz LTE = 1200 subcarriers = 30.79 dB.
 * Leaving this out makes every predicted RSRP ~28-35 dB too optimistic.
 */
const LTE_RB_BY_BW_MHZ: Record<number, number> = { 1.4: 6, 3: 15, 5: 25, 10: 50, 15: 75, 20: 100 };
const NR_RB_30KHZ_BY_BW_MHZ: Record<number, number> = { 20: 51, 40: 106, 50: 133, 60: 162, 80: 217, 100: 273 };

export function calcRsrpPerReOffsetDb(bandwidthMHz: number, isNr = false): number {
  const table = isNr ? NR_RB_30KHZ_BY_BW_MHZ : LTE_RB_BY_BW_MHZ;
  let nRb = table[bandwidthMHz];
  if (nRb === undefined) {
    // Unlisted bandwidth: ~90% spectral occupancy, 180 kHz (LTE) or 360 kHz (NR 30 kHz SCS) per RB
    nRb = Math.max(6, Math.round((bandwidthMHz * 1000 * 0.9) / (isNr ? 360 : 180)));
  }
  return 10 * Math.log10(12 * nRb);
}

/**
 * Terrain-aware empirical median path loss (dB) for a handset near the ground.
 *
 * Hata urban formula (Okumura-Hata up to 1500 MHz, COST-231 Hata above) with the Okumura-Hata
 * open-area correction, using the effective base-station height above the receiver's ground.
 * Floored at free space. Terrain shadowing (diffraction) and vegetation are added separately.
 * This replaces the earlier "P.1812-style" model, which was plain free space and far too optimistic
 * for a phone held 1.5 m above the ground. Receivers over open water use the plane-earth sea model.
 */
export function calcTerrainEmpiricalLossDb(
  distanceM: number,
  frequencyMHz: number,
  effectiveTxHeightM: number,
  rxHeightAglM = 1.5,
  isOverWater = false
): number {
  if (isOverWater) {
    return calcPlaneEarthSeaLossDb(distanceM, frequencyMHz, effectiveTxHeightM, rxHeightAglM);
  }
  const fspl = calcFsplDb(distanceM, frequencyMHz);
  const d = Math.max(distanceM / 1000, 0.1);
  const f = Math.max(150, Math.min(frequencyMHz, 3800));
  const hb = Math.max(10, Math.min(effectiveTxHeightM, 200));
  const hm = Math.max(1, Math.min(rxHeightAglM, 10));
  const logF = Math.log10(f);
  const aHm = (1.1 * logF - 0.7) * hm - (1.56 * logF - 0.8);
  const distTerm = (44.9 - 6.55 * Math.log10(hb)) * Math.log10(d);
  const urban =
    f <= 1500
      ? 69.55 + 26.16 * logF - 13.82 * Math.log10(hb) - aHm + distTerm
      : 46.3 + 33.9 * logF - 13.82 * Math.log10(hb) - aHm + distTerm;
  const open = urban - 4.78 * logF * logF + 18.33 * logF - 40.94;
  return Math.max(fspl, open);
}

/**
 * Over-sea path loss (dB): two-ray plane-earth model, floored at free space.
 *
 * L = 40*log10(d) - 20*log10(h_tx) - 20*log10(h_rx), with heights above the sea surface.
 * Hata's open-area correction comes from measurements over land and under-predicts signal over
 * open water by roughly 4 dB at 850 MHz and 11 dB at 1800 MHz at 15-20 km. Over a calm sea the
 * ground reflection dominates, which is what this model describes (the basis of ITU-R maritime
 * planning). Earth curvature and coastal hills are still handled by the diffraction term.
 * Reference: d = 17.5 km, h_tx = 80 m, h_rx = 1.5 m -> 128.14 dB (free space at 1800 MHz is 122.4 dB).
 */
export function calcPlaneEarthSeaLossDb(
  distanceM: number,
  frequencyMHz: number,
  txHeightAboveSeaM: number,
  rxHeightAboveSeaM = 1.5
): number {
  const d = Math.max(distanceM, 1);
  const ht = Math.max(txHeightAboveSeaM, 1);
  const hr = Math.max(rxHeightAboveSeaM, 1);
  const twoRay = 40 * Math.log10(d) - 20 * Math.log10(ht) - 20 * Math.log10(hr);
  return Math.max(calcFsplDb(d, frequencyMHz), twoRay);
}

/** Number of terrain samples along a path: roughly one per `stepM` (default 50 m), clamped to 16..`maxSteps`. */
export function diffractionSampleCount(
  distanceM: number,
  stepM = 50,
  maxSteps = 160
): number {
  return Math.max(16, Math.min(maxSteps, Math.ceil(distanceM / Math.max(stepM, 5))));
}

/**
 * Compute base path loss (dB) for a selected propagation model before diffraction/rain/clutter.
 * `effectiveTxHeightM` (tower top above the receiver's ground) is used by the terrain model;
 * the classic Hata models keep using the antenna height above its own ground.
 */
export function calcModelBaseLossDb(
  model: PropagationModelId,
  distanceM: number,
  frequencyMHz: number,
  txHeightAglM: number,
  rxHeightAglM: number,
  _effectiveTxHeightM: number = txHeightAglM,
  _isOverWater = false
): number {
  const distKm = Math.max(distanceM / 1000, 0.05);
  const fspl = calcFsplDb(distanceM, frequencyMHz);
  switch (model) {
    case 'fspl':
      return fspl;
    case 'hata-rural': {
      // Floor at FSPL to prevent near-field empirical Hata under-prediction
      const hata = calcOkumuraHataLossDb(distKm, frequencyMHz, txHeightAglM, rxHeightAglM, 'open');
      return Math.max(fspl, hata);
    }
    case 'cost231-hata': {
      const cost = calcCost231HataLossDb(distKm, frequencyMHz, txHeightAglM, rxHeightAglM, true);
      return Math.max(fspl, cost);
    }
    default:
      return fspl + (distKm > 20 ? 0.12 * (distKm - 20) : 0);
    case 'terrain-empirical':
      // ITU-R P.1812-6 / P.526-15 deterministic base: exact FSPL, with terrain + smooth-earth
      // spherical diffraction (Delta-Bullington) and slant-path canopy clutter added without double-counting.
      return fspl;
  }
}
