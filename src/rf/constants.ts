/**
 * Fundamental SI & RF Propagation Constants
 * Traceability: docs/RF_METHODOLOGY_AND_VERIFICATION.md Section 2
 */

/** Exact SI speed of light in vacuum (m/s) */
export const C_LIGHT_MPS = 299_792_458;

/** Mean Earth radius in meters (6371 km) */
export const R_EARTH_M = 6_371_000;

/** Mean Earth radius in kilometers */
export const R_EARTH_KM = 6_371;

/** Standard atmospheric refraction k-factor (4/3 Earth model) */
export const DEFAULT_K_FACTOR = 4 / 3;

/** Exact FSPL constant for d in km and f in MHz: 20 * log10(4 * pi * 1e9 / c) = 32.44778322 dB */
export const FSPL_CONST_KM_MHZ = 20 * Math.log10((4 * Math.PI * 1e9) / C_LIGHT_MPS);

/** Boltzmann thermal noise density at 290 K (dBm/Hz) */
export const THERMAL_NOISE_DBM_PER_HZ = -174;

/** San Pascual, Masbate (Burias Island) primary geographic reference */
export const BURIAS_CENTER = {
  lng: 122.9821,
  lat: 13.1267,
} as const;

/** Rainfall rates (mm/hr) for Philippine tropical conditions */
export const RAIN_RATE_MM_HR = {
  clear: 0,
  shower: 25,
  monsoon: 65,
  typhoon: 120,
} as const;

/**
 * ITU-R P.838-3 Table 5 horizontal-polarization regression coefficients (k_H, alpha_H)
 * indexed by frequency in GHz for log-linear interpolation.
 */
export const ITU_P838_COEFFS: ReadonlyArray<{ fGHz: number; k: number; alpha: number }> = [
  { fGHz: 0.7, k: 0.000018, alpha: 0.91 },
  { fGHz: 1.0, k: 0.0000259, alpha: 0.9691 },
  { fGHz: 2.0, k: 0.0000847, alpha: 1.0664 },
  { fGHz: 3.5, k: 0.000136, alpha: 1.48 },
  { fGHz: 5.0, k: 0.0002162, alpha: 1.6969 },
  { fGHz: 6.0, k: 0.0007056, alpha: 1.59 },
  { fGHz: 8.0, k: 0.004115, alpha: 1.3905 },
  { fGHz: 11.0, k: 0.01772, alpha: 1.214 },
  { fGHz: 15.0, k: 0.04481, alpha: 1.1233 },
  { fGHz: 18.0, k: 0.07078, alpha: 1.0818 },
  { fGHz: 24.0, k: 0.1388, alpha: 1.0232 },
];

/** Conservative real-world RSRP visual tier thresholds (dBm) shared across GPU shader, legend & Barangay Scorecard */
export const RSRP_TIERS = {
  strongMin: -82, // Green: > -82 dBm (fast data / reliable indoors)
  usableMin: -100, // Yellow: -82 to -100 dBm (calls, texts, steady browsing)
  outdoorMin: -110, // Orange: -100 to -110 dBm (weak, outdoors only)
} as const;
