import { db, type FindingRow, type FixPromptRow, type ModuleRunRow, type RepoRow, type ScanRow } from "@/lib/db";
import { MODULES } from "@/lib/scan/modules";

/** node:sqlite returns null-prototype rows; React can only pass plain objects to client components. */
const plain = <T,>(rows: unknown[]): T[] => rows.map((r) => ({ ...(r as object) }) as T);


export interface RepoSummary extends RepoRow {
  latest: ScanRow | null;
  previousScore: number | null;
  openCritical: number;
  openTotal: number;
}

export function repoSummaries(): RepoSummary[] {
  const repos = db().prepare("SELECT * FROM repositories ORDER BY full_name").all() as unknown as RepoRow[];
  return repos.map((r) => {
    const done = db()
      .prepare("SELECT * FROM scans WHERE repo_id = ? AND status = 'done' ORDER BY id DESC LIMIT 2")
      .all(r.id) as unknown as ScanRow[];
    const running = db()
      .prepare("SELECT * FROM scans WHERE repo_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1")
      .get(r.id) as unknown as ScanRow | undefined;
    const latest = done[0] ?? null;
    const counts = latest
      ? (db()
          .prepare(
            `SELECT SUM(severity = 'critical') AS crit, COUNT(*) AS total FROM findings
             WHERE scan_id = ? AND status IN ('open','prompt_copied')`,
          )
          .get(latest.id) as { crit: number | null; total: number })
      : { crit: 0, total: 0 };
    return {
      ...r,
      latest: running ?? latest,
      previousScore: running ? (latest?.score ?? null) : (done[1]?.score ?? null),
      openCritical: counts.crit ?? 0,
      openTotal: counts.total,
    };
  });
}

export function getRepo(id: number) {
  return db().prepare("SELECT * FROM repositories WHERE id = ?").get(id) as unknown as RepoRow | undefined;
}

export function repoScans(repoId: number) {
  return db().prepare("SELECT * FROM scans WHERE repo_id = ? ORDER BY id DESC LIMIT 50").all(repoId) as unknown as ScanRow[];
}

export function getScan(id: number) {
  return db().prepare("SELECT * FROM scans WHERE id = ?").get(id) as unknown as ScanRow | undefined;
}

export function scanFindings(scanId: number) {
  const rows = db()
    .prepare(
      `SELECT * FROM findings WHERE scan_id = ?
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, file, line`,
    )
    .all(scanId) as unknown[];
  return plain<FindingRow>(rows);
}

export function scanPrompts(scanId: number) {
  const rows = db()
    .prepare(
      `SELECT * FROM fix_prompts WHERE scan_id = ?
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, id`,
    )
    .all(scanId) as unknown[];
  return plain<FixPromptRow>(rows);
}

export function installations() {
  return db().prepare("SELECT * FROM github_installations ORDER BY id").all() as unknown as {
    id: number;
    installation_id: number;
    account_login: string | null;
  }[];
}

export function recentAudit(limit = 20) {
  return db().prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit) as unknown as {
    id: number;
    action: string;
    detail: string | null;
    at: string;
  }[];
}

export function moduleRuns(scanId: number) {
  return plain<ModuleRunRow>(db().prepare("SELECT * FROM module_runs WHERE scan_id = ? ORDER BY id").all(scanId) as unknown[]);
}

/** Most recent run of each module for a repo, with the scan it came from. */
export function latestModuleRuns(repoId: number) {
  return plain<ModuleRunRow & { finished_at: string | null }>(
    db()
      .prepare(
        `SELECT m.*, s.finished_at FROM module_runs m JOIN scans s ON s.id = m.scan_id
         WHERE s.repo_id = ? AND s.status = 'done'
           AND m.id = (SELECT m2.id FROM module_runs m2 JOIN scans s2 ON s2.id = m2.scan_id
                       WHERE s2.repo_id = s.repo_id AND s2.status = 'done' AND m2.module = m.module ORDER BY m2.id DESC LIMIT 1)`,
      )
      .all(repoId) as unknown[],
  );
}

/** Module list for client components (plain data only). */
export function moduleOptions() {
  return MODULES.map((m) => ({ id: m.id, name: m.name, description: m.description, needsTarget: !!m.needsTarget, defaultOn: m.defaultOn !== false }));
}
