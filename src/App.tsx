import { lazy, Suspense, useEffect } from 'react';
import { BarangayScorecard } from './components/BarangayScorecard';
import { FloatingHud } from './components/FloatingHud';
import { LeftPanel } from './components/LeftPanel';
import { SignalLegend } from './components/SignalLegend';
import { StatusBanner } from './components/StatusBanner';
import { StoryBar } from './components/StoryBar';
import { MapViewport } from './map/MapViewport';
import { useSimStore, type ComparisonMode } from './store/useSimStore';

// Lazy-load secondary drawers and dialogs (keeps modal code off the initial critical path)
const BackhaulDrawer = lazy(() =>
  import('./components/BackhaulDrawer').then((m) => ({ default: m.BackhaulDrawer }))
);
const MethodologyDialog = lazy(() =>
  import('./components/MethodologyDialog').then((m) => ({ default: m.MethodologyDialog }))
);
const ExportPanel = lazy(() =>
  import('./components/ExportPanel').then((m) => ({ default: m.ExportPanel }))
);
const HelpGuide = lazy(() =>
  import('./components/HelpGuide').then((m) => ({ default: m.HelpGuide }))
);

export function App() {
  const uiTheme = useSimStore((s) => s.uiTheme);
  const backhaulOpen = useSimStore((s) => s.backhaulOpen);
  const methodologyOpen = useSimStore((s) => s.methodologyOpen);
  const exportOpen = useSimStore((s) => s.exportOpen);
  const helpOpen = useSimStore((s) => s.helpOpen);

  // Sync Crisp Light / Dark Glass theme attribute on <html>
  useEffect(() => {
    document.documentElement.dataset.theme = uiTheme;
  }, [uiTheme]);

  // Global keyboard shortcuts (1-4 tools, P Present mode, Esc collapse)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable)
      ) {
        return;
      }

      const st = useSimStore.getState();

      if (e.key === 'Escape') {
        if (st.helpOpen) st.setHelpOpen(false);
        else if (st.placementMode) st.setPlacementMode(false);
        else if (st.backhaulOpen) st.setBackhaulOpen(false);
        else if (st.inspectorPanel !== 'none') st.selectTower(null);
        else if (st.highlightedBarangayId) st.setHighlightedBarangayId(null);
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey) return;

      const k = e.key.toLowerCase();
      if (k === 'p') {
        st.setAppMode(st.appMode === 'lgu' ? 'engineer' : 'lgu');
      } else if (k === '1' && st.appMode !== 'lgu') {
        st.setPlacementMode(!st.placementMode);
      } else if (k === '2' && st.appMode !== 'lgu') {
        st.setBackhaulOpen(!st.backhaulOpen);
      } else if (k === '3') {
        const next: ComparisonMode =
          st.comparisonMode === 'after'
            ? 'split'
            : st.comparisonMode === 'split'
            ? 'before'
            : 'after';
        st.setComparisonMode(next);
      } else if (k === '4' && st.appMode !== 'lgu') {
        st.setMethodologyOpen(true);
      } else if (k === 'e' && st.appMode !== 'lgu') {
        if (st.inspectorPanel === 'tower' && st.selectedTowerId) {
          st.flyToEyeLevelTower(st.selectedTowerId);
        } else {
          st.flyToNextEyeLevel();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-[var(--canvas-bg)]">
      <MapViewport />
      <FloatingHud />
      <StatusBanner />
      <SignalLegend />
      <LeftPanel />
      <BarangayScorecard />
      <StoryBar />
      <Suspense fallback={null}>
        {backhaulOpen && <BackhaulDrawer />}
        {methodologyOpen && <MethodologyDialog />}
        {exportOpen && <ExportPanel />}
        {helpOpen && <HelpGuide />}
      </Suspense>
    </main>
  );
}

export default App;
