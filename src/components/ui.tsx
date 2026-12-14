import type { Severity } from "@/lib/db";

export function scoreColor(score: number | null | undefined) {
  if (score == null) return "text-muted";
  if (score >= 80) return "text-good";
  if (score >= 50) return "text-med";
  return "text-crit";
}

export function ScoreRing({ score, size = 72 }: { score: number | null | undefined; size?: number }) {
  const r = size / 2 - 5;
  const c = 2 * Math.PI * r;
  const pct = score == null ? 0 : score / 100;
  return (
    <div className={`relative ${scoreColor(score)}`} style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="#ece9e2" strokeWidth={6} />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={6}
          strokeDasharray={`${c * pct} ${c}`}
          strokeLinecap="round"
        />
      </svg>
      <span className="absolute inset-0 grid place-items-center text-lg font-semibold tabular-nums">{score ?? "–"}</span>
    </div>
  );
}

const SEV_STYLE: Record<Severity, string> = {
  critical: "bg-crit/10 text-crit border-crit/25",
  high: "bg-high/10 text-high border-high/25",
  medium: "bg-med/10 text-med border-med/25",
  low: "bg-stone-100 text-low border-line",
};

export function SeverityBadge({ severity }: { severity: Severity }) {
  return (
    <span className={`inline-block rounded-md border px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${SEV_STYLE[severity]}`}>
      {severity}
    </span>
  );
}

export function Trend({ now, before }: { now: number | null | undefined; before: number | null | undefined }) {
  if (now == null || before == null || now === before) return <span className="text-muted">·</span>;
  const up = now > before;
  return (
    <span className={up ? "text-good" : "text-crit"} title={`was ${before}`}>
      {up ? "▲" : "▼"} {Math.abs(now - before)}
    </span>
  );
}

export function timeAgo(iso: string | null | undefined) {
  if (!iso) return "never";
  const t = new Date(iso.includes("T") ? iso : iso.replace(" ", "T") + "Z").getTime();
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function Sparkline({ values }: { values: number[] }) {
  if (values.length < 2) return null;
  const w = 220;
  const h = 48;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - (v / 100) * (h - 4) - 2}`).join(" ");
  return (
    <svg width={w} height={h} className="text-accent" aria-label="Score history">
      <polyline points={pts} fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round" />
    </svg>
  );
}
