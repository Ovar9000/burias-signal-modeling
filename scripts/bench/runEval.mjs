import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, startStaticServer, summarize } from './cdpProbe.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const DIST_DIR = path.join(REPO_ROOT, 'dist');

const args = process.argv.slice(2);
const getArg = (flag, def = null) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : def;
};
const hasFlag = (flag) => args.includes(flag);

const RUNS = Number(getArg('--runs', '3'));
const WARMUP = Number(getArg('--warmup', '1'));
const OUT_DIR = path.resolve(getArg('--out-dir', path.join(REPO_ROOT, '.bench-artifacts')));
const BASELINE_DIR = getArg('--baseline-dir', null) ? path.resolve(getArg('--baseline-dir')) : null;
const SAVE_BASELINE = hasFlag('--save-baseline');
const SKIP_VISUALS = hasFlag('--skip-visuals');
const CDP_PORT = Number(getArg('--port', '9233'));

fs.mkdirSync(OUT_DIR, { recursive: true });

/** Non-invasive instrumentation injected BEFORE page scripts execute */
const PROBE_INIT_SCRIPT = `
(() => {
  try { window.localStorage.setItem('burias-help-seen-v1', '1'); } catch {}

  const tNav = performance.now();
  const perf = {
    tNav,
    fetchCount: 0,
    demTileFetchCount: 0,
    demBinaryFetchCount: 0,
    firstDemReqMs: null,
    lastDemResMs: null,
    toDataUrlCalls: [],
    toBlobCalls: [],
    longTasks: [],
    consoleErrors: [],
    rafCount: 0,
    rafTimestamps: [],
    recordingRaf: false,
    marks: {},
  };
  window.__BURIAS_PROBE__ = perf;
  window.__BURIAS_MARK__ = (name) => {
    if (!(name in perf.marks)) perf.marks[name] = Math.round((performance.now() - tNav) * 10) / 10;
  };

  // Track long tasks (>50ms main-thread blocks)
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        perf.longTasks.push({
          startMs: Math.round(entry.startTime),
          durationMs: Math.round(entry.duration * 10) / 10,
        });
      }
    });
    obs.observe({ type: 'longtask', buffered: true });
  } catch {}

  // Intercept fetch to count DEM tile requests & timing
  const origFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    const t0 = performance.now() - tNav;
    perf.fetchCount++;
    // Only tiles the app stitches its own elevation from; the map streams its terrain tiles afterwards
    const elevationReady = 'regionalDemReady' in perf.marks && 'visualDemReady' in perf.marks;
    const isDemTile = !elevationReady && url.includes('/data/dem-pack/');
    const isDemBin = url.includes('/data/burias-dem');
    if (isDemTile) {
      perf.demTileFetchCount++;
      if (perf.firstDemReqMs === null) perf.firstDemReqMs = t0;
    }
    if (isDemBin) {
      perf.demBinaryFetchCount++;
      if (perf.firstDemReqMs === null) perf.firstDemReqMs = t0;
    }
    return origFetch(input, init).then((resp) => {
      if (isDemTile || isDemBin) {
        perf.lastDemResMs = performance.now() - tNav;
      }
      return resp;
    });
  };

  // Intercept canvas.toDataURL & canvas.toBlob to measure CPU PNG encode blocking time
  const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.toDataURL = function(...a) {
    const s = performance.now();
    const out = origToDataURL.apply(this, a);
    const dur = performance.now() - s;
    perf.toDataUrlCalls.push({
      tMs: Math.round(s - tNav),
      durMs: Math.round(dur * 10) / 10,
      w: this.width,
      h: this.height,
    });
    return out;
  };

  const origToBlob = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function(cb, ...rest) {
    const s = performance.now();
    const w = this.width, h = this.height;
    return origToBlob.call(this, (blob) => {
      const dur = performance.now() - s;
      perf.toBlobCalls.push({
        tMs: Math.round(s - tNav),
        durMs: Math.round(dur * 10) / 10,
        w,
        h,
      });
      cb(blob);
    }, ...rest);
  };

  window.addEventListener('error', (e) => perf.consoleErrors.push(e.message || String(e)));
  window.addEventListener('unhandledrejection', (e) => perf.consoleErrors.push(String(e.reason)));
})();
`;

async function getPerfMetrics(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = {};
  for (const m of metrics) map[m.name] = m.value;
  return map;
}

async function waitForShowcaseReady(cdp, timeoutMs = 35000) {
  const start = Date.now();
  let scorecardSeenMs = null;
  let notSolvingMs = null;
  let terrainReadyMs = null;

  while (Date.now() - start < timeoutMs) {
    const state = await cdp.eval(`(() => {
      const p = window.__BURIAS_PROBE__;
      const now = performance.now() - p.tNav;
      const scorecard = !!document.querySelector('aside[aria-label="Signal coverage summary"]');
      const bannerText = document.querySelector('[role="status"]')?.textContent || '';
      const solving = bannerText.includes('updating');
      const hasVisualMark = !!(p.marks && p.marks.terrainVisualsReady);
      // Detect unmodified baseline terrain visuals ready: two large toBlob calls (base + shading >= 1000px)
      const largeBlobs = p.toBlobCalls.filter(c => c.w >= 1000).length;
      const terrainReady = hasVisualMark || largeBlobs >= 2;
      return { now, scorecard, solving, terrainReady, largeBlobs, marks: p.marks };
    })()`, false);

    if (state.scorecard && scorecardSeenMs === null) scorecardSeenMs = state.now;
    if (state.scorecard && !state.solving && notSolvingMs === null) notSolvingMs = state.now;
    if (state.terrainReady && terrainReadyMs === null) terrainReadyMs = state.now;

    if (state.scorecard && !state.solving && state.terrainReady) {
      // Wait 2 animation frames so GPU paint finishes
      await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const finalMs = await cdp.eval(`performance.now() - window.__BURIAS_PROBE__.tNav`, false);
      return {
        fullReadyMs: finalMs,
        scorecardSeenMs,
        rfSolvedMs: notSolvingMs,
        terrainReadyMs,
      };
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Showcase did not reach full ready state within ${timeoutMs}ms`);
}

async function runColdLoad(cdp, url) {
  await cdp.send('Network.clearBrowserCache');
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await new Promise((r) => setTimeout(r, 150));

  await cdp.send('Page.navigate', { url });
  const timing = await waitForShowcaseReady(cdp);

  const probe = await cdp.eval(`(() => {
    const p = window.__BURIAS_PROBE__;
    const toDataUrlTotalMs = p.toDataUrlCalls.reduce((a, c) => a + c.durMs, 0);
    const toBlobTotalMs = p.toBlobCalls.reduce((a, c) => a + c.durMs, 0);
    const totalBlockingMs = p.longTasks.reduce((a, t) => a + Math.max(0, t.durationMs - 50), 0);
    const maxLongTaskMs = p.longTasks.reduce((a, t) => Math.max(a, t.durationMs), 0);
    return {
      fetchCount: p.fetchCount,
      demTileFetchCount: p.demTileFetchCount,
      demBinaryFetchCount: p.demBinaryFetchCount,
      demFetchSpanMs: p.firstDemReqMs !== null && p.lastDemResMs !== null ? Math.round(p.lastDemResMs - p.firstDemReqMs) : 0,
      toDataUrlCount: p.toDataUrlCalls.length,
      toDataUrlTotalMs: Math.round(toDataUrlTotalMs * 10) / 10,
      toBlobCount: p.toBlobCalls.length,
      toBlobTotalMs: Math.round(toBlobTotalMs * 10) / 10,
      longTaskCount: p.longTasks.length,
      totalBlockingMs: Math.round(totalBlockingMs * 10) / 10,
      maxLongTaskMs: Math.round(maxLongTaskMs * 10) / 10,
      consoleErrors: p.consoleErrors,
      marks: p.marks,
    };
  })()`, false);

  const metrics = await getPerfMetrics(cdp);
  return {
    ...timing,
    ...probe,
    layoutCount: metrics.LayoutCount || 0,
    recalcStyleCount: metrics.RecalcStyleCount || 0,
    scriptDurationMs: Math.round((metrics.ScriptDuration || 0) * 1000),
    layoutDurationMs: Math.round((metrics.LayoutDuration || 0) * 1000),
    jsHeapMB: Math.round(((metrics.JSHeapUsedSize || 0) / (1024 * 1024)) * 10) / 10,
  };
}

async function captureScreenshot(cdp, filePath) {
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(filePath, Buffer.from(data, 'base64'));
}

async function measureIdleAnimation(cdp, outDir) {
  // Settle first
  await new Promise((r) => setTimeout(r, 400));
  const mBefore = await getPerfMetrics(cdp);

  const shot0 = path.join(outDir, '_anim_t0.png');
  const shot1 = path.join(outDir, '_anim_t1.png');
  await captureScreenshot(cdp, shot0);

  // Measure rAF frame pacing over 1.2s while Three.js animations run
  const rafStats = await cdp.eval(`new Promise((resolve) => {
    const ts = [];
    const start = performance.now();
    function tick(now) {
      ts.push(now);
      if (now - start >= 1200) {
        const dts = [];
        for (let i = 1; i < ts.length; i++) dts.push(ts[i] - ts[i - 1]);
        dts.sort((a, b) => a - b);
        const medianDt = dts[Math.floor(dts.length / 2)] || 16.7;
        const p95Dt = dts[Math.floor(dts.length * 0.95)] || 16.7;
        const jankFrames = dts.filter(d => d > 34).length;
        const fps = ts.length / ((ts[ts.length - 1] - ts[0]) / 1000);
        resolve({
          frameCount: ts.length,
          fps: Math.round(fps * 10) / 10,
          medianFrameMs: Math.round(medianDt * 10) / 10,
          p95FrameMs: Math.round(p95Dt * 10) / 10,
          jankFrames,
        });
        return;
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  })`);

  await captureScreenshot(cdp, shot1);
  const mAfter = await getPerfMetrics(cdp);

  const motionJson = execFileSync(
    'python',
    [path.join(__dirname, 'imageQuality.py'), 'motion', shot0, shot1],
    { encoding: 'utf8' }
  );
  const motion = JSON.parse(motionJson);

  return {
    ...rafStats,
    idleLayoutDelta: Math.round((mAfter.LayoutCount || 0) - (mBefore.LayoutCount || 0)),
    idleRecalcStyleDelta: Math.round((mAfter.RecalcStyleCount || 0) - (mBefore.RecalcStyleCount || 0)),
    idleLayoutDurationMs: Math.round(((mAfter.LayoutDuration || 0) - (mBefore.LayoutDuration || 0)) * 1000 * 10) / 10,
    idleScriptDurationMs: Math.round(((mAfter.ScriptDuration || 0) - (mBefore.ScriptDuration || 0)) * 1000 * 10) / 10,
    animationMotion: motion,
  };
}

async function measureInteractionsAndVisuals(cdp, outDir) {
  const results = {
    scorecardAfter: {},
    scorecardBefore: {},
    interactions: {},
    screenshots: {},
  };

  // Extract barangay scorecard numbers (expand first so we see all barangays)
  const extractScorecard = async () => {
    return cdp.eval(`(() => {
      const aside = document.querySelector('aside[aria-label="Signal coverage summary"]');
      if (!aside) return {};
      // Click "Show all" button if present
      const btns = Array.from(aside.querySelectorAll('button'));
      const expandBtn = btns.find(b => /show all|more/i.test(b.textContent || ''));
      if (expandBtn) expandBtn.click();
      const hero = aside.querySelector('span.tabular-nums')?.textContent?.trim() || '';
      const rows = {};
      for (const b of aside.querySelectorAll('button')) {
        const txt = (b.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt && /%/.test(txt)) rows[txt.slice(0, 28)] = txt;
      }
      return { hero, rowCount: Object.keys(rows).length };
    })()`, false);
  };

  // Wait for external basemap tiles to settle briefly so visuals are deterministic
  await new Promise((r) => setTimeout(r, 800));
  results.scorecardAfter = await extractScorecard();

  if (!SKIP_VISUALS) {
    const p1 = path.join(outDir, 'view_01_default_dark_relief.png');
    await captureScreenshot(cdp, p1);
    results.screenshots.defaultDarkRelief = p1;
  }

  // Interaction 1: Toggle Light Theme (measures terrain base + shading re-render + UI theme)
  const themeLatencies = [];
  for (let i = 0; i < 2; i++) {
    const t0 = await cdp.eval(`(() => {
      const p = window.__BURIAS_PROBE__;
      window.__blobCountBefore = p.toBlobCalls.length;
      const btn = document.querySelector('button[aria-label="Switch light or dark theme"]');
      const s = performance.now();
      btn && btn.click();
      return s;
    })()`, false);
    await new Promise((r) => setTimeout(r, 450));
    const dur = await cdp.eval(`(() => {
      const p = window.__BURIAS_PROBE__;
      const newBlobs = p.toBlobCalls.slice(window.__blobCountBefore);
      if (newBlobs.length > 0) {
        const last = newBlobs[newBlobs.length - 1];
        return Math.max(0, (p.tNav + last.tMs + last.durMs) - ${t0});
      }
      return p.marks?.lastThemeRenderMs ?? 16;
    })()`, false);
    if (i === 0) {
      themeLatencies.push(dur);
      if (!SKIP_VISUALS) {
        await new Promise((r) => setTimeout(r, 400));
        const p2 = path.join(outDir, 'view_02_light_relief.png');
        await captureScreenshot(cdp, p2);
        results.screenshots.lightRelief = p2;
      }
    } else {
      themeLatencies.push(dur);
    }
  }
  results.interactions.themeToggleMs = summarize(themeLatencies);

  // Interaction 2: Comparison mode -> Before ("Today") & Split ("Side by side")
  const tBefore = await cdp.eval(`(() => {
    const s = performance.now();
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find(x => x.textContent?.trim() === 'Today');
    b && b.click();
    return s;
  })()`, false);
  await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const beforeSwitchMs = await cdp.eval(`performance.now() - ${tBefore}`, false);
  await new Promise((r) => setTimeout(r, 350));
  results.scorecardBefore = await extractScorecard();
  if (!SKIP_VISUALS) {
    const p3 = path.join(outDir, 'view_03_before_today.png');
    await captureScreenshot(cdp, p3);
    results.screenshots.beforeToday = p3;
  }

  const tSplit = await cdp.eval(`(() => {
    const s = performance.now();
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find(x => x.textContent?.trim() === 'Side by side');
    b && b.click();
    return s;
  })()`, false);
  await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const splitSwitchMs = await cdp.eval(`performance.now() - ${tSplit}`, false);
  await new Promise((r) => setTimeout(r, 350));
  if (!SKIP_VISUALS) {
    const p4 = path.join(outDir, 'view_04_split_mode.png');
    await captureScreenshot(cdp, p4);
    results.screenshots.splitMode = p4;
  }

  // Switch back to "With new towers"
  await cdp.eval(`(() => {
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find(x => x.textContent?.trim() === 'With new towers');
    b && b.click();
  })()`, false);
  await new Promise((r) => setTimeout(r, 300));

  // Interaction 3: Open Backhaul ("Signal source") drawer
  const tBackhaul = await cdp.eval(`(() => {
    const s = performance.now();
    const btns = Array.from(document.querySelectorAll('button'));
    const b = btns.find(x => x.textContent?.includes('Signal source'));
    b && b.click();
    return s;
  })()`, false);
  await cdp.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  const backhaulOpenMs = await cdp.eval(`performance.now() - ${tBackhaul}`, false);
  await new Promise((r) => setTimeout(r, 500));
  if (!SKIP_VISUALS) {
    const p5 = path.join(outDir, 'view_05_backhaul_drawer.png');
    await captureScreenshot(cdp, p5);
    results.screenshots.backhaulDrawer = p5;
  }

  results.interactions.beforeSwitchMs = Math.round(beforeSwitchMs * 10) / 10;
  results.interactions.splitSwitchMs = Math.round(splitSwitchMs * 10) / 10;
  results.interactions.backhaulOpenMs = Math.round(backhaulOpenMs * 10) / 10;

  return results;
}

async function main() {
  if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
    throw new Error('dist/index.html not found. Run `npm run build` first.');
  }

  const server = await startStaticServer(DIST_DIR, 0);
  const browser = await launchChrome({ port: CDP_PORT, width: 1280, height: 800, gpu: true });
  const { cdp } = browser;

  try {
    // Check GPU info
    const gpuInfo = await cdp.eval(`(async () => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
      const adapter = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
      return {
        webgl2: !!gl,
        glRenderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown',
        webgpu: !!adapter,
        webgpuAdapter: adapter?.info ? { vendor: adapter.info.vendor, architecture: adapter.info.architecture } : null,
      };
    })()`);

    // Inject non-invasive probe on every document load
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_INIT_SCRIPT });

    // Warmup run(s) to stabilize JIT/GPU shader cache
    for (let w = 0; w < WARMUP; w++) {
      await runColdLoad(cdp, server.url);
    }

    // Multi-run cold load measurements
    const coldRuns = [];
    for (let r = 0; r < RUNS; r++) {
      coldRuns.push(await runColdLoad(cdp, server.url));
    }

    // Idle animation & layout reflow check on the loaded page
    const idleAnim = await measureIdleAnimation(cdp, OUT_DIR);

    // Interactions & reference screenshots
    const interactive = await measureInteractionsAndVisuals(cdp, OUT_DIR);

    // Measure bundle sizes in dist/assets
    const assetsDir = path.join(DIST_DIR, 'assets');
    const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js') || f.endsWith('.mjs'));
    const bundleInfo = jsFiles.map((f) => ({
      file: f,
      kb: Math.round((fs.statSync(path.join(assetsDir, f)).size / 1024) * 10) / 10,
    }));

    const report = {
      timestamp: new Date().toISOString(),
      gpuInfo,
      bundleInfo,
      coldLoad: {
        fullReadyMs: summarize(coldRuns.map((r) => r.fullReadyMs)),
        rfSolvedMs: summarize(coldRuns.map((r) => r.rfSolvedMs)),
        terrainReadyMs: summarize(coldRuns.map((r) => r.terrainReadyMs)),
        demFetchSpanMs: summarize(coldRuns.map((r) => r.demFetchSpanMs)),
        toDataUrlTotalMs: summarize(coldRuns.map((r) => r.toDataUrlTotalMs)),
        toBlobTotalMs: summarize(coldRuns.map((r) => r.toBlobTotalMs)),
        totalBlockingMs: summarize(coldRuns.map((r) => r.totalBlockingMs)),
        maxLongTaskMs: summarize(coldRuns.map((r) => r.maxLongTaskMs)),
        scriptDurationMs: summarize(coldRuns.map((r) => r.scriptDurationMs)),
        layoutCount: summarize(coldRuns.map((r) => r.layoutCount)),
        jsHeapMB: summarize(coldRuns.map((r) => r.jsHeapMB)),
        demTileFetchCount: coldRuns[0].demTileFetchCount,
        demBinaryFetchCount: coldRuns[0].demBinaryFetchCount,
        toDataUrlCount: coldRuns[0].toDataUrlCount,
        toBlobCount: coldRuns[0].toBlobCount,
        consoleErrors: coldRuns.flatMap((r) => r.consoleErrors),
        marksSample: coldRuns[coldRuns.length - 1].marks,
      },
      idleAnimation: idleAnim,
      interactive,
      visualComparison: null,
    };

    // Compare against baseline screenshots if requested
    if (BASELINE_DIR && !SKIP_VISUALS) {
      const visualDiffs = {};
      for (const [key, curPath] of Object.entries(interactive.screenshots)) {
        const basePath = path.join(BASELINE_DIR, path.basename(curPath));
        if (fs.existsSync(basePath)) {
          const out = execFileSync(
            'python',
            [path.join(__dirname, 'imageQuality.py'), 'compare', basePath, curPath],
            { encoding: 'utf8' }
          );
          visualDiffs[key] = JSON.parse(out);
        }
      }
      report.visualComparison = visualDiffs;
    }

    const reportPath = path.join(OUT_DIR, SAVE_BASELINE ? 'baseline_report.json' : 'eval_report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
    await server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
