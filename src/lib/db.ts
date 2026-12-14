import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

/**
 * Local SQLite store for the Phase 1 MVP. Table and column names mirror the
 * Postgres schema in supabase/migrations so the move to Supabase is a driver swap.
 */

const DB_PATH = process.env.TESTPILOT_DB_PATH ?? "./data/testpilot.db";

declare global {
  // eslint-disable-next-line no-var
  var __testpilotDb: DatabaseSync | undefined;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS github_installations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  installation_id INTEGER NOT NULL UNIQUE,
  account_login TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS repositories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL CHECK (source IN ('github','local')),
  github_repo_id INTEGER,
  installation_id INTEGER,
  full_name TEXT NOT NULL,
  local_path TEXT,
  language TEXT,
  default_branch TEXT,
  private INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source, full_name)
);
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repositories(id),
  commit_sha TEXT,
  branch TEXT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual','push','pr','schedule')),
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed')),
  score INTEGER,
  error TEXT,
  claude_tokens INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS module_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scans(id),
  module TEXT NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER
);
CREATE TABLE IF NOT EXISTS findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scans(id),
  repo_id INTEGER NOT NULL REFERENCES repositories(id),
  module TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('critical','high','medium','low')),
  title TEXT NOT NULL,
  file TEXT,
  line INTEGER,
  commit_sha TEXT,
  in_history_only INTEGER NOT NULL DEFAULT 0,
  evidence TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open','prompt_copied','fixed','ignored'))
);
CREATE INDEX IF NOT EXISTS findings_repo_fp ON findings(repo_id, fingerprint);
CREATE TABLE IF NOT EXISTS fix_prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scans(id),
  finding_ids TEXT NOT NULL,
  title TEXT NOT NULL,
  severity TEXT NOT NULL,
  prompt_text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('claude','template')),
  copied_at TEXT
);
-- Phase 3: the running app to test, and test logins for it (encrypted, see vault.ts).
CREATE TABLE IF NOT EXISTS targets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL UNIQUE REFERENCES repositories(id),
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  verified_at TEXT,
  verify_method TEXT,
  is_production INTEGER NOT NULL DEFAULT 0,
  allow_load INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS test_credentials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_id INTEGER NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','admin','disabled')),
  kind TEXT NOT NULL CHECK (kind IN ('form','header')),
  secret_enc TEXT NOT NULL,
  hint TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS load_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scans(id),
  profile TEXT NOT NULL,
  label TEXT,
  vus INTEGER NOT NULL,
  rps REAL,
  p50 INTEGER,
  p95 INTEGER,
  p99 INTEGER,
  error_rate REAL,
  slowest TEXT
);
CREATE INDEX IF NOT EXISTS load_results_scan ON load_results(scan_id);
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL REFERENCES scans(id),
  module TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  bytes INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS artifacts_scan ON artifacts(scan_id);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  github_id INTEGER UNIQUE,
  login TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT,
  role TEXT NOT NULL CHECK (role IN ('owner','dev','viewer')),
  totp_enc TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0,
  last_login_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fix_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prompt_id INTEGER NOT NULL REFERENCES fix_prompts(id),
  repo_id INTEGER NOT NULL REFERENCES repositories(id),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','done','failed')),
  stage TEXT NOT NULL DEFAULT 'Starting',
  log TEXT NOT NULL DEFAULT '',
  branch TEXT,
  pr_url TEXT,
  error TEXT,
  created_by TEXT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS push_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repositories(id),
  scan_id INTEGER REFERENCES scans(id),
  branch TEXT,
  local_ref TEXT,
  sha TEXT NOT NULL,
  remote TEXT,
  remote_url TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','blocked','expired')),
  pushed_by TEXT,
  decided_by TEXT,
  note TEXT,
  notified_at TEXT,
  github_status TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS push_requests_repo ON push_requests(repo_id, id);
CREATE TABLE IF NOT EXISTS join_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL UNIQUE,
  code_enc TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('dev','viewer')),
  created_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  used_by TEXT,
  used_at TEXT,
  revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS schedules (
  repo_id INTEGER PRIMARY KEY REFERENCES repositories(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  hour INTEGER NOT NULL DEFAULT 2 CHECK (hour BETWEEN 0 AND 23),
  modules TEXT,
  last_run_on TEXT
);
CREATE TABLE IF NOT EXISTS share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL REFERENCES repositories(id),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_viewed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS caught_mail (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL DEFAULT (datetime('now')),
  mail_from TEXT,
  rcpt_to TEXT,
  subject TEXT,
  body TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  detail TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function db(): DatabaseSync {
  if (!globalThis.__testpilotDb) {
    if (DB_PATH !== ":memory:") fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const d = new DatabaseSync(DB_PATH);
    d.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    d.exec(SCHEMA);
    migrate(d);
    globalThis.__testpilotDb = d;
  }
  return globalThis.__testpilotDb;
}

/** Additive column migrations for databases created by earlier versions. */
function migrate(d: DatabaseSync) {
  const has = (table: string, col: string) =>
    (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
  const add = (table: string, col: string, def: string) => {
    if (!has(table, col)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  add("scans", "modules", `TEXT NOT NULL DEFAULT '["secrets"]'`);
  add("module_runs", "score", "INTEGER");
  add("module_runs", "summary", "TEXT");
  add("module_runs", "error", "TEXT");
  add("fix_prompts", "module", `TEXT NOT NULL DEFAULT 'secrets'`);
  add("module_runs", "data", "TEXT");
  add("repositories", "block_merge", "INTEGER NOT NULL DEFAULT 0");
  add("repositories", "detected", "TEXT");
  add("repositories", "setup", "TEXT");
  add("repositories", "fix_prs", "INTEGER NOT NULL DEFAULT 0");
  add("fix_prompts", "pr_url", "TEXT");
  add("scans", "show_browser", "INTEGER NOT NULL DEFAULT 0");
  add("scans", "security_unverified", "INTEGER NOT NULL DEFAULT 0");
  // Push gate: scan this exact commit (cloned to a temp dir) instead of the working tree.
  add("scans", "target_sha", "TEXT");
  add("repositories", "gate_token_hash", "TEXT");
  add("repositories", "gate_strict", "INTEGER NOT NULL DEFAULT 0");
  // Join-code accounts sign in with a password (GitHub accounts have none).
  add("users", "pass_hash", "TEXT");
  // Push review: who is looking at it, so others don't duplicate the work.
  add("push_requests", "reviewer", "TEXT");
  add("push_requests", "review_started_at", "TEXT");
  add("targets", "load_profile", `TEXT NOT NULL DEFAULT 'stress'`);
  add("targets", "load_peak", "INTEGER NOT NULL DEFAULT 20");
  add("targets", "volume_rows", "INTEGER NOT NULL DEFAULT 0");
  add("targets", "browsers", `TEXT NOT NULL DEFAULT 'chromium'`);
}

export function audit(action: string, detail?: unknown) {
  db()
    .prepare("INSERT INTO audit_log (action, detail) VALUES (?, ?)")
    .run(action, detail === undefined ? null : JSON.stringify(detail));
}

export type Severity = "critical" | "high" | "medium" | "low";

export interface RepoRow {
  id: number;
  source: "github" | "local";
  github_repo_id: number | null;
  installation_id: number | null;
  full_name: string;
  local_path: string | null;
  language: string | null;
  default_branch: string | null;
  private: number;
  /** GitHub Check fails (blocking merge when required) on a new Critical. */
  block_merge: number;
  /** JSON DetectedSetup from the latest scan. */
  detected: string | null;
  /** JSON DetectedSetup confirmed or edited by an owner. */
  setup: string | null;
  /** "Open fix PR" allowed (needs contents and pull_requests write on the GitHub App). */
  fix_prs: number;
  /** Push gate: sha256 of the per-repo token the pre-push hook sends (null = gate not installed). */
  gate_token_hash: string | null;
  /** Push gate: block pushes when TestPilot is not running (default: warn and allow). */
  gate_strict: number;
}

export interface ScanRow {
  id: number;
  repo_id: number;
  commit_sha: string | null;
  branch: string | null;
  trigger: string;
  status: "queued" | "running" | "done" | "failed";
  score: number | null;
  error: string | null;
  claude_tokens: number;
  /** JSON array of module ids this scan ran. */
  modules: string;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  /** Real browser windows were shown on this PC during live tests. */
  show_browser: number;
  /** Mode B: security probes were allowed to run against an unverified host. */
  security_unverified: number;
  /** Push gate: the exact commit that was scanned. */
  target_sha: string | null;
}

export interface PushRequestRow {
  id: number;
  repo_id: number;
  scan_id: number | null;
  branch: string | null;
  local_ref: string | null;
  sha: string;
  remote: string | null;
  remote_url: string | null;
  status: "pending" | "approved" | "blocked" | "expired";
  pushed_by: string | null;
  decided_by: string | null;
  note: string | null;
  notified_at: string | null;
  github_status: string | null;
  created_at: string;
  decided_at: string | null;
  reviewer: string | null;
  review_started_at: string | null;
}

export interface FindingRow {
  id: number;
  scan_id: number;
  repo_id: number;
  module: string;
  rule_id: string;
  severity: Severity;
  title: string;
  file: string | null;
  line: number | null;
  commit_sha: string | null;
  in_history_only: number;
  evidence: string;
  fingerprint: string;
  status: "open" | "prompt_copied" | "fixed" | "ignored";
}

export interface FixRunRow {
  id: number;
  prompt_id: number;
  repo_id: number;
  status: "running" | "done" | "failed";
  stage: string;
  log: string;
  branch: string | null;
  pr_url: string | null;
  error: string | null;
  created_by: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface FixPromptRow {
  id: number;
  scan_id: number;
  finding_ids: string;
  title: string;
  severity: Severity;
  prompt_text: string;
  source: "claude" | "template";
  module: string;
  copied_at: string | null;
  pr_url: string | null;
}

export interface ModuleRunRow {
  id: number;
  scan_id: number;
  module: string;
  status: "done" | "failed" | "skipped";
  duration_ms: number | null;
  score: number | null;
  summary: string | null;
  error: string | null;
  /** JSON raw report (checklist, load stages, ...). */
  data: string | null;
}

export interface TargetRow {
  id: number;
  repo_id: number;
  url: string;
  token: string;
  verified_at: string | null;
  verify_method: string | null;
  is_production: number;
  allow_load: number;
  load_profile: string;
  load_peak: number;
  /** Volume mode: rows to seed through the app's create endpoints before testing (0 = off). */
  volume_rows: number;
  /** Comma list for E2E: chromium, firefox, webkit. */
  browsers: string;
}

export interface CredentialRow {
  id: number;
  target_id: number;
  label: string;
  role: "user" | "admin" | "disabled";
  kind: "form" | "header";
  secret_enc: string;
  /** Masked display only, e.g. "qa1@test.in / ****". */
  hint: string;
}
