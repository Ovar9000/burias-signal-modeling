import { useEffect, useId, useRef, useState } from 'react';
import type { FeedHop } from '../types/rf';
import { FEED_STATUS, formatKm } from '../ui/feedText';

const HEIGHT = 178;
const PAD = { top: 14, right: 14, bottom: 22, left: 46 };

function niceStep(max: number): number {
  for (const s of [20, 50, 100, 200, 500]) if (max / s <= 4) return s;
  return 1000;
}

/**
 * Side view of one beam: the ground and sea it crosses (with Earth's curve), and the space around
 * the beam that has to stay open.
 */
export function PathProfile({ hop }: { hop: FeedHop }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(560);
  const [hover, setHover] = useState<number | null>(null);
  const clipId = useId();

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const obs = new ResizeObserver(() => setWidth(Math.max(260, el.clientWidth)));
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const a = hop.analysis;
  const s = a.samples;
  const km = a.distanceKm;
  const plotW = width - PAD.left - PAD.right;
  const plotH = HEIGHT - PAD.top - PAD.bottom;
  const top = s.reduce((m, p) => Math.max(m, p.effectiveTerrainM, p.fresnelUpperM), 20) * 1.1;
  const x = (d: number) => PAD.left + (d / km) * plotW;
  const y = (m: number) => PAD.top + plotH - (Math.max(0, m) / top) * plotH;

  const line = (get: (p: (typeof s)[number]) => number, from = s) =>
    from.map((p) => `${x(p.distanceKm).toFixed(1)},${y(get(p)).toFixed(1)}`).join('L');
  const base = `L${x(km)},${y(0)}L${x(0)},${y(0)}Z`;
  const land = `M${line((p) => p.effectiveTerrainM)}${base}`;
  const sea = `M${line((p) => p.earthBulgeM)}${base}`;
  const openSpace = `M${line((p) => p.fresnelUpperM)}L${line((p) => p.fresnelLowerM, [...s].reverse())}Z`;

  const step = niceStep(top);
  const ticks: number[] = [];
  for (let m = 0; m <= top; m += step) ticks.push(m);

  const color = FEED_STATUS[a.status].color;
  const p = hover === null ? null : (s[hover] ?? null);
  const blockAt = s[Math.round((a.worstObstructionKm / km) * (s.length - 1))];

  return (
    <div ref={wrapRef} className="relative w-full select-none">
      <svg
        width={width}
        height={HEIGHT}
        role="img"
        aria-label={`Side view from ${hop.from.shortName} to ${hop.to.shortName}, ${formatKm(km)}. ${
          FEED_STATUS[a.status].label
        }.`}
        onPointerMove={(e) => {
          const f = (e.clientX - e.currentTarget.getBoundingClientRect().left - PAD.left) / plotW;
          setHover(f < 0 || f > 1 ? null : Math.round(f * (s.length - 1)));
        }}
        onPointerLeave={() => setHover(null)}
        className="block"
      >
        <defs>
          <clipPath id={clipId}>
            <rect x={PAD.left} y={PAD.top - 6} width={plotW} height={plotH + 6} />
          </clipPath>
        </defs>
        {ticks.map((m) => (
          <g key={m}>
            <line x1={PAD.left} x2={width - PAD.right} y1={y(m)} y2={y(m)} stroke="var(--glass-border)" />
            <text x={PAD.left - 8} y={y(m) + 3.5} textAnchor="end" fontSize="11" fill="var(--ink-muted)">
              {m} m
            </text>
          </g>
        ))}
        <g clipPath={`url(#${clipId})`}>
          <path d={land} fill="var(--chart-land)" />
          <path d={sea} fill="var(--chart-sea)" />
          <path d={openSpace} fill={color} opacity="0.2" />
          <path d={`M${line((q) => q.losHeightM)}`} stroke={color} strokeWidth="2" fill="none" />
        </g>
        {[s[0], s[s.length - 1]].map((q, i) => (
          <g key={i}>
            <line
              x1={x(q.distanceKm)}
              x2={x(q.distanceKm)}
              y1={y(q.effectiveTerrainM)}
              y2={y(q.losHeightM)}
              stroke="var(--ink-primary)"
              strokeWidth="2"
            />
            <circle cx={x(q.distanceKm)} cy={y(q.losHeightM)} r="4" fill="var(--ink-primary)" />
          </g>
        ))}
        {a.status !== 'clear' && a.worstObstructionDeficitM > 0 && blockAt && (
          <circle
            cx={x(a.worstObstructionKm)}
            cy={y(blockAt.effectiveTerrainM)}
            r="6"
            fill="none"
            stroke={color}
            strokeWidth="2"
          />
        )}
        {p && (
          <line
            x1={x(p.distanceKm)}
            x2={x(p.distanceKm)}
            y1={y(p.losHeightM)}
            y2={y(p.effectiveTerrainM)}
            stroke="var(--ink-primary)"
            strokeDasharray="2 3"
          />
        )}
        <text x={PAD.left} y={HEIGHT - 5} fontSize="11.5" fill="var(--ink-secondary)">
          {hop.from.shortName}
        </text>
        <text x={width - PAD.right} y={HEIGHT - 5} textAnchor="end" fontSize="11.5" fill="var(--ink-secondary)">
          {hop.to.shortName}
        </text>
      </svg>
      {p && (
        <div
          className="pointer-events-none absolute top-0 px-2 py-1 rounded-[7px] text-[11.5px] leading-snug bg-[var(--glass-bg-strong)] border border-[var(--glass-border-strong)] whitespace-nowrap"
          style={
            x(p.distanceKm) > width / 2
              ? { right: width - x(p.distanceKm) + 10 }
              : { left: x(p.distanceKm) + 10 }
          }
        >
          <div className="text-[var(--ink-primary)] font-medium">
            {p.losHeightM >= p.effectiveTerrainM
              ? `Beam passes ${Math.round(p.losHeightM - p.effectiveTerrainM)} m above ${
                  p.terrainAmslM > 0.5 ? 'the ground' : 'the sea'
                }`
              : `Ground is ${Math.round(p.effectiveTerrainM - p.losHeightM)} m above the beam`}
          </div>
          <div className="text-[var(--ink-muted)]">
            {formatKm(p.distanceKm)} from {hop.from.shortName}
          </div>
        </div>
      )}
    </div>
  );
}
