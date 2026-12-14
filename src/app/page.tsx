import Link from "next/link";
import { repoSummaries } from "@/lib/queries";
import { ScoreRing, Trend, timeAgo } from "@/components/ui";

export const dynamic = "force-dynamic";

export default function Portfolio() {
  const repos = repoSummaries().sort((a, b) => (a.latest?.score ?? 101) - (b.latest?.score ?? 101));
  const scored = repos.filter((r) => r.latest?.score != null);
  const avg = scored.length ? Math.round(scored.reduce((s, r) => s + (r.latest!.score ?? 0), 0) / scored.length) : null;
  const crit = repos.reduce((s, r) => s + r.openCritical, 0);

  return (
    <div className="space-y-8">
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold">Portfolio</h1>
          <p className="text-sm text-muted">Every connected repo, worst score first.</p>
        </div>
        <Link href="/repos" className="btn-primary">Add repo</Link>
      </div>

      <div className="grid grid-cols-3 gap-4">
        <Stat label="Portfolio score" value={avg ?? "–"} />
        <Stat label="Open criticals" value={crit} danger={crit > 0} />
        <Stat label="Repos" value={repos.length} />
      </div>

      {repos.length === 0 ? (
        <div className="card p-10 text-center text-sm text-muted">
          No repos yet. <Link href="/repos" className="text-accent">Connect GitHub or add a local folder</Link> to run the first scan.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {repos.map((r) => (
            <Link key={r.id} href={`/repos/${r.id}`} className="card flex items-center gap-4 p-4 hover:border-accent/50">
              <ScoreRing score={r.latest?.status === "done" ? r.latest.score : null} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{r.full_name}</div>
                <div className="mt-1 flex items-center gap-3 text-xs text-muted">
                  <Trend now={r.latest?.score} before={r.previousScore} />
                  {r.openCritical > 0 && <span className="font-medium text-crit">{r.openCritical} critical</span>}
                  <span>{r.latest?.status === "running" || r.latest?.status === "queued" ? "scanning…" : timeAgo(r.latest?.finished_at)}</span>
                </div>
                <div className="mt-1 text-xs text-muted">{r.source === "local" ? "Local folder" : (r.language ?? "GitHub")}{r.private ? " · private" : ""}</div>
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, danger }: { label: string; value: React.ReactNode; danger?: boolean }) {
  return (
    <div className="card p-4">
      <div className="text-xs uppercase tracking-wide text-muted">{label}</div>
      <div className={`mt-1 text-3xl font-semibold tabular-nums ${danger ? "text-crit" : ""}`}>{value}</div>
    </div>
  );
}
