import { describe, expect, it } from 'vitest';
import {
  lightningAt,
  rainInView,
  rainShareAtZoom,
  skyFor,
  STORM_CENTER,
  WEATHER_LOOKS,
} from '../src/map/weather/weatherLook';
import { BURIAS_CENTER } from '../src/rf/constants';

const { clear, shower, monsoon, typhoon } = WEATHER_LOOKS;

describe('What each weather looks like', () => {
  it('leaves the map exactly as it was in clear weather', () => {
    expect([clear.drops, clear.clouds, clear.sea, clear.gloom, clear.mist, clear.lightningEvery]).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
    // The colours the map had before there was weather to see
    expect(skyFor('dark', clear.gloom)).toMatchObject({
      'sky-color': '#050e19',
      'horizon-color': '#385f7c',
      'fog-color': '#142c40',
    });
    expect(skyFor('light', clear.gloom)).toMatchObject({
      'sky-color': '#5c9cd1',
      'horizon-color': '#f4efe6',
      'fog-color': '#cde0ed',
    });
  });

  it('gets worse from rain to monsoon to typhoon', () => {
    const wind = (w: typeof clear) => Math.hypot(...w.wind);
    for (const [milder, worse] of [
      [clear, shower],
      [shower, monsoon],
      [monsoon, typhoon],
    ]) {
      for (const key of ['drops', 'clouds', 'sea', 'gloom'] as const) expect(worse[key]).toBeGreaterThan(milder[key]);
      expect(wind(worse)).toBeGreaterThan(wind(milder));
    }
  });

  it('blows the way the wind blows here', () => {
    // The habagat comes from the south-west
    expect(monsoon.wind[0]).toBeGreaterThan(0);
    expect(monsoon.wind[1]).toBeGreaterThan(0);
    // A typhoon turns counterclockwise: seen from its centre, the wind at the island goes to the left
    const east = BURIAS_CENTER.lng - STORM_CENTER.lng;
    const north = BURIAS_CENTER.lat - STORM_CENTER.lat;
    const turning = east * typhoon.wind[1] - north * typhoon.wind[0];
    expect(turning / (Math.hypot(east, north) * Math.hypot(...typhoon.wind))).toBeGreaterThan(0.85);
  });
});

describe('Rain as the viewer sees it', () => {
  it('falls down the screen at eye level and away from the viewer when looking straight down', () => {
    const [, upLevel, awayLevel] = rainInView(0, 0, 9, 0, 90);
    expect(upLevel).toBeCloseTo(-9);
    expect(awayLevel).toBeCloseTo(0);
    const [, upDown, awayDown] = rainInView(0, 0, 9, 0, 0);
    expect(upDown).toBeCloseTo(0);
    expect(awayDown).toBeCloseTo(9);
  });

  it('leans with the wind, whichever way the map is turned', () => {
    expect(rainInView(5, 0, 9, 0, 80)[0]).toBeCloseTo(5); // facing north, a wind to the east goes right
    expect(rainInView(5, 0, 9, 180, 80)[0]).toBeCloseTo(-5); // facing south, left
    expect(rainInView(5, 0, 9, 90, 80)[0]).toBeCloseTo(0); // facing east, straight ahead
  });

  it('gives way to the clouds when zoomed far out', () => {
    expect(rainShareAtZoom(6.9)).toBe(0);
    expect(rainShareAtZoom(12)).toBe(1);
  });
});

describe('Lightning', () => {
  it('never flickers: single soft glows, seconds apart', () => {
    for (const every of [monsoon.lightningEvery, typhoon.lightningEvery]) {
      const starts: number[] = [];
      let before = 0;
      for (let t = 0; t < 600; t += 1 / 60) {
        const { glow, place } = lightningAt(t, every);
        expect(glow).toBeLessThanOrEqual(1);
        expect(place).toBeGreaterThanOrEqual(0);
        expect(place).toBeLessThan(1);
        if (glow > 0 && before === 0) starts.push(t);
        before = glow;
      }
      expect(starts.length).toBeGreaterThan(600 / every - 2);
      const gaps = starts.slice(1).map((t, i) => t - starts[i]);
      expect(Math.min(...gaps)).toBeGreaterThan(3);
    }
    expect(lightningAt(3, 0).glow).toBe(0);
  });
});
