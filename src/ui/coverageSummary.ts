import type { BarangayCoverageScore, PopulationServed } from '../types/rf';

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);
const usable = (s: BarangayCoverageScore | undefined) => (s ? pct(s.usablePeople, s.people) : 0);

/** Share of people in San Pascual with usable (OK or Strong) signal, today and with the new towers. */
export function coverageSummary({ scoresAfter, scoresBefore }: PopulationServed) {
  const beforeById = new Map(scoresBefore.map((s) => [s.barangay.id, s]));
  const rows = scoresAfter.map((a) => {
    const was = usable(beforeById.get(a.barangay.id));
    const now = usable(a);
    return { barangay: a.barangay, before: was, after: now, gain: now - was };
  });
  const total = (scores: BarangayCoverageScore[], key: 'people' | 'usablePeople') =>
    scores.reduce((n, s) => (s.barangay.municipality === 'San Pascual' ? n + s[key] : n), 0);
  const people = total(scoresAfter, 'people');
  const peopleAfter = total(scoresAfter, 'usablePeople');
  const peopleBefore = total(scoresBefore, 'usablePeople');
  return {
    rows,
    after: pct(peopleAfter, people),
    before: pct(peopleBefore, people),
    peopleGained: peopleAfter - peopleBefore,
    improved: rows.filter((r) => r.gain > 0).length,
  };
}
