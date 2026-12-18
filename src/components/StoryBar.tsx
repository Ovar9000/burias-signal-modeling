import { useEffect } from 'react';
import { ArrowLeft, ArrowRight, RotateCcw } from 'lucide-react';
import { useSimStore } from '../store/useSimStore';
import { coverageSummary } from '../ui/coverageSummary';
import { describeFeed, shortTowerName } from '../ui/feedText';
import { describeNewlyServed, formatPeople } from '../ui/servedText';

const STEP_COUNT = 4;

/** Present mode: the case for the new towers in four stops, each with its own view of the map. */
export function StoryBar() {
  const presenting = useSimStore((s) => s.appMode === 'lgu');
  const step = useSimStore((s) => s.storyStep);
  const setStep = useSimStore((s) => s.setStoryStep);
  const network = useSimStore((s) => s.feedNetwork);
  const towers = useSimStore((s) => s.proposedTowers);
  const served = useSimStore((s) => s.populationServed);

  const enabled = towers.filter((t) => t.enabled);
  // The most telling path: one that needed a relay, if there is one
  const example = enabled.find((t) => network?.feeds[t.id]?.relay) ?? enabled[0];
  const exampleId = example?.id;

  useEffect(() => {
    if (!presenting) return;
    const st = useSimStore.getState();
    st.setComparisonMode(step === 0 ? 'before' : 'after');
    if (step === 0 || step === 1) st.flyToPreset('san-pascual');
    else if (step === 2 && exampleId) st.showFeedPath(exampleId);
    else if (step === 3) st.flyToPreset('burias-claveria');
  }, [presenting, step, exampleId]);

  useEffect(() => {
    if (!presenting) return;
    const onKey = (e: KeyboardEvent) => {
      const st = useSimStore.getState();
      if (st.helpOpen || st.exportOpen || st.methodologyOpen) return;
      // The map uses the arrow keys itself while it has focus
      const target = e.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.tagName === 'CANVAS') return;
      if (e.key === 'ArrowRight') st.setStoryStep(Math.min(STEP_COUNT - 1, st.storyStep + 1));
      if (e.key === 'ArrowLeft') st.setStoryStep(Math.max(0, st.storyStep - 1));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presenting]);

  if (!presenting || !served) return null;

  const sum = coverageSummary(served);
  const newSites = served.sites.filter((s) => !s.existing);
  const total = (key: 'serves' | 'newlyServed') => newSites.reduce((n, s) => n + s[key], 0);
  const count = enabled.length;
  const feed = exampleId ? network?.feeds[exampleId] : undefined;

  const steps = [
    {
      title: 'Signal today',
      text: `${sum.before}% of people in San Pascual live where phone signal is usable. Hills stop the Poblacion towers from reaching most of the rest.`,
    },
    {
      title: count === 1 ? 'One new tower' : `${count} new towers`,
      text: count
        ? `${enabled.map((t) => shortTowerName(t.name)).join(' and ')} would serve about ${formatPeople(total('serves'))} people. ${
            total('serves') ? describeNewlyServed(total('serves'), total('newlyServed')) : ''
          }`
        : 'Add a tower to see what it would change.',
    },
    {
      title: 'Where the signal comes from',
      text: feed && example ? describeFeed(feed, shortTowerName(example.name)) : 'Add a tower to see its path.',
    },
    {
      title: 'What changes',
      text:
        sum.after > sum.before
          ? `Usable signal goes from ${sum.before}% to ${sum.after}% of people in San Pascual. That is about ${formatPeople(
              sum.peopleGained
            )} more people, in ${sum.improved} barangays.`
          : `Usable signal stays at ${sum.before}%. Try the towers on other ridges.`,
    },
  ];
  const current = steps[step];
  const atEnd = step === STEP_COUNT - 1;

  return (
    <section
      aria-label="Guided story"
      className="panel-enter no-print fixed bottom-[76px] md:max-[1330px]:bottom-[98px] inset-x-4 mx-auto z-25 max-w-[640px] instrument-surface-strong px-6 max-sm:px-4 pt-5 pb-3"
      style={{ '--enter-y': '16px' } as React.CSSProperties}
    >
      <div className="flex items-center justify-between gap-6 max-sm:flex-col max-sm:items-stretch max-sm:gap-2">
        <div
          key={step}
          aria-live="polite"
          className="panel-enter min-w-0"
          style={{ '--enter-x': '14px' } as React.CSSProperties}
        >
          <h2 className="chart-title text-[22px] leading-tight font-semibold">{current.title}</h2>
          <p className="mt-1.5 text-[14.5px] leading-relaxed text-[var(--ink-secondary)] min-h-[70px]">{current.text}</p>
        </div>
        <div className="flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setStep(step - 1)}
            disabled={step === 0}
            aria-label="Previous"
            className="w-10 h-10 rounded-full flex items-center justify-center border border-[var(--glass-border-strong)] enabled:cursor-pointer enabled:hover:bg-[var(--glass-surface-hover)] disabled:opacity-35 spatial-transition"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={() => setStep(atEnd ? 0 : step + 1)}
            aria-label={atEnd ? 'Start again' : 'Next'}
            className="w-10 h-10 rounded-full flex items-center justify-center bg-[var(--active-bg)] text-[var(--active-fg)] cursor-pointer hover:opacity-90 spatial-transition"
          >
            {atEnd ? <RotateCcw className="w-4 h-4" /> : <ArrowRight className="w-4 h-4" />}
          </button>
        </div>
      </div>
      <div className="mt-2 flex gap-1.5">
        {steps.map((s, i) => (
          <button
            key={i}
            type="button"
            onClick={() => setStep(i)}
            aria-label={`Go to ${s.title}`}
            aria-current={i === step ? 'step' : undefined}
            className="flex-1 py-2 cursor-pointer"
          >
            <span
              className={`block h-[3px] rounded-full spatial-transition ${
                i <= step ? 'bg-[var(--ink-primary)]' : 'bg-[var(--track-bg)]'
              }`}
            />
          </button>
        ))}
      </div>
    </section>
  );
}
