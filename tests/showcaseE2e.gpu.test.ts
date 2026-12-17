/**
 * GPU-Accelerated Headless Chrome End-to-End Showcase Quality & Performance Gate.
 * Runs 1 warmup + 3 cold loads (noise-removed median), strictly bounded <= 45 seconds.
 * Run via `npm run test:gpu`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const RUN_EVAL = path.join(REPO_ROOT, 'scripts', 'bench', 'runEval.mjs');

describe('GPU Showcase End-to-End Quality & Performance Gate', () => {
  it(
    'meets sub-1.5s cold load, zero regressions, live 3D animation, and exact scorecard parity on GPU',
    () => {
      const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
      expect(fs.existsSync(distIndex), 'Run `npm run build` before `npm run test:gpu`').toBe(true);

      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burias-gpu-e2e-'));
      try {
        const stdout = execFileSync(
          'node',
          [RUN_EVAL, '--runs', '3', '--warmup', '1', '--skip-visuals', '--port', '9241', '--out-dir', outDir],
          { encoding: 'utf8', timeout: 40_000 }
        );
        const report = JSON.parse(stdout);

        expect(report.gpuInfo.webgl2).toBe(true);
        expect(report.coldLoad.consoleErrors).toEqual([]);
        expect(report.coldLoad.fullReadyMs.median).toBeLessThan(1500);
        expect(report.coldLoad.totalBlockingMs.median).toBeLessThan(250);
        expect(report.coldLoad.maxLongTaskMs.median).toBeLessThan(180);
        expect(report.coldLoad.toDataUrlCount).toBe(0);
        expect(report.coldLoad.toBlobCount).toBe(0);
        expect(report.coldLoad.demTileFetchCount).toBeLessThanOrEqual(10);

        expect(report.idleAnimation.fps).toBeGreaterThanOrEqual(50);
        expect(report.idleAnimation.jankFrames).toBeLessThanOrEqual(2);
        expect(report.idleAnimation.idleLayoutDelta).toBe(0);
        expect(report.idleAnimation.animationMotion.movingPixels).toBeGreaterThan(50);

        expect(report.interactive.scorecardAfter.hero).toBe('15%');
        expect(report.interactive.scorecardBefore.hero).toBe('12%');
        expect(report.interactive.interactions.themeToggleMs.median).toBeLessThan(120);
        expect(report.interactive.interactions.beforeSwitchMs).toBeLessThan(200);
        expect(report.interactive.interactions.splitSwitchMs).toBeLessThan(200);
        expect(report.interactive.interactions.backhaulOpenMs).toBeLessThan(250);
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    },
    45_000
  );
});
