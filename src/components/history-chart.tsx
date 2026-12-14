/** Score over time with each scan as a point; Critical counts as red ticks. Server-rendered SVG. */
export function HistoryChart({ points }: { points: { id: number; score: number; crit: number; at: string; trigger: string }[] }) {
  if (points.length < 2) return null;
  const W = 720;
  const H = 160;
  const pad = { l: 32, r: 12, t: 10, b: 24 };
  const x = (i: number) => pad.l + (i * (W - pad.l - pad.r)) / (points.length - 1);
  const y = (s: number) => pad.t + ((100 - s) * (H - pad.t - pad.b)) / 100;
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.score).toFixed(1)}`).join(" ");
  const ticks = [0, 40, 80, 100];
  const labelEvery = Math.ceil(points.length / 8);
  const sameDay = new Set(points.map((p) => p.at.slice(0, 10))).size === 1;
  return (
    <div className="card p-4">
      <div className="mb-2 flex items-center gap-3 text-sm">
        <span className="font-semibold">Score history</span>
        <span className="text-xs text-muted">last {points.length} scans · dashed line: Critical cap (40)</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label={`Score history, latest ${points.at(-1)!.score}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="currentColor" className={t === 40 ? "text-crit/40" : "text-line"} strokeDasharray={t === 40 ? "4 4" : undefined} />
            <text x={pad.l - 6} y={y(t) + 3} textAnchor="end" fontSize="10" className="fill-muted">{t}</text>
          </g>
        ))}
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2" className="text-accent" />
        {points.map((p, i) => (
          <g key={p.id}>
            <circle cx={x(i)} cy={y(p.score)} r={p.crit ? 4 : 3} className={p.crit ? "fill-crit" : "fill-accent"}>
              <title>{`#${p.id} · ${p.score}/100 · ${p.crit} Critical · ${p.trigger} · ${p.at}`}</title>
            </circle>
            {i % labelEvery === 0 && <text x={x(i)} y={H - 6} textAnchor="middle" fontSize="10" className="fill-muted">{sameDay ? `#${p.id}` : p.at.slice(5, 10)}</text>}
          </g>
        ))}
      </svg>
    </div>
  );
}
