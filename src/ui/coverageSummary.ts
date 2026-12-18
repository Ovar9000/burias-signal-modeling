import type { BarangayCoverageScore } from '../types/rf';

const usable = (s: BarangayCoverageScore | undefined) => (s ? s.strongPct + s.usablePct : 0);

/** Share of people in San Pascual with usable (OK or Strong) signal, today and with the new towers. */
export function coverageSummary(after: BarangayCoverageScore[], before: BarangayCoverageScore[]) {
  const beforeById = new Map(before.map((s) => [s.barangay.id, s]));
  const rows = after.map((a) => {
    const was = usable(beforeById.get(a.barangay.id));
    const now = usable(a);
    return { barangay: a.barangay, before: was, after: now, gain: now - was };
  });
  let people = 0;
  let coveredAfter = 0;
  let coveredBefore = 0;
  for (const r of rows) {
    if (r.barangay.municipality !== 'San Pascual') continue;
    people += r.barangay.populationEst;
    coveredAfter += (r.barangay.populationEst * r.after) / 100;
    coveredBefore += (r.barangay.populationEst * r.before) / 100;
  }
  const pct = (n: number) => (people > 0 ? Math.round((n / people) * 100) : 0);
  return {
    rows,
    after: pct(coveredAfter),
    before: pct(coveredBefore),
    improved: rows.filter((r) => r.gain > 0).length,
  };
}
