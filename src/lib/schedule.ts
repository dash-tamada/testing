import { audit, db } from "@/lib/db";

/**
 * Nightly scans per repo and the weekly portfolio email (ARD automation hooks).
 * A one-minute tick inside the server process; each schedule runs at most once
 * per local calendar day, so restarts never double-run.
 */

export interface ScheduleRow {
  repo_id: number;
  enabled: number;
  hour: number;
  /** JSON module list, or null for the defaults. */
  modules: string | null;
  last_run_on: string | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __testpilotScheduler: NodeJS.Timeout | undefined;
}

const today = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export function getSchedule(repoId: number): ScheduleRow | null {
  const r = db().prepare("SELECT * FROM schedules WHERE repo_id = ?").get(repoId) as ScheduleRow | undefined;
  return r ? { ...r } : null;
}

export function saveSchedule(repoId: number, enabled: boolean, hour: number, modules: string[] | null) {
  db()
    .prepare(
      `INSERT INTO schedules (repo_id, enabled, hour, modules) VALUES (?, ?, ?, ?)
       ON CONFLICT(repo_id) DO UPDATE SET enabled = excluded.enabled, hour = excluded.hour, modules = excluded.modules`,
    )
    .run(repoId, enabled ? 1 : 0, hour, modules ? JSON.stringify(modules) : null);
  audit("schedule.save", { repoId, enabled, hour });
}

/** Schedules due now: enabled, the hour has come, not yet run today. */
export function dueSchedules(now = new Date()): ScheduleRow[] {
  const rows = db().prepare("SELECT * FROM schedules WHERE enabled = 1").all() as unknown as ScheduleRow[];
  return rows.filter((s) => now.getHours() >= s.hour && s.last_run_on !== today(now)).map((s) => ({ ...s }));
}

export function weeklyDue(now: Date, day: number, hour: number, lastIso: string | null): boolean {
  if (now.getDay() !== day || now.getHours() < hour) return false;
  return !lastIso || today(new Date(lastIso)) !== today(now);
}

/**
 * Report retention (ARD: 12 months). Scans older than TESTPILOT_REPORT_MONTHS
 * are deleted with their findings, prompts and module runs; the latest scan of
 * each repo is always kept. The audit log is kept.
 */
export function pruneReports(months = Number(process.env.TESTPILOT_REPORT_MONTHS || 12)): number {
  const d = db();
  const old = d
    .prepare(
      `SELECT id FROM scans s WHERE created_at < datetime('now', ?) AND status IN ('done','failed')
       AND id <> (SELECT MAX(id) FROM scans WHERE repo_id = s.repo_id AND status = 'done')`,
    )
    .all(`-${months} months`) as { id: number }[];
  for (const { id } of old) {
    d.prepare("DELETE FROM fix_prompts WHERE scan_id = ?").run(id);
    d.prepare("DELETE FROM findings WHERE scan_id = ?").run(id);
    d.prepare("DELETE FROM module_runs WHERE scan_id = ?").run(id);
    for (const t of ["load_results", "artifacts"]) d.prepare(`DELETE FROM ${t} WHERE scan_id = ?`).run(id);
    d.prepare("DELETE FROM scans WHERE id = ?").run(id);
  }
  if (old.length) audit("retention.prune", { scans: old.length, months });
  return old.length;
}

let lastPrune = "";

export async function tick(now = new Date()) {
  if (lastPrune !== today(now)) {
    lastPrune = today(now);
    try {
      pruneReports();
    } catch (e) {
      console.warn(`[testpilot] retention failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  const { startScan } = await import("@/lib/scan/orchestrator");
  for (const s of dueSchedules(now)) {
    db().prepare("UPDATE schedules SET last_run_on = ? WHERE repo_id = ?").run(today(now), s.repo_id);
    try {
      startScan(s.repo_id, "schedule", null, s.modules ? JSON.parse(s.modules) : undefined);
    } catch (e) {
      audit("schedule.error", { repoId: s.repo_id, error: String(e).slice(0, 200) });
    }
  }
  const { getSetting, sendWeeklyDigest } = await import("@/lib/notify");
  if (getSetting("weekly_email_to") && weeklyDue(now, Number(getSetting("weekly_day") ?? 1), Number(getSetting("weekly_hour") ?? 9), getSetting("last_weekly_at"))) {
    await sendWeeklyDigest().catch((e) => console.warn(`[testpilot] weekly email failed: ${e instanceof Error ? e.message : e}`));
  }
}

export function startScheduler() {
  if (globalThis.__testpilotScheduler || process.env.TESTPILOT_SCHEDULER === "off") return;
  globalThis.__testpilotScheduler = setInterval(() => void tick().catch(() => undefined), 60_000);
  globalThis.__testpilotScheduler.unref?.();
}
