import { db, type FindingRow } from "@/lib/db";
import { healthScore, sameAsKey } from "@/lib/score";

type Row = Pick<FindingRow, "module" | "rule_id" | "severity" | "status" | "evidence">;

function scored(rows: Row[]) {
  return rows.map((f) => ({ module: f.module, severity: f.severity, status: f.status, ruleId: f.rule_id, sameAs: sameAsKey({ module: f.module, ruleId: f.rule_id, evidence: f.evidence }) }));
}

/**
 * Recompute the overall and per-module scores of a repo's finished scans from
 * `fromScanId` on, from the findings as they stand now. Called after a finding's
 * status changes (fixed / rotated, ignored), so the score moves without a re-scan.
 */
export function rescoreScans(repoId: number, fromScanId: number): void {
  const d = db();
  const scans = d.prepare("SELECT id FROM scans WHERE repo_id = ? AND id >= ? AND status = 'done'").all(repoId, fromScanId) as { id: number }[];
  const getFindings = d.prepare("SELECT module, rule_id, severity, status, evidence FROM findings WHERE scan_id = ?");
  const runs = d.prepare("SELECT module FROM module_runs WHERE scan_id = ? AND status = 'done'");
  const setRun = d.prepare("UPDATE module_runs SET score = ? WHERE scan_id = ? AND module = ?");
  const setScan = d.prepare("UPDATE scans SET score = ? WHERE id = ?");
  for (const { id } of scans) {
    const findings = (getFindings.all(id) as unknown as Row[]).map((r) => ({ ...r }));
    for (const { module } of runs.all(id) as { module: string }[]) {
      setRun.run(healthScore(scored(findings.filter((f) => f.module === module))), id, module);
    }
    setScan.run(healthScore(scored(findings)), id);
  }
}
