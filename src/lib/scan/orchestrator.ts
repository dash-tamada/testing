import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { audit, db, type FindingRow, type RepoRow, type ScanRow } from "@/lib/db";
import { emitProgress, enqueue, MAX_ATTEMPTS } from "@/lib/queue";
import { installationToken } from "@/lib/github";
import { githubUserToken } from "@/lib/github-user";
import { parseModules } from "@/lib/scan/modules";
import { runModules, type LiveInput } from "@/lib/scan/run-modules";
import { MODULES } from "@/lib/scan/modules";
import { decryptCredentials, getTarget, verifyOwnership } from "@/lib/targets";
import type { ModuleId, RawFinding } from "@/lib/scan/types";
import { detectSetup, detectStack } from "@/lib/scan/detect";
import { liveEnd } from "@/lib/live/watch";
import { generatePrompts, type ClaudeBudget } from "@/lib/prompts";
import { healthScore, sameAsKey } from "@/lib/score";

const exec = promisify(execFile);

export type Trigger = "manual" | "push" | "pr" | "schedule";

export function startScan(repoId: number, trigger: Trigger, branch?: string | null, modules?: ModuleId[], opts: { showBrowser?: boolean; securityUnverified?: boolean; targetSha?: string } = {}): number {
  const repo = db().prepare("SELECT * FROM repositories WHERE id = ?").get(repoId) as RepoRow | undefined;
  if (!repo) throw new Error(`Unknown repo ${repoId}`);
  // One scan per repo at a time: a second trigger joins the scan already in flight.
  const inflight = db()
    .prepare("SELECT id FROM scans WHERE repo_id = ? AND status IN ('queued','running') ORDER BY id DESC LIMIT 1")
    .get(repoId) as { id: number } | undefined;
  // A push-gate scan tests one exact commit, so it never joins another scan.
  if (inflight && !opts.targetSha) return inflight.id;
  const r = db()
    .prepare("INSERT INTO scans (repo_id, branch, trigger, status, modules, show_browser, security_unverified, target_sha) VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)")
    .run(repoId, branch || repo.default_branch, trigger, JSON.stringify(parseModules(modules)), opts.showBrowser && trigger === "manual" ? 1 : 0, opts.securityUnverified && trigger === "manual" ? 1 : 0, opts.targetSha ?? null);
  const scanId = Number(r.lastInsertRowid);
  audit("scan.start", { scanId, repo: repo.full_name, trigger });
  emitProgress({ scanId, stage: "Queued", pct: 0 });
  enqueue({ scanId, run: (attempt) => runScan(scanId, attempt) });
  return scanId;
}

/** Clone into a throwaway temp dir. The token goes in via env, never argv or .git/config. */
async function cloneRepo(repo: RepoRow, branch: string | null): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "testpilot-"));
  let basic: string;
  if (repo.installation_id) {
    const token = await installationToken(repo.installation_id, repo.github_repo_id ? [repo.github_repo_id] : undefined);
    basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  } else {
    const t = githubUserToken();
    if (!t) throw new Error("GitHub is not connected. Connect your GitHub account in Settings to scan this repo.");
    basic = Buffer.from(`x-access-token:${t.token}`).toString("base64");
  }
  const args = ["clone", "--quiet", "--no-recurse-submodules"];
  if (branch) args.push("--branch", branch);
  args.push(`https://github.com/${repo.full_name}.git`, dir);
  await exec("git", args, {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 10 * 60 * 1000,
  });
  // Fetch every branch so the history scan sees all refs.
  await exec("git", ["fetch", "--quiet", "origin", "+refs/heads/*:refs/remotes/origin/*"], {
    cwd: dir,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` },
    timeout: 10 * 60 * 1000,
  }).catch(() => undefined);
  return dir;
}

async function headSha(dir: string): Promise<string | null> {
  try {
    const { stdout } = await exec("git", ["rev-parse", "HEAD"], { cwd: dir });
    return stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Latest known status per fingerprint, from recent finished scans of this repo.
 * Looks back over several scans so a module skipped last time still carries over.
 */
function previousStatuses(repoId: number, scanId: number): Map<string, FindingRow["status"]> {
  const rows = db()
    .prepare(
      `SELECT fingerprint, status FROM findings WHERE repo_id = ? AND scan_id IN
         (SELECT id FROM scans WHERE repo_id = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 20)
       ORDER BY scan_id`,
    )
    .all(repoId, repoId, scanId) as Pick<FindingRow, "fingerprint" | "status">[];
  const map = new Map<string, FindingRow["status"]>();
  for (const r of rows) map.set(r.fingerprint, r.status);
  return map;
}

/**
 * Ignored and prompt-copied carry over. "Fixed" carries over only for secrets that
 * live on in git history (the user marked the key rotated); anything else marked
 * fixed that shows up again reopens.
 */
function carriedStatus(carried: FindingRow["status"] | undefined, f: RawFinding): FindingRow["status"] {
  if (carried === "ignored" || carried === "prompt_copied") return carried;
  if (carried === "fixed" && f.inHistoryOnly) return "fixed";
  return "open";
}

export const ARTIFACTS_ROOT = path.resolve(process.env.TESTPILOT_ARTIFACTS_DIR || "data/artifacts");
const ARTIFACT_DAYS = Number(process.env.TESTPILOT_ARTIFACT_DAYS || 30);

/** ARD retention: videos, traces and screenshots are kept 30 days (configurable). */
function pruneArtifacts() {
  if (!fs.existsSync(ARTIFACTS_ROOT)) return;
  const cutoff = Date.now() - ARTIFACT_DAYS * 86_400_000;
  for (const d of fs.readdirSync(ARTIFACTS_ROOT)) {
    const p = path.join(ARTIFACTS_ROOT, d);
    if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
  }
}

/**
 * The repo's target, re-verified now (ownership can lapse between scans).
 * Test logins are decrypted here, in the runner, and live only for this scan.
 */
async function liveTarget(repoId: number, progress: (s: string, p: number) => void, allowUnverified = false): Promise<{ target: LiveInput | null; targetProblem?: string }> {
  const t = getTarget(repoId);
  if (!t) return { target: null, targetProblem: "No target URL set. Add the staging URL on the repo page." };
  let unverifiedOk = false;
  if (!t.verified_at) {
    if (!allowUnverified) return { target: null, targetProblem: `${t.url} is not verified yet. Verify ownership on the repo page.` };
    unverifiedOk = true;
    audit("target.security_unverified", { repoId, url: t.url });
  } else {
    progress("Re-checking target ownership", 8);
    const v = await verifyOwnership(t);
    if (!v.ok) {
      db().prepare("UPDATE targets SET verified_at = NULL WHERE id = ?").run(t.id);
      audit("target.unverified", { repoId, url: t.url, detail: v.detail });
      if (!allowUnverified) return { target: null, targetProblem: `Ownership check failed for ${t.url}: ${v.detail}` };
      unverifiedOk = true;
    }
  }
  return {
    target: {
      unverifiedOk,
      url: t.url,
      isProduction: !!t.is_production,
      allowLoad: !!t.allow_load,
      loadProfile: t.load_profile,
      loadPeak: t.load_peak,
      volumeRows: t.volume_rows,
      browsers: (t.browsers || "chromium").split(","),
      credentials: decryptCredentials(t.id),
    },
  };
}

export async function runScan(scanId: number, attempt = 1): Promise<void> {
  const d = db();
  const scan = d.prepare("SELECT * FROM scans WHERE id = ?").get(scanId) as unknown as ScanRow;
  const repo = d.prepare("SELECT * FROM repositories WHERE id = ?").get(scan.repo_id) as unknown as RepoRow;
  d.prepare("UPDATE scans SET status = 'running', started_at = datetime('now'), error = NULL WHERE id = ?").run(scanId);
  const progress = (stage: string, pct: number) => emitProgress({ scanId, stage: attempt > 1 ? `${stage} (retry ${attempt - 1})` : stage, pct });

  let workdir: string | null = null;
  let cloned = false;
  const started = Date.now();
  try {
    progress("Preparing workspace", 5);
    if (repo.source === "local" && scan.target_sha) {
      // Push gate: test exactly the commit being pushed (not uncommitted work), in a throwaway copy.
      if (!fs.existsSync(repo.local_path!)) throw new Error(`Local path not found: ${repo.local_path}`);
      progress("Copying the commit being pushed", 10);
      workdir = fs.mkdtempSync(path.join(os.tmpdir(), "testpilot-push-"));
      cloned = true;
      await exec("git", ["clone", "--quiet", "--no-checkout", repo.local_path!, workdir], { timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
      await exec("git", ["-c", "advice.detachedHead=false", "checkout", "--quiet", scan.target_sha], { cwd: workdir, timeout: 5 * 60 * 1000 }).catch(() => {
        throw new Error(`Commit ${scan.target_sha!.slice(0, 7)} is not on a branch in ${repo.local_path}; commit to a branch and push again.`);
      });
    } else if (repo.source === "local") {
      workdir = repo.local_path!;
      if (!fs.existsSync(workdir)) throw new Error(`Local path not found: ${workdir}`);
    } else {
      progress("Cloning repository", 10);
      workdir = await cloneRepo(repo, scan.branch);
      cloned = true;
    }
    const sha = await headSha(workdir);
    if (repo.source === "local" && !scan.branch) {
      scan.branch = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workdir }).then((r) => r.stdout.trim(), () => null);
    }
    d.prepare("UPDATE scans SET commit_sha = ?, branch = ? WHERE id = ?").run(sha, scan.branch, scanId);
    try {
      d.prepare("UPDATE repositories SET detected = ? WHERE id = ?").run(JSON.stringify(detectSetup(workdir)), repo.id);
    } catch {
      /* detection is best-effort */
    }

    const moduleIds = parseModules(JSON.parse(scan.modules || "[]"));
    const budget: ClaudeBudget = { remaining: Number(process.env.TESTPILOT_CLAUDE_TOKEN_BUDGET || 40000), used: 0 };
    const allowUnverified = !!scan.security_unverified && moduleIds.includes("security");
    const live = moduleIds.some((id) => { const m = MODULES.find((x) => x.id === id); return m?.needsTarget || m?.usesTarget; }) ? await liveTarget(repo.id, progress, allowUnverified) : { target: null };
    if (live.target && scan.show_browser) live.target = { ...live.target, showBrowser: true };
    pruneArtifacts();
    const { findings, runs } = await runModules(workdir, moduleIds, budget, progress, {
      ...live,
      artifactsDir: path.join(ARTIFACTS_ROOT, String(scanId)),
      artifactsUrl: `/api/artifacts/${scanId}`,
      scanId,
      seed: scanId,
    });
    if (runs.every((r) => r.status === "failed")) throw new Error(runs.map((r) => `${r.module}: ${r.error}`).join("; "));

    progress("Writing fix prompts", 65);
    const prompts = await generatePrompts(
      findings,
      { repo: repo.full_name, branch: scan.branch ?? "default", stack: detectStack(workdir), root: workdir },
      budget,
      (done, total) => progress(`Writing fix prompts (${done}/${total})`, 65 + Math.round((30 * done) / Math.max(total, 1))),
      // Someone is waiting on a push: template prompts now, not one Claude call per Critical/High group.
      { claude: !scan.target_sha },
    );

    const prev = previousStatuses(repo.id, scanId);
    d.exec("BEGIN");
    try {
      d.prepare("DELETE FROM findings WHERE scan_id = ?").run(scanId);
      d.prepare("DELETE FROM fix_prompts WHERE scan_id = ?").run(scanId);
      d.prepare("DELETE FROM module_runs WHERE scan_id = ?").run(scanId);
      const statusOf = (f: RawFinding) => carriedStatus(prev.get(f.fingerprint), f);
      const insRun = d.prepare("INSERT INTO module_runs (scan_id, module, status, duration_ms, score, summary, error, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of runs) {
        const modScore = r.status === "done" ? healthScore(findings.filter((f) => f.module === r.module).map((f) => ({ ...f, sameAs: sameAsKey(f), status: statusOf(f) }))) : null;
        insRun.run(scanId, r.module, r.status, r.ms, modScore, r.summary, r.error, r.data);
      }
      indexArtifacts(scanId);
      const ins = d.prepare(
        `INSERT INTO findings (scan_id, repo_id, module, rule_id, severity, title, file, line, commit_sha, in_history_only, evidence, fingerprint, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const fpToId = new Map<string, number>();
      for (const f of findings) {
        const carried = prev.get(f.fingerprint);
        const status = carriedStatus(carried, f);
        const r = ins.run(scanId, repo.id, f.module, f.ruleId, f.severity, f.title, f.file, f.line, f.commit, f.inHistoryOnly ? 1 : 0, f.evidence, f.fingerprint, status);
        fpToId.set(f.fingerprint, Number(r.lastInsertRowid));
      }
      const insP = d.prepare("INSERT INTO fix_prompts (scan_id, finding_ids, title, severity, prompt_text, source, module) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const p of prompts) {
        insP.run(scanId, JSON.stringify(p.fingerprints.map((fp) => fpToId.get(fp))), p.title, p.severity, p.text, p.source, p.module);
      }
      const score = healthScore(findings.map((f) => ({ module: f.module, severity: f.severity, ruleId: f.ruleId, sameAs: sameAsKey(f), status: statusOf(f) })));
      d.prepare("UPDATE scans SET status = 'done', score = ?, claude_tokens = ?, finished_at = datetime('now') WHERE id = ?").run(
        score,
        budget.used,
        scanId,
      );
      d.exec("COMMIT");
    } catch (e) {
      d.exec("ROLLBACK");
      throw e;
    }
    audit("scan.done", { scanId, findings: findings.length, ms: Date.now() - started });
    emitProgress({ scanId, stage: "Done", pct: 100, done: true });
    void import("@/lib/after-scan").then((m) => m.afterScan(scanId)).catch(() => undefined);
    void import("@/lib/push-gate").then((m) => m.onScanFinished(scanId)).catch(() => undefined);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Never let a token reach the DB or logs through an error string.
    const safe = msg.replace(/(ghs_|ghp_|x-access-token:)[A-Za-z0-9_]+/g, "$1***").replace(/Basic [A-Za-z0-9+/=]+/g, "Basic ***");
    d.prepare("UPDATE scans SET status = 'failed', error = ?, finished_at = datetime('now') WHERE id = ?").run(safe, scanId);
    if (attempt >= MAX_ATTEMPTS) void import("@/lib/push-gate").then((m) => m.onScanFinished(scanId)).catch(() => undefined);
    throw new Error(safe);
  } finally {
    liveEnd(scanId);
    if (cloned && workdir) fs.rmSync(workdir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Findings open in the previous scan that are gone now (only for modules both scans ran). */
export function fixedSincePrevious(scan: ScanRow): FindingRow[] {
  const prev = db()
    .prepare("SELECT id, modules FROM scans WHERE repo_id = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 1")
    .get(scan.repo_id, scan.id) as { id: number; modules: string } | undefined;
  if (!prev) return [];
  const mods = (JSON.parse(scan.modules || "[]") as string[]).filter((m) => (JSON.parse(prev.modules || "[]") as string[]).includes(m));
  if (!mods.length) return [];
  const rows = db()
    .prepare(
      `SELECT * FROM findings WHERE scan_id = ? AND status != 'ignored'
       AND module IN (SELECT value FROM json_each(?))
       AND fingerprint NOT IN (SELECT fingerprint FROM findings WHERE scan_id = ?)`,
    )
    .all(prev.id, JSON.stringify(mods), scan.id) as unknown[];
  return rows.map((r) => ({ ...(r as object) }) as FindingRow);
}

/** Rows in load_results and artifacts for the files a scan left under data/artifacts/<scanId>/. */
function indexArtifacts(scanId: number) {
  const d = db();
  const root = path.join(ARTIFACTS_ROOT, String(scanId));
  d.prepare("DELETE FROM artifacts WHERE scan_id = ?").run(scanId);
  d.prepare("DELETE FROM load_results WHERE scan_id = ?").run(scanId);
  if (!fs.existsSync(root)) return;
  const ins = d.prepare("INSERT INTO artifacts (scan_id, module, kind, path, bytes) VALUES (?, ?, ?, ?, ?)");
  const kindOf = (f: string) => (/\.(jpe?g|png)$/.test(f) ? "screenshot" : f.endsWith(".webm") ? "video" : f.endsWith(".zip") ? "trace" : f.endsWith(".json") ? "data" : "file");
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p);
      else ins.run(scanId, p.split("/")[0], kindOf(p), p, fs.statSync(path.join(root, p)).size);
    }
  };
  walk("");
  const loadFile = path.join(root, "load", "load.json");
  if (fs.existsSync(loadFile)) {
    const r = JSON.parse(fs.readFileSync(loadFile, "utf8")) as { profile?: string; stages: { label?: string; vus: number; rps: number; p50: number; p95: number; p99: number; errorRate: number; slowest?: { path: string } | null }[] };
    const insL = d.prepare("INSERT INTO load_results (scan_id, profile, label, vus, rps, p50, p95, p99, error_rate, slowest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    for (const st of r.stages) insL.run(scanId, r.profile ?? "stress", st.label ?? null, st.vus, st.rps, st.p50, st.p95, st.p99, st.errorRate, st.slowest?.path ?? null);
  }
}
