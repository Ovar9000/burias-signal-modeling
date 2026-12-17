import { useEffect } from 'react';
import { BackhaulDrawer } from './components/BackhaulDrawer';
import { BarangayScorecard } from './components/BarangayScorecard';
import { ExportPanel } from './components/ExportPanel';
import { FloatingHud } from './components/FloatingHud';
import { HelpGuide } from './components/HelpGuide';
import { LeftPanel } from './components/LeftPanel';
import { MethodologyDialog } from './components/MethodologyDialog';
import { SignalLegend } from './components/SignalLegend';
import { StatusBanner } from './components/StatusBanner';
import { MapViewport } from './map/MapViewport';
import { useSimStore, type ComparisonMode } from './store/useSimStore';

export function App() {
  const uiTheme = useSimStore((s) => s.uiTheme);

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
      <BackhaulDrawer />
      <MethodologyDialog />
      <ExportPanel />
      <HelpGuide />
    </main>
  );
}

export default App;
