/**
 * Meta-Tests ("Test the Test Itself"):
 * Verifies that our statistical noise-removal helpers and quantitative visual/animation
 * evaluation metrics genuinely detect injected regressions rather than silently passing.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { summarize } from '../scripts/bench/cdpProbe.mjs';

const IMAGE_QUALITY_PY = path.resolve(process.cwd(), 'scripts', 'bench', 'imageQuality.py');

describe('Evaluation Harness Meta-Tests (Testing the Tests)', () => {
  it('filters single-run outlier noise via median/IQR while flagging high-CV noisy series', () => {
    const noisy = summarize([825, 830, 835, 840, 2200]);
    expect(noisy.median).toBe(835);
    expect(noisy.iqr).toBeLessThanOrEqual(15);
    expect(noisy.cvPct).toBeGreaterThan(30);

    const clean = summarize([825, 830, 832, 836, 840]);
    expect(clean.median).toBe(832);
    expect(clean.cvPct).toBeLessThan(2);
  });

  it('catches color-shift, structural corruption, and frozen animation regressions in imageQuality.py', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'burias-meta-'));
    try {
      execFileSync(
        'python',
        [
          '-c',
          `
import numpy as np
from PIL import Image, ImageDraw
import os, sys

d = sys.argv[1]
y, x = np.mgrid[0:128, 0:128]
base = np.zeros((128, 128, 3), dtype=np.uint8)
base[:, :, 0] = (40 + (x * 1.4)).astype(np.uint8)
base[:, :, 1] = (80 + (y * 1.1)).astype(np.uint8)
base[:, :, 2] = (100 + ((x ^ y) % 60)).astype(np.uint8)
Image.fromarray(base).save(os.path.join(d, "ref.png"))
Image.fromarray(base).save(os.path.join(d, "same.png"))

# Subtle +32 color shift (mirrors the NO_SIGNAL_MAP_COLOR regression caught earlier)
shifted = np.clip(base.astype(np.int32) + 32, 0, 255).astype(np.uint8)
Image.fromarray(shifted).save(os.path.join(d, "shifted.png"))

# Structural corruption over half the viewport
corrupt = base.copy()
corrupt[16:112, 16:112] = 255 - corrupt[16:112, 16:112]
Image.fromarray(corrupt).save(os.path.join(d, "corrupt.png"))

# Moving 3D pulse ring animation frame
anim = Image.fromarray(base.copy())
draw = ImageDraw.Draw(anim)
draw.ellipse([44, 44, 84, 84], outline=(240, 200, 90), width=3)
anim.save(os.path.join(d, "anim_t1.png"))
`,
          tmpDir,
        ],
        { encoding: 'utf8' }
      );

      const cmp = (a: string, b: string) =>
        JSON.parse(
          execFileSync('python', [IMAGE_QUALITY_PY, 'compare', path.join(tmpDir, a), path.join(tmpDir, b)], {
            encoding: 'utf8',
          })
        );
      const motion = (a: string, b: string) =>
        JSON.parse(
          execFileSync('python', [IMAGE_QUALITY_PY, 'motion', path.join(tmpDir, a), path.join(tmpDir, b)], {
            encoding: 'utf8',
          })
        );

      const identical = cmp('ref.png', 'same.png');
      expect(identical.ssim).toBe(1);
      expect(identical.mae).toBe(0);
      expect(identical.changedPxPct).toBe(0);

      const shifted = cmp('ref.png', 'shifted.png');
      expect(shifted.mae).toBeGreaterThan(25);
      expect(shifted.changedPxPct).toBeGreaterThan(80);

      const corrupt = cmp('ref.png', 'corrupt.png');
      expect(corrupt.ssim).toBeLessThan(0.8);

      expect(motion('ref.png', 'same.png').movingPixels).toBe(0);
      expect(motion('ref.png', 'anim_t1.png').movingPixels).toBeGreaterThan(100);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
