import crypto from "node:crypto";
import { audit, db, type FindingRow, type ModuleRunRow, type RepoRow, type ScanRow } from "@/lib/db";
import { MODULES } from "@/lib/scan/modules";
import type { FeatureReport } from "@/lib/scan/features/module";

/**
 * Exports and sharing (ARD "Exports and alerts"): CSV of findings, a standalone
 * HTML report (also the source for PDF), and read-only share links scoped to one
 * repo for client viewers. Every export and share is audit-logged. Evidence is
 * already masked when stored; the HTML escapes everything it prints.
 */

const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const plain = <T,>(rows: unknown[]) => rows.map((r) => ({ ...(r as object) }) as T);

export function loadScan(scanId: number) {
  const scan = db().prepare("SELECT * FROM scans WHERE id = ?").get(scanId) as ScanRow | undefined;
  if (!scan) return null;
  const repo = db().prepare("SELECT * FROM repositories WHERE id = ?").get(scan.repo_id) as unknown as RepoRow;
  const findings = plain<FindingRow>(
    db()
      .prepare("SELECT * FROM findings WHERE scan_id = ? ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, module, file")
      .all(scanId) as unknown[],
  );
  const runs = plain<ModuleRunRow>(db().prepare("SELECT * FROM module_runs WHERE scan_id = ? ORDER BY id").all(scanId) as unknown[]);
  return { scan: { ...scan } as ScanRow, repo: { ...repo } as RepoRow, findings, runs };
}

const csvCell = (v: unknown) => {
  let s = String(v ?? "");
  // Spreadsheet formula injection: neutralise leading = + - @.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function findingsCsv(scanId: number): string | null {
  const d = loadScan(scanId);
  if (!d) return null;
  const head = ["id", "severity", "module", "rule", "title", "file", "line", "status", "evidence", "fingerprint"];
  const rows = d.findings.map((f) => [f.id, f.severity, f.module, f.rule_id, f.title, f.file, f.line, f.status, f.evidence, f.fingerprint].map(csvCell).join(","));
  return [head.join(","), ...rows].join("\r\n") + "\r\n";
}

const SEV_COLOR: Record<string, string> = { critical: "#c2321f", high: "#d9730d", medium: "#b8930a", low: "#6b6d72" };

export function reportHtml(scanId: number, opts: { shared?: boolean } = {}): string | null {
  const d = loadScan(scanId);
  if (!d) return null;
  const { scan, repo, findings, runs } = d;
  const active = findings.filter((f) => f.status === "open" || f.status === "prompt_copied");
  const count = (s: string) => active.filter((f) => f.severity === s).length;
  const name = (id: string) => MODULES.find((m) => m.id === id)?.name ?? id;
  const features = runs.find((r) => r.module === "features" && r.data);
  const fr = features ? (JSON.parse(features.data!) as FeatureReport) : null;
  const secRun = runs.find((r) => r.module === "security" && r.data);
  type SecReport = { grade: string; pct: number; unverified: boolean; categories: { label: string; checks: { name: string; verdict: string; detail: string }[] }[] };
  let sr: SecReport | null = null;
  try { sr = secRun ? (JSON.parse(secRun.data!) as SecReport) : null; } catch { sr = null; }
  const vmark: Record<string, string> = { pass: "#2e8a57", warn: "#b8930a", fail: "#c2321f", skip: "#6b6d72" };
  const scoreColor = (n: number | null) => (n == null ? "#6b6d72" : n >= 80 ? "#2e8a57" : n >= 50 ? "#b8930a" : "#c2321f");

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>TestPilot report: ${esc(repo.full_name)} scan #${scan.id}</title>
<style>
body{font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1c1d1f;background:#fbfaf7;margin:0;padding:32px}
main{max-width:980px;margin:0 auto}h1{font-size:22px;margin:0}h2{font-size:16px;margin:28px 0 8px}
.muted{color:#6b6d72}.card{background:#fff;border:1px solid #e4e2dc;border-radius:10px;padding:16px;margin:12px 0}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}.score{font-size:40px;font-weight:700}
.pill{display:inline-block;border-radius:4px;padding:0 6px;font-size:12px;font-weight:600;color:#fff}
table{width:100%;border-collapse:collapse;font-size:13px}td,th{border-top:1px solid #e4e2dc;padding:6px 8px;text-align:left;vertical-align:top}
th{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#6b6d72;border-top:0}code{font:12px ui-monospace,Consolas,monospace}
.box{border:1px solid #e4e2dc;border-radius:8px;padding:8px 12px;text-align:center;min-width:70px}
@media print{body{padding:0;background:#fff}.card{break-inside:avoid}}
</style></head><body><main>
<div class="row" style="justify-content:space-between">
  <div><h1>${esc(repo.full_name)}</h1>
  <div class="muted">Scan #${scan.id} · ${esc(scan.branch ?? "working tree")} ${scan.commit_sha ? `<code>${esc(scan.commit_sha.slice(0, 7))}</code>` : ""} · ${esc(scan.trigger)} · finished ${esc(scan.finished_at ?? "–")} UTC</div></div>
  <div class="score" style="color:${scoreColor(scan.score)}">${scan.score ?? "–"}<span class="muted" style="font-size:16px">/100</span></div>
</div>
<div class="row">${["critical", "high", "medium", "low"].map((s) => `<div class="box"><b style="font-size:20px">${count(s)}</b><div class="muted" style="text-transform:capitalize">${s}</div></div>`).join("")}</div>
${scan.score === 40 && count("critical") ? `<p class="muted">Score is capped at 40 while a Critical finding is open.</p>` : ""}

<h2>Modules</h2>
<table><tr><th>Module</th><th>Score</th><th>Status</th><th>Notes</th></tr>
${runs.map((r) => `<tr><td>${esc(name(r.module))}</td><td style="color:${scoreColor(r.score)};font-weight:600">${r.score ?? "–"}</td><td>${esc(r.status)}${r.error ? `: ${esc(r.error.slice(0, 160))}` : ""}</td><td class="muted">${esc((r.summary ?? "").slice(0, 400))}</td></tr>`).join("")}
</table>

${fr ? `<h2>Missing features (${esc(fr.appTypeName)})</h2><table><tr><th>Feature</th><th>Status</th><th>Detail</th></tr>${fr.items
    .filter((i) => i.importance)
    .map((i) => `<tr><td>${esc(i.name)}</td><td><b style="color:${i.status === "present" ? "#2e8a57" : i.status === "partial" ? "#b8930a" : "#c2321f"}">${esc(i.status)}</b></td><td class="muted">${esc(i.note ?? (i.found.join(", ") || i.lacking.join(", ")))}</td></tr>`)
    .join("")}</table>` : ""}

${sr ? `<h2>Security strength: grade ${esc(sr.grade)} (${sr.pct}/100)${sr.unverified ? " — Mode B, unverified host" : ""}</h2>${sr.categories
    .map((c) => `<div class="card"><b>${esc(c.label)}</b><table>${c.checks
      .map((ch) => `<tr><td style="color:${vmark[ch.verdict] ?? "#6b6d72"};font-weight:600;width:1%">${ch.verdict === "pass" ? "PASS" : ch.verdict === "fail" ? "FAIL" : ch.verdict === "warn" ? "WARN" : "—"}</td><td>${esc(ch.name)}</td><td class="muted">${esc((ch.detail ?? "").slice(0, 200))}</td></tr>`)
      .join("")}</table></div>`)
    .join("")}` : ""}

<h2>Findings (${active.length} open${findings.length > active.length ? `, ${findings.length - active.length} fixed or ignored` : ""})</h2>
<table><tr><th>Severity</th><th>Finding</th><th>Where</th><th>Status</th></tr>
${findings
    .map(
      (f) =>
        `<tr><td><span class="pill" style="background:${SEV_COLOR[f.severity]}">${esc(f.severity)}</span></td><td><b>${esc(f.title)}</b><div class="muted">${esc(name(f.module))} · <code>${esc(f.rule_id)}</code></div><div>${esc(f.evidence.slice(0, 300))}</div></td><td><code>${esc(f.file ?? "–")}${f.line ? `:${f.line}` : ""}</code></td><td>${esc(f.status.replace("_", " "))}</td></tr>`,
    )
    .join("")}
</table>
<p class="muted" style="margin-top:24px">${opts.shared ? "Read-only report shared from TestPilot. Secret values are masked (first 3 and last 4 characters)." : "Generated by TestPilot. Secret values are masked (first 3 and last 4 characters)."}</p>
</main></body></html>`;
}

/** PDF via the Chromium already used for live tests. */
export async function reportPdf(scanId: number): Promise<Buffer | null> {
  const html = reportHtml(scanId);
  if (!html) return null;
  const { launch } = await import("@/lib/live/browser");
  const browser = await launch();
  try {
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    // Offline render: the report is self-contained, so block every network request.
    await ctx.route("**/*", (r) => r.abort());
    const page = await ctx.newPage();
    await page.setContent(html, { waitUntil: "domcontentloaded" });
    return await page.pdf({ format: "A4", printBackground: true, margin: { top: "14mm", bottom: "14mm", left: "12mm", right: "12mm" } });
  } finally {
    await browser.close();
  }
}

// ---------- share links ----------

export interface ShareLink {
  id: number;
  repo_id: number;
  token_hash: string;
  label: string | null;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  last_viewed_at: string | null;
}

const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

/** Creates a link; the raw token is returned once and only its hash is stored. */
export function createShareLink(repoId: number, days: number, label?: string): { id: number; token: string } {
  const token = crypto.randomBytes(24).toString("base64url");
  const r = db()
    .prepare("INSERT INTO share_links (repo_id, token_hash, label, expires_at) VALUES (?, ?, ?, datetime('now', ?))")
    .run(repoId, hashToken(token), label ?? null, `+${Math.max(1, Math.min(365, days))} days`);
  audit("share.create", { repoId, days, label });
  return { id: Number(r.lastInsertRowid), token };
}

export function resolveShareLink(token: string): ShareLink | null {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const row = db()
    .prepare("SELECT * FROM share_links WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > datetime('now')")
    .get(hashToken(token)) as ShareLink | undefined;
  if (!row) return null;
  db().prepare("UPDATE share_links SET last_viewed_at = datetime('now') WHERE id = ?").run(row.id);
  return { ...row };
}

export function listShareLinks(repoId: number): ShareLink[] {
  return plain<ShareLink>(db().prepare("SELECT * FROM share_links WHERE repo_id = ? ORDER BY id DESC").all(repoId) as unknown[]);
}

export function revokeShareLink(id: number) {
  db().prepare("UPDATE share_links SET revoked_at = datetime('now') WHERE id = ? AND revoked_at IS NULL").run(id);
  audit("share.revoke", { id });
}

export function latestDoneScan(repoId: number): number | null {
  const r = db().prepare("SELECT id FROM scans WHERE repo_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1").get(repoId) as { id: number } | undefined;
  return r?.id ?? null;
}
