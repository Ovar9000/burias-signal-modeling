import { describe, expect, it, vi } from 'vitest';
import { shrinkDemForDrawing } from '../src/map/mapQuality';
import { buildNoiseTile } from '../src/map/oceanWater';
import { detectTier, FrameGovernor, pixelRatioFor, profileFor, resolveTier } from '../src/perf/quality';
import type { DemGrid } from '../src/rf/demLoader';

const pc = (renderer: string, cores = 8, memoryGb = 8) =>
  detectTier({ renderer, cores, memoryGb, mobile: false });
const phone = (renderer: string) => detectTier({ renderer, cores: 8, memoryGb: 8, mobile: true });

describe('picking a quality level from the graphics chip', () => {
  it.each([
    ['ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'low'],
    ['ANGLE (Intel, Intel(R) HD Graphics 520 (0x00001916) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'low'],
    ['ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A6) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'medium'],
    ['ANGLE (NVIDIA, NVIDIA GeForce 940MX (0x0000134D) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'low'],
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'high'],
    ['ANGLE (AMD, AMD Radeon(TM) R5 Graphics (0x00009874) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'low'],
    ['ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11 vs_5_0 ps_5_0, D3D11)', 'floor'],
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', 'floor'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', 'high'],
    ['', 'medium'],
  ])('%s -> %s', (renderer, tier) => {
    expect(pc(renderer)).toBe(tier);
  });

  it('keeps phones at medium or below, whatever the chip', () => {
    expect(phone('Adreno (TM) 740')).toBe('medium');
    expect(phone('Adreno (TM) 506')).toBe('low');
    expect(phone('Mali-G52')).toBe('low');
    expect(phone('Apple GPU')).toBe('medium');
    expect(phone('')).toBe('low');
  });

  it('takes a small processor or little memory into account', () => {
    const rtx = 'NVIDIA GeForce RTX 3060';
    expect(pc(rtx, 2, 8)).toBe('low');
    expect(pc(rtx, 4, 4)).toBe('medium');
  });

  it('lets the viewer override it, and remembers a device that stuttered', () => {
    expect(resolveTier('auto', 'high', null)).toBe('high');
    expect(resolveTier('auto', 'high', 'low')).toBe('low');
    expect(resolveTier('auto', 'low', 'medium')).toBe('low');
    expect(resolveTier('smooth', 'high', null)).toBe('low');
    expect(resolveTier('sharp', 'low', 'floor')).toBe('high');
  });
});

describe('canvas size', () => {
  it('never exceeds the screen or the pixel budget', () => {
    expect(pixelRatioFor(profileFor('high'), 1, 1920, 1080)).toBe(1);
    const low = profileFor('low');
    const ratio = pixelRatioFor(low, 3, 1920, 1080);
    expect(ratio * ratio * 1920 * 1080).toBeLessThanOrEqual(low.maxCanvasPixels * 1.03);
    expect(pixelRatioFor(low, 3, 390, 844)).toBe(1.5);
  });
});

describe('stutter watch', () => {
  const play = (gapMs: number, seconds: number, active = true) => {
    const onSlow = vi.fn();
    const governor = new FrameGovernor(onSlow);
    for (let t = 0; t < seconds * 1000; t += gapMs) governor.frame(t, active);
    return onSlow.mock.calls.length;
  };

  it('leaves a smooth map alone', () => expect(play(16.7, 20)).toBe(0));
  it('steps down when frames stay slow', () => expect(play(60, 4)).toBe(1));
  it('steps down at once when it is very slow', () => expect(play(200, 2)).toBe(1));
  it('does not judge a map nobody is moving', () => expect(play(200, 10, false)).toBe(0));

  it('does not mistake a calm idle animation for stutter', () => {
    const onSlow = vi.fn();
    const governor = new FrameGovernor(onSlow);
    for (let t = 0; t < 10_000; t += 50) governor.frame(t, true, 50);
    expect(onSlow).not.toHaveBeenCalled();
  });
});

describe('half-size ground for drawing', () => {
  const grid = (width: number, height: number, cells: number[]): DemGrid =>
    ({ width, height, elevations: Float32Array.from(cells) }) as DemGrid;

  it('keeps the shore where it is and averages only the land', () => {
    // Left block: half sea, half beach. Right block: one stray land cell in the sea.
    const out = shrinkDemForDrawing(grid(4, 2, [0, 10, 0, 0, 0, 20, 0, 8]), 2);
    expect([out.width, out.height]).toEqual([2, 1]);
    expect(Array.from(out.elevations)).toEqual([15, 0]);
  });

  it('hands back the full data untouched for strong devices', () => {
    const full = grid(2, 2, [1, 2, 3, 4]);
    expect(shrinkDemForDrawing(full, 1)).toBe(full);
  });
});

describe('sea noise', () => {
  it('repeats without a visible seam', () => {
    const tile = buildNoiseTile();
    const size = Math.sqrt(tile.length / 4);
    expect(Number.isInteger(size)).toBe(true);
    let inside = 0;
    let across = 0;
    for (let y = 0; y < size; y++) {
      const at = (x: number) => tile[(y * size + x) * 4];
      inside += Math.abs(at(size / 2) - at(size / 2 - 1));
      across += Math.abs(at(0) - at(size - 1));
    }
    expect(across).toBeLessThan(inside * 2 + size * 0.01 * 255);
  });
});
