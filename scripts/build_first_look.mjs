/**
 * Photographs the finished app to make the pictures people see while it is still loading:
 *
 *   public/data/first-look.webp        the island (ground, signal colours, shading) as one map layer
 *   public/data/poster-landscape.webp  the opening view, for computers
 *   public/data/poster-portrait.webp   the opening view, for phones
 *   src/poster/tiny-*.webp             tiny copies of both, built into index.html itself
 *
 * Run `npm run data:firstlook` after changing the starting towers, the signal model, the colours or
 * the opening camera; otherwise the old picture flashes by before the live map replaces it.
 * Only our own drawing is stored: the satellite background is switched off for the photographs.
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, startStaticServer } from './bench/cdpProbe.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public', 'data');
const TINY_OUT = path.join(ROOT, 'src', 'poster');

const GROUND = { width: 1300, height: 1075, quality: 0.8 };
const POSTERS = [
  { file: 'poster-landscape.webp', width: 1600, height: 900, dpr: 1, quality: 0.62, tiny: 'tiny-landscape.webp' },
  { file: 'poster-portrait.webp', width: 430, height: 932, dpr: 1.6, quality: 0.62, tiny: 'tiny-portrait.webp' },
];
/** Both tiny copies travel inside the page, which should stay under the ~14 KB a server sends at first. */
const TINY = { pixels: 50_000, blur: 1.1, quality: 0.5, maxBytes: 4096 };

function save(file, dataUrl, { dir = OUT, maxBytes = Infinity } = {}) {
  if (!dataUrl?.startsWith('data:image/webp')) throw new Error(`No picture for ${file}`);
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  if (bytes.length > maxBytes) throw new Error(`${file} is ${bytes.length} bytes, more than ${maxBytes}: lower TINY.quality`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file), bytes);
  console.log(`${file}: ${(bytes.length / 1024).toFixed(0)} KB`);
}

async function openApp(url, view, port) {
  const chrome = await launchChrome({ port, width: view.width, height: view.height, dpr: view.dpr ?? 1 });
  await chrome.cdp.send('Page.navigate', { url });
  await chrome.cdp.eval(
    `new Promise((resolve, reject) => {
      const started = performance.now();
      const look = () => {
        const c = window.__BURIAS_CAPTURE__;
        const m = c && c.map;
        const layers = ['burias-relief-layer', 'rf-coverage-layer', 'burias-microrelief-layer', 'three-rf-3d-layer'];
        if (m && m.style && m.isStyleLoaded() && layers.every((l) => m.getLayer(l))) {
          // Roads, contours and terrain tiles are still arriving
          const settle = (left) => {
            if (!m.areTilesLoaded() || left > 0) return setTimeout(() => settle(left - 1), 250);
            // The average colour of the dimmed satellite sea, so the hand-over to the live map does not flash
            m.setPaintProperty('ocean-bg', 'background-color', '#080e13');
            // The colour fades in over 0.3 s, and hiding a layer afterwards makes the map repaint its ground
            setTimeout(() => {
              m.setLayoutProperty('satellite-layer', 'visibility', 'none');
              setTimeout(() => resolve(true), 800);
            }, 600);
          };
          settle(8);
        } else if (performance.now() - started > 25000) reject(new Error('The map did not finish'));
        else setTimeout(look, 150);
      };
      look();
    })`,
    true,
    40000
  );
  return chrome;
}

if (!process.argv.includes('--no-build')) execSync('npm run build', { cwd: ROOT, stdio: 'inherit' });
const server = await startStaticServer(path.join(ROOT, 'dist'));
const url = `${server.url}/?capture&quality=high`;

try {
  const photograph = async (poster, i) => {
    const chrome = await openApp(url, poster, 9261 + i);
    try {
      const [full, tiny] = await chrome.cdp.eval(`new Promise((resolve) => {
        const { map } = window.__BURIAS_CAPTURE__;
        map.once('render', () => {
          const view = map.getCanvas();
          const c = document.createElement('canvas');
          const scale = Math.sqrt(${TINY.pixels} / (view.width * view.height));
          c.width = Math.round(view.width * scale);
          c.height = Math.round(view.height * scale);
          const g = c.getContext('2d');
          g.imageSmoothingQuality = 'high';
          // Thin roads would turn into rows of dots when this is stretched over the whole screen
          g.filter = 'blur(${TINY.blur}px)';
          g.drawImage(view, 0, 0, c.width, c.height);
          resolve([view.toDataURL('image/webp', ${poster.quality}), c.toDataURL('image/webp', ${TINY.quality})]);
        });
        map.triggerRepaint();
      })`);
      save(poster.file, full);
      save(poster.tiny, tiny, { dir: TINY_OUT, maxBytes: TINY.maxBytes });
      if (i === 0) {
        save(
          'first-look.webp',
          await chrome.cdp.eval(`(() => {
            const [base, tint, shade] = window.__BURIAS_CAPTURE__.ground();
            const c = document.createElement('canvas');
            c.width = ${GROUND.width};
            c.height = ${GROUND.height};
            const g = c.getContext('2d');
            g.imageSmoothingQuality = 'high';
            const tintOpacity = window.__BURIAS_CAPTURE__.map.getPaintProperty('rf-coverage-layer', 'raster-opacity');
            for (const [img, alpha] of [[base, 1], [tint, tintOpacity], [shade, 1]]) {
              g.globalAlpha = alpha;
              g.drawImage(img, 0, 0, c.width, c.height);
            }
            return c.toDataURL('image/webp', ${GROUND.quality});
          })()`)
        );
      }
    } finally {
      await chrome.close();
    }
  };
  await Promise.all(POSTERS.map(photograph));
} finally {
  server.close?.();
}
console.log('Now run `npm run build` so the new pictures are published.');
