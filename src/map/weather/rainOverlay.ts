import type * as maplibregl from 'maplibre-gl';
import { lightningAt, rainInView, rainShareAtZoom, type WeatherLook } from './weatherLook';

export interface RainBudget {
  /** Raindrops in the heaviest weather on a 1-megapixel view. */
  rainDrops: number;
  /** Rain redraws per second. */
  rainFps: number;
}

/** Nearest and farthest drop, in metres from the viewer. */
const NEAR_M = 2.5;
const FAR_M = 30;
/** How long the "shutter" stays open: the length of a streak. */
const STREAK_S = 1 / 30;
/** Drops leave the view this far outside its edge before they come back in on the other side. */
const EDGE = 1.12;
/** Far, middle and near drops: up to this distance, line width in px, strength. */
const DEPTHS = [
  { to: 7, width: 1.6, alpha: 0.44 },
  { to: 15, width: 1.15, alpha: 0.38 },
  { to: FAR_M, width: 0.9, alpha: 0.32 },
] as const;

/**
 * Falling rain on its own see-through canvas, above the map and below its labels.
 *
 * The 3D map does not have to be drawn again for the rain to move. That matters on weak devices, where
 * the map stands still between movements because every redraw of it is slow.
 */
export class RainOverlay {
  private readonly canvas = document.createElement('canvas');
  private readonly ctx = this.canvas.getContext('2d');
  private puff: HTMLCanvasElement | null = null;
  /** Per drop: across and up the view from -EDGE to EDGE, and distance in metres. */
  private drops = new Float32Array(0);
  private width = 0;
  private height = 0;
  private ratio = 1;
  private raf: number | null = null;
  private last = 0;
  private look: WeatherLook | null = null;
  /** What is on screen now; it glides towards `look`. */
  private now = { drops: 0, east: 0, north: 0, fall: 9, mist: 0 };
  private budget: RainBudget = { rainDrops: 0, rainFps: 30 };
  private darkInk = false;
  private hidden = false;

  constructor(private readonly map: maplibregl.Map) {
    this.canvas.className = 'weather-rain';
    this.canvas.setAttribute('aria-hidden', 'true');
    map.getCanvas().after(this.canvas);
    map.on('resize', this.fit);
    map.on('move', this.wake);
    this.fit();
  }

  set(look: WeatherLook, budget: RainBudget, darkInk: boolean, hidden: boolean): void {
    this.look = look;
    this.budget = budget;
    this.darkInk = darkInk;
    this.hidden = hidden;
    this.fit();
    this.wake();
  }

  destroy(): void {
    this.stop();
    this.map.off('resize', this.fit);
    this.map.off('move', this.wake);
    this.canvas.remove();
  }

  private fit = (): void => {
    const box = this.map.getCanvas();
    this.width = box.clientWidth;
    this.height = box.clientHeight;
    // Thin moving lines need no fine pixels, and a small canvas is quick to clear and lay over the map
    const cap = this.budget.rainFps >= 40 ? 1.5 : this.budget.rainFps >= 25 ? 1 : 0.75;
    this.ratio = Math.min(window.devicePixelRatio || 1, cap);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    const w = Math.max(1, Math.round(this.width * this.ratio));
    const h = Math.max(1, Math.round(this.height * this.ratio));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    const area = Math.max(0.45, Math.min(1.5, (this.width * this.height) / 1_000_000));
    const count = Math.round(this.budget.rainDrops * area);
    if (count * 3 !== this.drops.length) {
      const old = this.drops;
      this.drops = new Float32Array(count * 3);
      this.drops.set(old.subarray(0, this.drops.length));
      for (let i = old.length; i < this.drops.length; i += 3) this.scatter(i, Math.random());
    }
  };

  private scatter(i: number, depth: number): void {
    this.drops[i] = (Math.random() * 2 - 1) * EDGE;
    this.drops[i + 1] = (Math.random() * 2 - 1) * EDGE;
    this.drops[i + 2] = NEAR_M + (FAR_M - NEAR_M) * depth;
  }

  private wanted(): number {
    return this.look && !this.hidden ? this.look.drops * rainShareAtZoom(this.map.getZoom()) : 0;
  }

  private wake = (): void => {
    if (this.raf !== null || !this.ctx || this.wanted() < 0.01) return;
    this.last = 0;
    this.canvas.style.display = 'block';
    this.raf = requestAnimationFrame(this.frame);
  };

  private stop(): void {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.now.drops = 0;
    this.canvas.style.display = 'none';
  }

  /** The browser stops calling this by itself while the tab is in the background. */
  private frame = (t: number): void => {
    const { ctx, look } = this;
    if (!ctx || !look) return;
    this.raf = requestAnimationFrame(this.frame);
    if (this.last && t - this.last < 1000 / this.budget.rainFps - 2) return;
    const dt = this.last ? Math.min(0.1, (t - this.last) / 1000) : 1 / 60;
    this.last = t;

    const wanted = this.wanted();
    const { now } = this;
    const step = 1 - Math.exp(-dt / 0.45);
    const surge =
      1 + look.gusts * (0.65 * Math.sin(t * 0.00071) + 0.35 * Math.sin(t * 0.0019 + 1.3));
    now.drops += (wanted - now.drops) * step;
    now.east += (look.wind[0] * surge - now.east) * step;
    now.north += (look.wind[1] * surge - now.north) * step;
    now.fall += (look.fall - now.fall) * step;
    now.mist += (look.mist * Math.min(1, wanted * 2) - now.mist) * step;
    if (wanted < 0.01 && now.drops < 0.01) {
      this.stop();
      return;
    }

    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const [vx, vy, vz] = rainInView(now.east, now.north, now.fall, this.map.getBearing(), this.map.getPitch());
    this.drawLightning(ctx, t / 1000, look.lightningEvery, wanted);
    this.drawMist(ctx, t / 1000, vx);
    this.drawDrops(ctx, dt, vx, vy, vz);
  };

  private drawDrops(ctx: CanvasRenderingContext2D, dt: number, vx: number, vy: number, vz: number): void {
    const { drops, width, height } = this;
    const count = Math.min(drops.length / 3, Math.round((drops.length / 3) * this.now.drops));
    // Same angle of view as the map, so the rain leans and spreads with it
    const focal = (0.5 * height) / Math.tan((this.map.getVerticalFieldOfView() * Math.PI) / 360);
    const halfW = width / 2 / focal;
    const halfH = height / 2 / focal;
    const cx = width / 2;
    const cy = height / 2;
    const ink = this.darkInk ? '52, 74, 98' : '208, 226, 242';
    const strength = this.darkInk ? 1.05 : 1;

    for (let i = 0; i < count * 3; i += 3) {
      const z = drops[i + 2] + vz * dt;
      let x = drops[i] * drops[i + 2] * halfW + vx * dt;
      let y = drops[i + 1] * drops[i + 2] * halfH + vy * dt;
      if (z > FAR_M || z < NEAR_M) {
        this.scatter(i, z > FAR_M ? Math.random() * 0.12 : 1 - Math.random() * 0.12);
        continue;
      }
      x /= z * halfW;
      y /= z * halfH;
      if (y < -EDGE || y > EDGE) {
        x = (Math.random() * 2 - 1) * EDGE;
        y = y < 0 ? EDGE : -EDGE;
      }
      if (x < -EDGE) x += EDGE * 2;
      else if (x > EDGE) x -= EDGE * 2;
      drops[i] = x;
      drops[i + 1] = y;
      drops[i + 2] = z;
    }

    let from = 0;
    for (const depth of DEPTHS) {
      ctx.beginPath();
      for (let i = 0; i < count * 3; i += 3) {
        const z = drops[i + 2];
        if (z < from || z >= depth.to) continue;
        const x = drops[i] * z * halfW;
        const y = drops[i + 1] * z * halfH;
        const tailZ = Math.max(1, z - vz * STREAK_S);
        ctx.moveTo(cx + (x / z) * focal, cy - (y / z) * focal);
        ctx.lineTo(cx + ((x - vx * STREAK_S) / tailZ) * focal, cy - ((y - vy * STREAK_S) / tailZ) * focal);
      }
      ctx.lineWidth = depth.width;
      ctx.strokeStyle = `rgba(${ink}, ${Math.min(0.6, depth.alpha * strength)})`;
      ctx.stroke();
      from = depth.to;
    }
  }

  /** Soft veils blown across the view. Left out where every filled pixel counts. */
  private drawMist(ctx: CanvasRenderingContext2D, seconds: number, windRight: number): void {
    if (this.now.mist < 0.05 || this.budget.rainFps < 25) return;
    const { width, height } = this;
    const puff = (this.puff ??= makePuff());
    const sheets = Math.ceil(this.now.mist);
    const w = Math.max(width, height) * 1.1;
    const h = height * 0.55;
    const speed = Math.sign(windRight || 1) * (0.05 + Math.min(0.2, Math.abs(windRight) * 0.012));
    for (let i = 0; i < sheets; i++) {
      const lane = (i * 0.618) % 1;
      const across = (((lane + seconds * speed * (0.7 + 0.6 * lane)) % 1) + 1) % 1;
      ctx.globalAlpha = 0.09 * Math.min(1, this.now.mist - i);
      ctx.drawImage(puff, across * (width + w) - w, ((i * 0.37) % 1) * height - h * 0.4, w, h);
    }
    ctx.globalAlpha = 1;
  }

  private drawLightning(ctx: CanvasRenderingContext2D, seconds: number, every: number, share: number): void {
    const { glow, place } = lightningAt(seconds, every);
    const alpha = glow * 0.2 * share;
    if (alpha < 0.005) return;
    const x = this.width * (0.1 + 0.8 * place);
    const reach = Math.max(this.width, this.height) * 0.75;
    const g = ctx.createRadialGradient(x, 0, 0, x, 0, reach);
    g.addColorStop(0, `rgba(214, 226, 255, ${alpha})`);
    g.addColorStop(1, 'rgba(214, 226, 255, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, this.width, this.height);
  }
}

function makePuff(): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const ctx = c.getContext('2d');
  if (ctx) {
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(196, 210, 222, 1)');
    g.addColorStop(0.5, 'rgba(196, 210, 222, 0.42)');
    g.addColorStop(1, 'rgba(196, 210, 222, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);
  }
  return c;
}
