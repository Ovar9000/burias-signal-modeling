import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';

const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];

export function findBrowserPath() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chromium/Edge browser found.');
}

const brotliCache = new Map();

/** Minimal static file server for dist/ (fast, zero external overhead, supports HTTP/1.1 keep-alive) */
export function startStaticServer(rootDir, port = 0) {
  rootDir = path.resolve(rootDir);
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.geojson': 'application/geo+json; charset=utf-8',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.bin': 'application/octet-stream',
    '.wgsl': 'text/plain; charset=utf-8',
    '.woff2': 'font/woff2',
  };

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      let relPath = decodeURIComponent(reqUrl.pathname);
      if (relPath === '/') relPath = '/index.html';
      const filePath = path.join(rootDir, relPath);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end();
        return;
      }
      fs.readFile(filePath, (err, data) => {
        if (err) {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        const type = mimeTypes[ext] || 'application/octet-stream';
        // Send text the way the real host does, so transfer sizes and times mean something
        const packs = /^(text|application\/(javascript|json|geo\+json))/.test(type);
        if (packs && /\bbr\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
          let packed = brotliCache.get(filePath);
          if (!packed) {
            packed = zlib.brotliCompressSync(data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
            brotliCache.set(filePath, packed);
          }
          data = packed;
        }
        const headers = {
          'Content-Type': type,
          'Content-Length': data.length,
          'Access-Control-Allow-Origin': '*',
          ...(brotliCache.get(filePath) === data ? { 'Content-Encoding': 'br' } : {}),
        };
        if (relPath.startsWith('/data/dem-pack/') || relPath.startsWith('/assets/')) {
          headers['Cache-Control'] = 'public, max-age=3600';
        }
        res.writeHead(200, headers);
        res.end(data);
      });
    });
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

export class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.id = 1;
    this.pending = new Map();
    this.listeners = new Map();

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method);
        if (list) for (const fn of list) fn(msg.params);
      }
    });
  }

  send(method, params = {}, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const id = this.id++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout after ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => this.listeners.get(method)?.delete(fn);
  }

  async eval(expression, awaitPromise = true, timeoutMs = 20000) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    }, timeoutMs);
    if (res.exceptionDetails) {
      throw new Error(`Page eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description || ''}`);
    }
    return res.result?.value;
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

export async function launchChrome({
  port = 9231,
  width = 1280,
  height = 800,
  gpu = true,
  angle = 'd3d11',
  webgpu = true,
  dpr = 1,
  mobile = false,
} = {}) {
  const chromePath = findBrowserPath();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burias-bench-'));
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
  ];
  if (gpu) {
    if (webgpu) args.push('--enable-unsafe-webgpu');
    else args.push('--disable-features=WebGPU');
    args.push(
      '--use-gl=angle',
      `--use-angle=${angle}`,
      '--ignore-gpu-blocklist',
      '--enable-gpu-rasterization'
    );
  }
  args.push('about:blank');

  const proc = spawn(chromePath, args, { stdio: 'ignore' });

  // Wait for debugging endpoint
  let target = null;
  const start = Date.now();
  while (Date.now() - start < 10000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`);
      const list = await r.json();
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!target) {
    proc.kill();
    throw new Error('Failed to connect to Chrome CDP endpoint');
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const cdp = new CdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Performance.enable');
  await cdp.send('Network.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile,
  });
  if (mobile) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  return {
    cdp,
    port,
    async close() {
      cdp.close();
      try { proc.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 300));
      try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
    },
  };
}

/** Statistical summary for multi-run noise removal */
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const q1 = sorted[Math.floor((n - 1) * 0.25)];
  const q3 = sorted[Math.floor((n - 1) * 0.75)];
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = values.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const cvPct = mean > 0 ? (std / mean) * 100 : 0;
  return {
    n,
    median: Math.round(median * 10) / 10,
    mean: Math.round(mean * 10) / 10,
    min: Math.round(sorted[0] * 10) / 10,
    max: Math.round(sorted[n - 1] * 10) / 10,
    iqr: Math.round((q3 - q1) * 10) / 10,
    cvPct: Math.round(cvPct * 10) / 10,
    samples: values.map((v) => Math.round(v * 10) / 10),
  };
}
