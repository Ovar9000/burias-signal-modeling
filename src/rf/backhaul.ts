import { DEFAULT_K_FACTOR, THERMAL_NOISE_DBM_PER_HZ } from './constants';
import {
  calcEarthBulgeM,
  calcFirstFresnelRadiusM,
  calcFsplDb,
  calcKnifeEdgeParameterV,
  calcRainFadeDb,
  calcTerrainDiffractionDb,
  getRainRateFromCondition,
  haversineDistanceM,
  initialBearingDeg,
} from './propagation';
import type {
  BackhaulEndpoint,
  BackhaulLinkAnalysis,
  PathProfileSample,
  RainConditionId,
} from '../types/rf';

export type ElevationSampler = (lng: number, lat: number) => number;

/** Ground this close to either dish is the site itself, not an obstacle on the path. */
const SITE_CLEARING_M = 120;

/**
 * Terrain samples along a microwave path: one about every 50 m, matching the elevation grid.
 * A fixed count is not safe here. 96 samples over 35 km is one every 370 m, which steps right
 * over ridge tops and reports blocked paths as usable.
 */
export function backhaulSampleCount(distanceM: number): number {
  return Math.max(64, Math.min(1400, Math.ceil(distanceM / 50) + 1));
}

/** Gain of a parabolic dish at 55% efficiency: 17.8 + 20 log10(D) + 20 log10(f). */
export function calcDishGainDbi(diameterM: number, frequencyGHz: number): number {
  return 17.8 + 20 * Math.log10(Math.max(diameterM, 0.1)) + 20 * Math.log10(Math.max(frequencyGHz, 0.5));
}

/**
 * Share of the worst month the link stays above threshold, from multipath fading only
 * (Vigants-Barnett: U = 6e-7 * C * f * d^3 * 10^(-A/10)). C runs from 1 over average land to 4
 * over warm sea, where the layered evening air bends the beam most. Power cuts are not included.
 */
export function calcLinkAvailabilityPct(
  distanceKm: number,
  frequencyGHz: number,
  fadeMarginDb: number,
  seaShare: number
): number {
  if (fadeMarginDb <= 0) return 0;
  const c = 1 + 3 * Math.max(0, Math.min(1, seaShare));
  const outage = 6e-7 * c * frequencyGHz * distanceKm ** 3 * Math.pow(10, -fadeMarginDb / 10);
  return 100 * (1 - Math.min(1, outage));
}

/**
 * Evaluate a Point-to-Point microwave link (or single hop of a multi-hop relay)
 * across terrain + curved Earth (k-factor) + First Fresnel Zone (F1 & 60% F1).
 */
export function analyzeBackhaulLink(params: {
  donor: BackhaulEndpoint;
  receiver: BackhaulEndpoint;
  frequencyGHz: number;
  bandwidthMHz: number;
  kFactor?: number;
  rainCondition: RainConditionId;
  customRainRateMmHr?: number;
  sampleElevation: ElevationSampler;
  numSamples?: number;
}): BackhaulLinkAnalysis {
  const {
    donor,
    receiver,
    frequencyGHz,
    bandwidthMHz,
    kFactor = DEFAULT_K_FACTOR,
    rainCondition,
    customRainRateMmHr,
    sampleElevation,
  } = params;

  const freqMHz = frequencyGHz * 1000;
  const totalDistM = Math.max(
    haversineDistanceM(donor.lng, donor.lat, receiver.lng, receiver.lat),
    50
  );
  const numSamples = params.numSamples ?? backhaulSampleCount(totalDistM);
  const siteClearingM = Math.min(SITE_CLEARING_M, totalDistM * 0.1);
  const distanceKm = totalDistM / 1000;
  const bearingDeg = initialBearingDeg(donor.lng, donor.lat, receiver.lng, receiver.lat);

  const donorGround = sampleElevation(donor.lng, donor.lat);
  const rxGround = sampleElevation(receiver.lng, receiver.lat);
  const txAmsl = donorGround + donor.dishHeightAglM;
  const rxAmsl = rxGround + receiver.dishHeightAglM;

  const terrainHeights: number[] = [];
  const samples: PathProfileSample[] = [];

  let minClearanceRatio = Infinity;
  let maxBulgeM = 0;
  let midFresnelM = 0;
  let midFresnel60M = 0;
  let worstObstructionKm = distanceKm / 2;
  let worstObstructionDeficitM = 0;
  let extraDonorHeightNeeded = 0;
  let extraReceiverHeightNeeded = 0;
  let seaSamples = 0;

  for (let i = 0; i < numSamples; i++) {
    const frac = i / (numSamples - 1);
    const lng = donor.lng + (receiver.lng - donor.lng) * frac;
    const lat = donor.lat + (receiver.lat - donor.lat) * frac;
    const d1M = frac * totalDistM;
    const d2M = totalDistM - d1M;

    const terrainAmslM = sampleElevation(lng, lat);
    terrainHeights.push(terrainAmslM);
    if (terrainAmslM <= 0.5) seaSamples++;

    const earthBulgeM = calcEarthBulgeM(d1M, d2M, kFactor);
    const effectiveTerrainM = terrainAmslM + earthBulgeM;
    const losHeightM = txAmsl + (rxAmsl - txAmsl) * frac;
    const fresnelRadiusM = calcFirstFresnelRadiusM(d1M, d2M, freqMHz);
    const fresnel60RadiusM = 0.6 * fresnelRadiusM;

    const fresnelLowerM = losHeightM - fresnelRadiusM;
    const fresnelUpperM = losHeightM + fresnelRadiusM;
    const fresnel60LowerM = losHeightM - fresnel60RadiusM;

    const clearanceM = losHeightM - effectiveTerrainM;
    const clearanceRatio =
      fresnelRadiusM > 0.01 ? clearanceM / fresnelRadiusM : 99;
    const obstructionM = effectiveTerrainM - losHeightM;
    const v =
      i === 0 || i === numSamples - 1
        ? -10
        : calcKnifeEdgeParameterV(obstructionM, d1M, d2M, freqMHz);

    if (earthBulgeM > maxBulgeM) maxBulgeM = earthBulgeM;
    if (i === Math.floor((numSamples - 1) / 2)) {
      midFresnelM = fresnelRadiusM;
      midFresnel60M = fresnel60RadiusM;
    }

    if (d1M > siteClearingM && d2M > siteClearingM) {
      if (clearanceRatio < minClearanceRatio) {
        minClearanceRatio = clearanceRatio;
      }
      // Deficit relative to 60% F1 lower envelope
      const deficit60 = effectiveTerrainM - fresnel60LowerM;
      if (deficit60 > worstObstructionDeficitM) {
        worstObstructionDeficitM = deficit60;
        worstObstructionKm = d1M / 1000;
      }
      if (deficit60 > 0) {
        // Solve (1 - f) * dH1 + f * dH2 = deficit60 with proximity-weighted minimum norm
        const denom = (1 - frac) * (1 - frac) + frac * frac;
        extraDonorHeightNeeded = Math.max(
          extraDonorHeightNeeded,
          (deficit60 * (1 - frac)) / denom
        );
        extraReceiverHeightNeeded = Math.max(
          extraReceiverHeightNeeded,
          (deficit60 * frac) / denom
        );
      }
    }

    samples.push({
      distanceKm: d1M / 1000,
      d1M,
      d2M,
      lng,
      lat,
      terrainAmslM,
      earthBulgeM,
      effectiveTerrainM,
      losHeightM,
      fresnelRadiusM,
      fresnel60RadiusM,
      fresnelLowerM,
      fresnelUpperM,
      fresnel60LowerM,
      clearanceRatio,
      diffractionParameterV: v,
    });
  }

  if (!Number.isFinite(minClearanceRatio)) minClearanceRatio = 2;

  const fsplDb = calcFsplDb(totalDistM, freqMHz);
  const diff = calcTerrainDiffractionDb(
    terrainHeights,
    txAmsl,
    rxAmsl,
    totalDistM,
    freqMHz,
    kFactor
  );
  const rainRate = getRainRateFromCondition(rainCondition, customRainRateMmHr);
  const rainFadeDb = calcRainFadeDb(distanceKm, freqMHz, rainRate);
  const totalPathLossDb = fsplDb + diff.lossDb + rainFadeDb;

  const eirpDbm = donor.txPowerDbm + donor.dishGainDbi - donor.cableLossDb;
  const receivedSignalDbm =
    eirpDbm - totalPathLossDb + receiver.dishGainDbi - receiver.cableLossDb;

  // Receiver thermal noise + 5 dB NF + 10 dB minimum QPSK SNR threshold
  const noiseFloorDbm =
    THERMAL_NOISE_DBM_PER_HZ + 10 * Math.log10(Math.max(bandwidthMHz, 5) * 1e6) + 5;
  const minUsableRslDbm = noiseFloorDbm + 10;
  const fadeMarginDb = receivedSignalDbm - minUsableRslDbm;

  const status: 'clear' | 'marginal' | 'blocked' =
    minClearanceRatio >= 0.6 && fadeMarginDb >= 10
      ? 'clear'
      : minClearanceRatio >= 0 && fadeMarginDb >= 0
      ? 'marginal'
      : 'blocked';

  // Estimate adaptive modulation throughput from SNR margin (2x2 XPIC/MIMO microwave)
  const snrDb = receivedSignalDbm - noiseFloorDbm;
  let spectralEffLow = 0;
  let spectralEffHigh = 0;
  let modulationSummary = 'No Link (Blocked / Below Threshold)';

  if (snrDb >= 36) {
    spectralEffLow = 10.5;
    spectralEffHigh = 13.5;
    modulationSummary = '1024-QAM (2×2 MIMO)';
  } else if (snrDb >= 30) {
    spectralEffLow = 8.0;
    spectralEffHigh = 10.5;
    modulationSummary = '256-QAM (2×2 MIMO)';
  } else if (snrDb >= 24) {
    spectralEffLow = 5.5;
    spectralEffHigh = 8.0;
    modulationSummary = '64-QAM (2×2 MIMO)';
  } else if (snrDb >= 18) {
    spectralEffLow = 3.2;
    spectralEffHigh = 5.2;
    modulationSummary = '16-QAM (Adaptive)';
  } else if (snrDb >= 11) {
    spectralEffLow = 1.4;
    spectralEffHigh = 2.8;
    modulationSummary = 'QPSK (High Resilience)';
  }

  const estimatedThroughputMbps: [number, number] = [
    Math.round(bandwidthMHz * spectralEffLow),
    Math.round(bandwidthMHz * spectralEffHigh),
  ];

  // Recommend minimum tower heights AGL (capped to practical 15..90 m; flag hilltop CPE if > 70 m)
  const rawDonorRec = donor.dishHeightAglM + Math.ceil(extraDonorHeightNeeded);
  const rawRxRec = receiver.dishHeightAglM + Math.ceil(extraReceiverHeightNeeded);
  const needsHilltopCpe = worstObstructionDeficitM > 25 || rawRxRec > 70;

  return {
    distanceKm,
    bearingDeg,
    fsplDb,
    diffractionLossDb: diff.lossDb,
    rainFadeDb,
    totalPathLossDb,
    eirpDbm,
    receivedSignalDbm,
    fadeMarginDb,
    minClearanceRatio,
    status,
    maxBulgeM,
    midFresnelM,
    midFresnel60M,
    worstObstructionKm,
    worstObstructionDeficitM,
    recommendedDonorAglM: Math.max(15, Math.min(90, rawDonorRec)),
    recommendedReceiverAglM: Math.max(15, Math.min(90, rawRxRec)),
    needsHilltopCpe,
    seaShare: seaSamples / numSamples,
    availabilityPct: calcLinkAvailabilityPct(
      distanceKm,
      frequencyGHz,
      fadeMarginDb,
      seaSamples / numSamples
    ),
    estimatedThroughputMbps,
    modulationSummary,
    samples,
  };
}

export interface BackhaulTradeoffOption {
  option: string;
  latencyMs: string;
  throughput: string;
  capexPhp: string;
  opexPhpMonth: string;
  typhoonResilience: string;
  bestUseCase: string;
}

export const BACKHAUL_TRADEOFF_MATRIX: BackhaulTradeoffOption[] = [
  {
    option: 'PtP Licensed 6 GHz Microwave (Balatan ↔ Burias)',
    latencyMs: '2 – 6 ms',
    throughput: '300 – 800 Mbps (2×2 XPIC)',
    capexPhp: '₱1.8M – ₱3.5M (dishes + masts)',
    opexPhpMonth: '₱25k – ₱55k (NTC fee + solar/power)',
    typhoonResilience: 'High (6 GHz resists heavy rain; needs wind-rated 220 kph mast)',
    bestUseCase: 'Primary municipal backbone across Burias Pass (~35 km) when ridge LOS is clear.',
  },
  {
    option: 'Multi-Hop Burias Central Ridge Repeater',
    latencyMs: '5 – 12 ms',
    throughput: '150 – 500 Mbps',
    capexPhp: '₱2.8M – ₱5.2M (+solar ridge node)',
    opexPhpMonth: '₱40k – ₱85k (ridge maintenance)',
    typhoonResilience: 'Medium-High (requires off-grid LiFePO4 solar + typhoon bracing)',
    bestUseCase: 'Serving coastal barangays (San Rafael, Mabini, Malaking Ilog) trapped behind hills.',
  },
  {
    option: 'LEO Satellite (Starlink Business / Community Gateway)',
    latencyMs: '35 – 65 ms',
    throughput: '100 – 250 Mbps (shared)',
    capexPhp: '₱180k – ₱450k (rapid 1-day install)',
    opexPhpMonth: '₱22k – ₱65k (recurring bandwidth)',
    typhoonResilience: 'Moderate (heavy tropical rain fade on Ku/Ka band; fast stow/redeploy)',
    bestUseCase: 'Immediate LGU / RHU / school deployment or emergency backup when LOS is blocked.',
  },
  {
    option: 'Submarine Fiber Optic Spur (Burias Pass)',
    latencyMs: '1 – 3 ms',
    throughput: '10+ Gbps (scalable)',
    capexPhp: '₱120M – ₱350M+ (18–36 mo lead)',
    opexPhpMonth: '₱150k+ (landing station & SLA)',
    typhoonResilience: 'Very High (immune to wind/rain; vulnerable only to vessel anchor drags)',
    bestUseCase: 'Long-term provincial / DICT National Broadband Program trunk investment.',
  },
];
