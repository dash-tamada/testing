import type { ModuleRunRow } from "@/lib/db";
import { scoreColor, timeAgo } from "@/components/ui";

export function ModuleCards({
  options,
  runs,
  upcoming = [],
}: {
  options: { id: string; name: string; description: string }[];
  runs: (ModuleRunRow & { finished_at?: string | null })[];
  upcoming?: string[];
}) {
  const summaries = runs.filter((r) => r.summary);
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {options.map((m) => {
          const r = runs.find((x) => x.module === m.id);
          return (
            <div key={m.id} className="card p-3 text-sm" title={m.description}>
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-medium">{m.name}</span>
                <span className={`text-lg font-semibold tabular-nums ${scoreColor(r?.score)}`}>{r?.status === "done" ? r.score : "–"}</span>
              </div>
              <div className={`text-xs ${r?.status === "failed" ? "text-crit" : "text-muted"}`} title={r?.error ?? undefined}>
                {!r
                  ? "not run yet"
                  : r.status === "failed"
                    ? `failed: ${r.error?.slice(0, 80)}`
                    : r.status === "skipped"
                      ? `skipped: ${r.error?.slice(0, 80)}`
                      : `${(r.duration_ms ?? 0) / 1000}s${r.finished_at ? ` · ${timeAgo(r.finished_at)}` : ""}`}
              </div>
            </div>
          );
        })}
        {upcoming.map((name) => (
          <div key={name} className="card p-3 text-sm opacity-50">
            <div className="font-medium">{name}</div>
            <div className="text-xs text-muted">coming in a later phase</div>
          </div>
        ))}
      </div>
      {summaries.map((r) => {
        const warn = r.summary!.startsWith("Warning:");
        return (
          <div key={r.id} className={`card p-4 text-sm ${warn ? "border-crit" : ""}`}>
            <div className={`mb-1 text-xs font-semibold uppercase tracking-wide ${warn ? "text-crit" : "text-muted"}`}>
              {options.find((o) => o.id === r.module)?.name} · {warn ? "warning" : r.module === "structure" ? "Claude architecture notes" : "run notes"}
            </div>
            <p className={`whitespace-pre-wrap leading-relaxed ${warn ? "text-crit" : ""}`}>{r.summary}</p>
          </div>
        );
      })}
    </div>
  );
}
