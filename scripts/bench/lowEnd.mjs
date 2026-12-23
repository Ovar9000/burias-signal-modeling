/**
 * How the app does on weak machines: a laptop with no usable graphics chip, an older laptop, a phone,
 * and a strong PC for reference. Reports load time, how smooth it is, and how busy it keeps the
 * machine when nobody touches it.
 *
 *   node scripts/bench/lowEnd.mjs [--profile laptop,older,phone,strong] [--dist dist] [--out dir] [--query ?quality=low]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpClient, launchChrome, startStaticServer } from './cdpProbe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const arg = (flag, def) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : def);

const PROFILES = {
  laptop: { width: 1366, height: 768, dpr: 1, mobile: false, angle: 'd3d11-warp', webgpu: false, cpu: 4, mbps: 20, rttMs: 40 },
  // A laptop from around 2018: half the processor speed of a good one
  older: { width: 1366, height: 768, dpr: 1, mobile: false, angle: 'd3d11', webgpu: false, cpu: 2, mbps: 20, rttMs: 40 },
  phone: { width: 390, height: 844, dpr: 3, mobile: true, angle: 'd3d11', webgpu: false, cpu: 4, mbps: 12, rttMs: 60 },
  strong: { width: 1440, height: 900, dpr: 1, mobile: false, angle: 'd3d11', webgpu: true, cpu: 1, mbps: 50, rttMs: 20 },
};

const names = arg('--profile', 'laptop,older,phone,strong').split(',');
const dist = path.resolve(ROOT, arg('--dist', 'dist'));
const outDir = path.resolve(ROOT, arg('--out', '.bench-artifacts'));
const query = arg('--query', '');
const tag = arg('--tag', '');
fs.mkdirSync(outDir, { recursive: true });

const PROBE = `(() => {
  try { localStorage.setItem('burias-help-seen-v1', '1'); } catch {}
  const p = (window.__LOW__ = { marks: {}, long: [], errors: [], draws: 0, frames: 0, ts: [], rec: false });
  window.__BURIAS_MARK__ = (n) => { if (!(n in p.marks)) p.marks[n] = Math.round(performance.now()); };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) p.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: 'longtask', buffered: true }); } catch {}
  addEventListener('error', (e) => p.errors.push(e.message));
  addEventListener('unhandledrejection', (e) => p.errors.push(String(e.reason)));
  let drew = false;
  for (const k of ['drawElements', 'drawArrays']) {
    const f = WebGL2RenderingContext.prototype[k];
    WebGL2RenderingContext.prototype[k] = function (...a) { p.draws++; drew = true; return f.apply(this, a); };
  }
  const tick = (t) => { requestAnimationFrame(tick); if (drew) p.frames++; drew = false; if (p.rec) p.ts.push(t); };
  requestAnimationFrame(tick);
})();`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function browserCpuSeconds(browser) {
  const v = await (await fetch(`http://127.0.0.1:${browser.port}/json/version`)).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  const c = new CdpClient(ws);
  const { processInfo } = await c.send('SystemInfo.getProcessInfo');
  c.close();
  return processInfo.reduce((a, x) => a + x.cpuTime, 0);
}

/** Frame pacing while `during` runs */
async function record(cdp, browser, seconds, during) {
  const cpu0 = await browserCpuSeconds(browser);
  const t0 = Date.now();
  await cdp.eval(`(() => { const p = __LOW__; p.ts = []; p.rec = true; p.f0 = p.frames; p.d0 = p.draws; })()`);
  if (during) await during(seconds);
  else await sleep(seconds * 1000);
  const r = await cdp.eval(`(() => {
    const p = __LOW__; p.rec = false;
    const d = p.ts.slice(1).map((t, i) => t - p.ts[i]).sort((a, b) => a - b);
    const span = (p.ts.at(-1) - p.ts[0]) / 1000 || 1;
    const drawn = p.frames - p.f0;
    return { fps: +(p.ts.length / span).toFixed(1), mapFps: +(drawn / span).toFixed(1), p95Ms: Math.round(d[Math.floor(d.length * 0.95)] || 0), worstMs: Math.round(d.at(-1) || 0), drawsPerFrame: drawn ? Math.round((p.draws - p.d0) / drawn) : 0 };
  })()`, false, 60000);
  const wall = (Date.now() - t0) / 1000;
  r.cpuCores = +(((await browserCpuSeconds(browser)) - cpu0) / wall).toFixed(2);
  return r;
}

async function run(name, port) {
  const pr = PROFILES[name];
  const server = await startStaticServer(dist, 0);
  const browser = await launchChrome({ port, ...pr });
  const { cdp } = browser;
  const res = { profile: name };
  try {
    let bytes = 0;
    let bytesAtReady = null;
    cdp.on('Network.loadingFinished', (e) => { bytes += e.encodedDataLength; });
    const errs = [];
    cdp.on('Runtime.exceptionThrown', (e) => errs.push(e.exceptionDetails?.exception?.description?.slice(0, 200)));
    cdp.on('Runtime.consoleAPICalled', (e) => { if (e.type === 'error' || e.type === 'warning') errs.push(e.args.map((a) => a.value ?? a.description).join(' ').slice(0, 200)); });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE });
    if (pr.mobile) {
      await cdp.send('Emulation.setUserAgentOverride', {
        userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
        platform: 'Android',
      });
    }
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: pr.cpu });
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: pr.rttMs, downloadThroughput: (pr.mbps * 1e6) / 8, uploadThroughput: 5e6 / 8 });
    await cdp.send('Page.navigate', { url: `${server.url}/${query}` });
    const t0 = Date.now();
    for (;;) {
      const ok = await cdp.eval(`(() => { const m = window.__LOW__?.marks ?? {}; return !!(m.terrainVisualsReady && m.rfSolved && m.mapStyleLoaded); })()`, false, 60000).catch(() => false);
      if (ok) { bytesAtReady = bytes; break; }
      if (Date.now() - t0 > 40000) { res.timedOut = true; break; }
      await sleep(40);
    }
    await sleep(3000);
    const load = await cdp.eval(`(() => {
      const p = __LOW__;
      const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null;
      const m = p.marks;
      return { fcp: fcp && Math.round(fcp), ready: Math.max(m.terrainVisualsReady ?? 1e9, m.rfSolved ?? 1e9, m.mapStyleLoaded ?? 1e9), marks: m, blockedMs: p.long.reduce((a, [, d]) => a + Math.max(0, d - 50), 0), worstBlockMs: Math.max(0, ...p.long.map((x) => x[1])), errors: p.errors, quality: document.documentElement.dataset.quality ?? null, gpu: (() => { const g = document.createElement('canvas').getContext('webgl2'); const x = g?.getExtension('WEBGL_debug_renderer_info'); const n = x ? g.getParameter(x.UNMASKED_RENDERER_WEBGL) : null; g?.getExtension('WEBGL_lose_context')?.loseContext(); return n; })() };
    })()`, false, 60000);
    Object.assign(res, load, { kbToReady: Math.round((bytesAtReady ?? bytes) / 1024) });
    const shot = async (n) => {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, 60000);
      fs.writeFileSync(path.join(outDir, `${name}${tag}_${n}.png`), Buffer.from(data, 'base64'));
    };
    await shot('1_default');
    res.idle = await record(cdp, browser, 4);
    const { width: w, height: h } = pr;
    res.pan = await record(cdp, browser, 4, async (s) => {
      const end = Date.now() + s * 1000;
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: w / 2, y: h * 0.6, button: 'left', clickCount: 1 }, 60000);
      for (let i = 0; Date.now() < end; i++) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: w / 2 + Math.sin(i / 14) * w * 0.25, y: h * 0.6 + Math.cos(i / 20) * h * 0.08, button: 'left', buttons: 1 }, 60000);
        await sleep(16);
      }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: w / 2, y: h * 0.6, button: 'left', clickCount: 1 }, 60000);
    });
    await cdp.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'e' }))`, false, 60000);
    await sleep(3500);
    await shot('2_eye');
    // Lower than `quality` when the app noticed the stutter and simplified the picture
    res.qualityAfter = await cdp.eval(`document.documentElement.dataset.quality ?? null`);
    res.kbTotal = Math.round(bytes / 1024);
    res.console = [...new Set(errs)].slice(0, 8);
  } finally {
    await browser.close();
    await server.close();
  }
  return res;
}

const all = [];
let port = Number(arg('--port', '9251'));
for (const n of names) {
  const r = await run(n, port++);
  all.push(r);
  console.log(JSON.stringify(r));
}
fs.writeFileSync(path.join(outDir, `lowEnd${tag}.json`), JSON.stringify(all, null, 2));
