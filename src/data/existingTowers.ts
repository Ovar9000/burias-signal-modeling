import { sampleDemElevation, type DemGrid } from '../rf/demLoader';
import type { ProposedTower } from '../types/rf';
import { STANDARD_SITE } from './presets';

/**
 * Existing baseline towers on Burias Island used for the "Before (Current Existing Only)"
 * coverage benchmark AND 3D baseline tower rendering.
 * Models the 3 verified inland San Pascual Poblacion towers (Globe 4G LTE, Smart 4G LTE, Smart 3G)
 * plus Claveria Poblacion — matching mcc515_300km.geojson with zero hallucinated coastal/Laurente pins.
 *
 * Radio settings are standard macro-site values (STANDARD_SITE in data/presets.ts), since the operators'
 * exact settings are not public; proposed towers default to the same setup. The 850 MHz layer uses
 * 20 W (43 dBm) and a direction-averaged 12 dBi (real panels ~15.5 dBi, directions unknown).
 * Checked against field reports: low-data signal on the ferry out to ~16-19 km at sea (model: ~21 km),
 * and no service in Laurente, Makahoy or San Rafael (blocked by the hills).
 */
export function buildExistingBaselineTowers(dem: DemGrid): ProposedTower[] {
  const STANDARD_1800 = {
    bandId: STANDARD_SITE.bandId,
    freqMHz: STANDARD_SITE.frequencyMHz,
    txPowerDbm: STANDARD_SITE.txPowerDbm,
    gainDbi: STANDARD_SITE.antenna.gainDbi,
    vbwDeg: STANDARD_SITE.antenna.verticalBeamwidthDeg,
  };
  const sites = [
    {
      id: 'existing-sp-globe-lte',
      name: 'Existing Globe 4G LTE (Poblacion Inland)',
      lng: 122.98177,
      lat: 13.13096,
      heightAglM: 28,
      ...STANDARD_1800,
      color: '#38bdf8',
    },
    {
      id: 'existing-sp-smart-lte',
      name: 'Existing Smart 4G LTE (Poblacion Inland)',
      lng: 122.98409,
      lat: 13.12852,
      heightAglM: 30,
      ...STANDARD_1800,
      color: '#34d399',
    },
    {
      id: 'existing-sp-smart-3g',
      name: 'Existing Smart 3G (Poblacion Inland)',
      lng: 122.98101,
      lat: 13.13017,
      heightAglM: 25,
      bandId: 'lte-b5-850',
      freqMHz: 850,
      txPowerDbm: 43,
      gainDbi: 12.0,
      vbwDeg: 12,
      color: '#10b981',
    },
    {
      id: 'existing-claveria-pob',
      name: 'Existing Claveria Poblacion (Baseline)',
      lng: 123.2457,
      lat: 12.9029,
      heightAglM: 32,
      ...STANDARD_1800,
      color: '#94a3b8',
    },
  ];
  return sites.map((s) => ({
    id: s.id,
    name: s.name,
    lng: s.lng,
    lat: s.lat,
    groundElevationM: Math.round(sampleDemElevation(dem, s.lng, s.lat)),
    heightAglM: s.heightAglM,
    structureType: 'lattice',
    bandId: s.bandId,
    frequencyMHz: s.freqMHz,
    txPowerDbm: s.txPowerDbm,
    feederLossDb: STANDARD_SITE.feederLossDb,
    mimoGainDb: 0,
    rxSensitivityDbm: -110,
    fadeMarginDb: STANDARD_SITE.fadeMarginDb,
    typhoonExposureNote: '',
    sectors: [
      {
        id: `${s.id}-omni`,
        label: 'Existing Baseline',
        azimuthDeg: 0,
        horizontalBeamwidthDeg: 360,
        verticalBeamwidthDeg: s.vbwDeg,
        gainDbi: s.gainDbi,
        mechanicalTiltDeg: STANDARD_SITE.antenna.mechanicalTiltDeg,
        electricalTiltDeg: STANDARD_SITE.antenna.electricalTiltDeg,
        enabled: true,
      },
    ],
    enabled: true,
    show3DLobes: false,
    color: s.color,
  }));
}

/** Town towers standing within a few hundred meters of each other count as one site. */
export function existingSiteOf(towerId: string): { siteId: string; siteName: string } {
  return towerId.startsWith('existing-sp-')
    ? { siteId: 'existing-sp', siteName: 'San Pascual town towers' }
    : { siteId: 'existing-claveria', siteName: 'Claveria town tower' };
}
