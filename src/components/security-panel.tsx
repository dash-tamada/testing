import type { ModuleRunRow } from "@/lib/db";

type Verdict = "pass" | "warn" | "fail" | "skip";
interface Check { name: string; verdict: Verdict; detail: string }
interface Category { key: string; label: string; checks: Check[] }
interface SecurityReport { grade: string; pct: number; unverified: boolean; categories: Category[] }

const GRADE_COLOR: Record<string, string> = { A: "text-good", B: "text-good", C: "text-high", D: "text-high", E: "text-crit", F: "text-crit" };
const MARK: Record<Verdict, { sym: string; cls: string }> = {
  pass: { sym: "✓", cls: "text-good" },
  warn: { sym: "!", cls: "text-high" },
  fail: { sym: "✕", cls: "text-crit" },
  skip: { sym: "–", cls: "text-muted" },
};

/** Security strength grade + per-category hardening checks for one scan. */
export function SecurityPanel({ run }: { run: ModuleRunRow | undefined }) {
  if (!run?.data) return null;
  let r: SecurityReport;
  try {
    r = JSON.parse(run.data) as SecurityReport;
  } catch {
    return null;
  }
  if (!r.categories) return null;

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center gap-4 border-b border-line px-4 py-3">
        <div className={`text-4xl font-bold tabular-nums ${GRADE_COLOR[r.grade] ?? "text-muted"}`}>{r.grade}</div>
        <div>
          <div className="font-semibold">Security strength</div>
          <div className="text-sm text-muted">
            Hardening score {r.pct}/100 from attack-style probes
            {r.unverified && <span className="ml-2 rounded bg-high/10 px-1.5 py-0.5 text-xs font-medium text-high">Mode B · unverified host</span>}
          </div>
        </div>
      </div>
      <div className="grid gap-px bg-line sm:grid-cols-2 lg:grid-cols-3">
        {r.categories.map((c) => (
          <div key={c.key} className="bg-white p-3">
            <div className="mb-1.5 text-sm font-semibold">{c.label}</div>
            <ul className="space-y-1 text-xs">
              {c.checks.length === 0 && <li className="text-muted">No checks ran.</li>}
              {c.checks.map((ch, i) => (
                <li key={i} className="flex gap-1.5">
                  <span className={`font-bold ${MARK[ch.verdict].cls}`} title={ch.verdict}>{MARK[ch.verdict].sym}</span>
                  <span className="min-w-0">
                    <span className="font-medium">{ch.name}</span>
                    {ch.detail && <span className="text-muted"> — {ch.detail}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}
