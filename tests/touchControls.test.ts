import { afterEach, describe, expect, it, vi } from 'vitest';
import { horizonRow, readsAsTilt, steadyRow } from '../src/map/touchControls';
import { aimAt, clearView } from '../src/ui/phoneLayout';

const FOV = 36.87;

describe('swiping on a tilted map', () => {
  /** How far the ground moves for one pixel of finger at this row, compared with the middle of a flat map. */
  const stretch = (row: number, pitch: number, h: number) => {
    const focal = h / 2 / Math.tan((FOV * Math.PI) / 360);
    const p = (pitch * Math.PI) / 180;
    return 1 / (Math.cos(p) * (1 - ((h / 2 - row) / focal) * Math.tan(p)) ** 2);
  };

  it('never moves the ground more than four times as far as on a flat map', () => {
    for (const pitch of [30, 50, 60, 71, 74]) expect(stretch(steadyRow(pitch, FOV, 780), pitch, 780)).toBeCloseTo(4, 3);
  });

  it('keeps the limit below the horizon and on the screen, up to the steepest tilt', () => {
    for (const pitch of [60, 71, 80, 85]) {
      const row = steadyRow(pitch, FOV, 780);
      expect(row).toBeGreaterThan(horizonRow(pitch, FOV, 780));
      expect(row).toBeLessThanOrEqual(780 * 0.85);
    }
  });

  it('leaves a map seen from above alone', () => {
    expect(steadyRow(0, FOV, 780)).toBe(-Infinity);
    expect(horizonRow(0, FOV, 780)).toBe(-Infinity);
  });
});

describe('telling a two-finger tilt from other gestures', () => {
  it('waits until the fingers have moved', () => {
    expect(readsAsTilt({ x: 0, y: -2 }, { x: 0, y: -3 })).toBeUndefined();
    expect(readsAsTilt({ x: 0, y: -9 }, { x: 0, y: 0 })).toBeUndefined();
  });

  it('accepts both fingers going the same way, up or down', () => {
    expect(readsAsTilt({ x: 1, y: -8 }, { x: -1, y: -7 })).toBe(true);
    expect(readsAsTilt({ x: 0, y: 9 }, { x: 2, y: 6 })).toBe(true);
  });

  it('refuses a pinch, a twist, a sideways slide and one finger alone', () => {
    expect(readsAsTilt({ x: 0, y: -8 }, { x: 0, y: 8 })).toBe(false);
    expect(readsAsTilt({ x: 8, y: -2 }, { x: -8, y: 2 })).toBe(false);
    expect(readsAsTilt({ x: 10, y: -3 }, { x: 10, y: -3 })).toBe(false);
    expect(readsAsTilt({ x: 0, y: -20 }, { x: 0, y: 0 })).toBe(false);
  });
});

describe('aiming at the part of the map a panel leaves in view', () => {
  afterEach(() => vi.unstubAllGlobals());
  const screen = (kind: 'phone' | 'short' | 'desktop') =>
    vi.stubGlobal('window', {
      matchMedia: (q: string) => ({ matches: kind === (q.startsWith('((width < 48rem)') ? 'phone' : 'short') }),
    });

  it('aims above the sheet on an upright phone', () => {
    screen('phone');
    const view = clearView(390, 664, 312)!;
    const [x, y] = aimAt(view, 390, 664, -300);
    expect(x).toBe(0);
    expect(332 + y).toBeGreaterThan(view.top);
    expect(332 + y).toBeLessThan(view.bottom);
  });

  it('does not aim close to the horizon', () => {
    screen('phone');
    const [, y] = aimAt(clearView(390, 664, 312)!, 390, 664, 232);
    expect(y).toBe(-50);
  });

  it('aims beside the panel on a phone on its side, and changes nothing on a computer', () => {
    screen('short');
    expect(aimAt(clearView(740, 360, 312)!, 740, 360, -300)[0]).toBeGreaterThan(100);
    screen('desktop');
    expect(clearView(1366, 768, 312)).toBeNull();
  });
});
