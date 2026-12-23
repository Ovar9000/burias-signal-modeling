import { sampleDemElevation, type DemGrid } from '../rf/demLoader';
import type { ProposedTower } from '../types/rf';
import { EXISTING_SPOTS, STANDARD_SITE } from './presets';

/**
 * Existing towers on Burias Island, used for the "Today" signal and drawn on the map: three in San Pascual, as
 * residents count them and as seen on satellite photos (see EXISTING_SPOTS), and one assumed in Claveria town.
 * The pins shown for them come from BURIAS_TOWERS in scripts/build_regional_towers.py: change both together, then
 * run scripts/build_initial_rf.ts.
 *
 * What each one carries is not public. The Globe tower is labeled as such on Google Maps. The lattice tower
 * beside it is taken to be Smart's, and gets Smart's far-reaching 850 MHz: its 1800 MHz would cover what Globe's
 * already does from 23 m away. The operator of the slim mast is not known, so it gets the standard radio.
 *
 * Radio settings are standard macro-site values (STANDARD_SITE in data/presets.ts); proposed towers default to
 * the same setup. The 850 MHz layer uses 20 W (43 dBm) and a direction-averaged 12 dBi (real panels ~15.5 dBi,
 * directions unknown). Field reports to compare with are in docs/RF_METHODOLOGY_AND_VERIFICATION.md, 3.2 and 3.7.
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
      id: 'existing-sp-globe',
      name: 'Existing Globe tower (San Pascual)',
      ...EXISTING_SPOTS.globe,
      heightAglM: 28,
      ...STANDARD_1800,
      color: '#38bdf8',
    },
    {
      id: 'existing-sp-smart',
      name: 'Existing Smart tower (San Pascual)',
      ...EXISTING_SPOTS.smart,
      heightAglM: 30,
      bandId: 'lte-b5-850',
      freqMHz: 850,
      txPowerDbm: 43,
      gainDbi: 12.0,
      vbwDeg: 12,
      color: '#34d399',
    },
    {
      id: 'existing-bolod-mast',
      name: 'Existing slim mast (Bolod junction)',
      ...EXISTING_SPOTS.mast,
      heightAglM: 25,
      ...STANDARD_1800,
      color: '#10b981',
    },
    {
      id: 'existing-claveria-pob',
      name: 'Existing Claveria Poblacion (Baseline)',
      ...EXISTING_SPOTS.claveria,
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

/** Towers standing side by side count as one site. */
export function existingSiteOf(towerId: string): { siteId: string; siteName: string } {
  if (towerId.startsWith('existing-sp-')) return { siteId: 'existing-sp', siteName: 'San Pascual town towers' };
  if (towerId === 'existing-bolod-mast') return { siteId: 'existing-bolod-mast', siteName: 'Bolod mast' };
  return { siteId: 'existing-claveria', siteName: 'Claveria town tower' };
}
