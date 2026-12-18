import type { BarangayInfo } from '../types/rf';
import population from './burias-population.json';

/**
 * All 44 barangays of San Pascual and Claveria with their 2020 census counts, and where in each
 * barangay people live. Built by scripts/build_population.py, which lists the sources.
 */
export const BURIAS_BARANGAYS = population.barangays as BarangayInfo[];

/** Small islands worth a label. The census counts anyone there under their barangay. */
export const BURIAS_ISLANDS: Pick<BarangayInfo, 'id' | 'name' | 'lng' | 'lat'>[] = [
  { id: 'sombrero-island', name: 'Sombrero Island', lng: 122.8455, lat: 13.1435 },
  { id: 'animasola-island', name: 'Animasola Island', lng: 123.0467, lat: 13.22 },
];

/** People living in a ~90 m cell, and the index of its barangay in BURIAS_BARANGAYS. */
export interface PopulationCell {
  lng: number;
  lat: number;
  barangay: number;
  people: number;
}

/** Cells are stored as flat [column, row, barangay, people] groups to keep the file small. */
export function decodePopulationCells(doc: {
  origin: number[];
  cellDeg: number;
  cells: number[];
}): PopulationCell[] {
  const [west, north] = doc.origin;
  const out: PopulationCell[] = [];
  for (let i = 0; i < doc.cells.length; i += 4) {
    out.push({
      lng: west + (doc.cells[i] + 0.5) * doc.cellDeg,
      lat: north - (doc.cells[i + 1] + 0.5) * doc.cellDeg,
      barangay: doc.cells[i + 2],
      people: doc.cells[i + 3],
    });
  }
  return out;
}

export const POPULATION_CELLS = decodePopulationCells(population);
