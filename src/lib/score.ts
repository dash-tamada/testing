import type { Severity } from "@/lib/db";

export const PENALTY: Record<Severity, number> = { critical: 25, high: 8, medium: 3, low: 1 };
/** Max points one module can take off, so one noisy module cannot zero the score alone. */
export const MODULE_CAP = 60;
/** Score ceiling while any Critical finding is open. */
export const CRITICAL_CAP = 40;
/** One rule counts at most this many times: the 23rd copy of the same issue adds little the 5th did not. */
export const RULE_REPEAT_CAP = 5;
/** Max points code-tidiness findings (long files, duplicates, dead code…) take off, across all modules. */
export const TIDINESS_CAP = 10;

/** Maintainability findings: worth fixing, but not a risk to users or data, so they cannot drive the score. */
export const TIDINESS_RULES = new Set([
  "file-too-long",
  "function-too-long",
  "duplicate-code",
  "unused-exports",
  "circular-import",
  "readme-incomplete",
  "readme-missing",
  "env-undocumented",
  "todo-left",
  "ai-review-dead-code",
  "ai-review-duplicated-helpers",
  "ai-review-architecture",
]);

export interface ScoredFinding {
  module: string;
  severity: Severity;
  status: string;
  ruleId?: string;
  /** Findings with the same key are one problem (e.g. one leaked key found in two files): counted once. */
  sameAs?: string;
}

/** One leaked secret is one problem, however many files or commits it shows up in. */
export function sameAsKey(f: { module: string; ruleId?: string | null; evidence?: string | null }): string | undefined {
  return f.module === "secrets" && f.evidence ? `secret|${f.ruleId ?? ""}|${f.evidence}` : undefined;
}

/**
 * 0–100 health score: start at 100 and subtract 25/8/3/1 per Critical/High/Medium/Low.
 * - each rule counts at most RULE_REPEAT_CAP times (per severity),
 * - tidiness rules share one bucket capped at TIDINESS_CAP,
 * - every other module is capped at MODULE_CAP,
 * - hard-capped at 40 while any Critical is open.
 * - findings sharing a sameAs key count once,
 * Ignored and fixed findings do not count.
 */
export function healthScore(findings: ScoredFinding[]): number {
  const open = findings.filter((f) => f.status === "open" || f.status === "prompt_copied");
  const seen = new Map<string, number>();
  const buckets = new Map<string, number>();
  const same = new Set<string>();
  for (const f of open) {
    if (f.sameAs) {
      if (same.has(f.sameAs)) continue;
      same.add(f.sameAs);
    }
    if (f.ruleId) {
      const key = `${f.module}|${f.ruleId}|${f.severity}`;
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > RULE_REPEAT_CAP) continue;
    }
    const bucket = f.ruleId && TIDINESS_RULES.has(f.ruleId) ? "\0tidiness" : f.module;
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + PENALTY[f.severity]);
  }
  let score = 100;
  for (const [bucket, p] of buckets) score -= Math.min(p, bucket === "\0tidiness" ? TIDINESS_CAP : MODULE_CAP);
  if (open.some((f) => f.severity === "critical")) score = Math.min(score, CRITICAL_CAP);
  return Math.max(0, Math.round(score));
}

export const SEVERITY_ORDER: Severity[] = ["critical", "high", "medium", "low"];
