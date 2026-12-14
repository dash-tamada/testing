import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { audit, db, type PushRequestRow, type RepoRow, type ScanRow } from "@/lib/db";
import { lastProgress } from "@/lib/queue";
import { CLIENT_SOURCE } from "@/lib/push-gate-client-source";

/**
 * Push gate. A pre-push hook in a local repo asks TestPilot to test the commit
 * being pushed; the person pushing waits in their terminal until someone
 * approves (push goes ahead) or blocks (push cancelled) in TestPilot.
 *
 * The hook authenticates with a per-repo token (only its sha256 is stored).
 * It can create and poll requests for its own repo, never approve them:
 * approving needs a signed-in, same-origin TestPilot session.
 */

const exec = promisify(execFile);
const MARKER = "# TestPilot push gate";
const CLIENT_FILE = "testpilot-push-gate.mjs";
/** Pending requests with no decision after this long expire (the terminal gives up too). */
export const GATE_TTL_MIN = Number(process.env.TESTPILOT_GATE_TTL_MIN || 60);

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const getRepo = (id: number) => {
  const r = db().prepare("SELECT * FROM repositories WHERE id = ?").get(id) as RepoRow | undefined;
  return r ? ({ ...r } as RepoRow) : undefined;
};

/** Where git looks for hooks in this repo, and whether TestPilot may write there. */
export async function hooksDir(repo: RepoRow): Promise<{ dir: string | null; problem?: string }> {
  if (repo.source !== "local" || !repo.local_path) return { dir: null, problem: "The push gate works on repos in a folder on this PC (local repos)." };
  if (!fs.existsSync(repo.local_path)) return { dir: null, problem: `Folder not found: ${repo.local_path}` };
  try {
    const git = (args: string[]) => exec("git", args, { cwd: repo.local_path!, timeout: 10_000 }).then((r) => r.stdout.trim());
    const gitDir = path.resolve(repo.local_path, await git(["rev-parse", "--absolute-git-dir"]));
    const hooks = path.resolve(repo.local_path, await git(["rev-parse", "--git-path", "hooks"]));
    if (!hooks.toLowerCase().startsWith(gitDir.toLowerCase())) {
      return { dir: null, problem: `This repo keeps its hooks in ${path.relative(repo.local_path, hooks) || hooks} (core.hooksPath, e.g. Husky), which is committed to the repo. TestPilot will not write there; add the gate to that hook manually or unset core.hooksPath.` };
    }
    return { dir: hooks };
  } catch {
    return { dir: null, problem: "This folder is not a git repository." };
  }
}

function hookScript(o: { url: string; repoId: number; token: string; strict: boolean }) {
  return [
    "#!/bin/sh",
    `${MARKER} (repo #${o.repoId}). Installed by TestPilot; remove it from the repo page in TestPilot.`,
    "# Bypass once: git push --no-verify",
    `TESTPILOT_URL="${o.url}"`,
    `TESTPILOT_REPO=${o.repoId}`,
    `TESTPILOT_TOKEN="${o.token}"`,
    `TESTPILOT_STRICT=${o.strict ? 1 : 0}`,
    "export TESTPILOT_URL TESTPILOT_REPO TESTPILOT_TOKEN TESTPILOT_STRICT",
    'HOOKS_DIR=$(dirname "$0")',
    "INPUT=$(cat)",
    '# A pre-push hook that was here before TestPilot runs first.',
    'if [ -f "$HOOKS_DIR/pre-push.local" ]; then',
    '  printf \'%s\\n\' "$INPUT" | "$HOOKS_DIR/pre-push.local" "$@" || exit $?',
    "fi",
    "if ! command -v node >/dev/null 2>&1; then",
    '  echo "TestPilot: node was not found, so the push gate could not run." >&2',
    '  [ "$TESTPILOT_STRICT" = "1" ] && exit 1',
    "  exit 0",
    "fi",
    `printf '%s\\n' "$INPUT" | node "$HOOKS_DIR/${CLIENT_FILE}" "$@"`,
    "",
  ].join("\n");
}

export interface GateState {
  installed: boolean;
  strict: boolean;
  hooksDir: string | null;
  problem?: string;
  chained: boolean;
}

export async function gateState(repo: RepoRow): Promise<GateState> {
  const h = await hooksDir(repo);
  if (!h.dir) return { installed: false, strict: !!repo.gate_strict, hooksDir: null, problem: h.problem, chained: false };
  const hook = path.join(h.dir, "pre-push");
  const text = fs.existsSync(hook) ? fs.readFileSync(hook, "utf8") : "";
  const installed = text.includes(MARKER) && text.includes(`TESTPILOT_REPO=${repo.id}`) && !!repo.gate_token_hash;
  return { installed, strict: !!repo.gate_strict, hooksDir: h.dir, chained: fs.existsSync(path.join(h.dir, "pre-push.local")) };
}

/** Write the hook and client into the repo's hooks folder. `url` is where this TestPilot is reachable. */
export async function installGate(repoId: number, url: string, opts: { strict?: boolean } = {}): Promise<GateState> {
  const repo = getRepo(repoId);
  if (!repo) throw new Error("Unknown repo");
  const h = await hooksDir(repo);
  if (!h.dir) throw new Error(h.problem);
  fs.mkdirSync(h.dir, { recursive: true });
  const hook = path.join(h.dir, "pre-push");
  const local = path.join(h.dir, "pre-push.local");
  if (fs.existsSync(hook)) {
    const text = fs.readFileSync(hook, "utf8");
    if (!text.includes(MARKER)) {
      // Keep the existing hook: it runs first, with the same arguments and input.
      if (fs.existsSync(local)) throw new Error("This repo already has pre-push and pre-push.local hooks. Merge them first.");
      fs.renameSync(hook, local);
    }
  }
  const token = crypto.randomBytes(24).toString("base64url");
  const strict = opts.strict ?? !!repo.gate_strict;
  fs.writeFileSync(hook, hookScript({ url: url.replace(/\/$/, ""), repoId, token, strict }), { mode: 0o755 });
  fs.writeFileSync(path.join(h.dir, CLIENT_FILE), CLIENT_SOURCE, { mode: 0o644 });
  db().prepare("UPDATE repositories SET gate_token_hash = ?, gate_strict = ? WHERE id = ?").run(sha256(token), strict ? 1 : 0, repoId);
  audit("gate.install", { repoId, repo: repo.full_name, strict });
  return gateState(getRepo(repoId)!);
}

/** Remove the hook (restoring any hook that was there before) and revoke the token. */
export async function uninstallGate(repoId: number): Promise<GateState> {
  const repo = getRepo(repoId);
  if (!repo) throw new Error("Unknown repo");
  const h = await hooksDir(repo);
  if (h.dir) {
    const hook = path.join(h.dir, "pre-push");
    if (fs.existsSync(hook) && fs.readFileSync(hook, "utf8").includes(MARKER)) {
      fs.rmSync(hook);
      const local = path.join(h.dir, "pre-push.local");
      if (fs.existsSync(local)) fs.renameSync(local, hook);
    }
    fs.rmSync(path.join(h.dir, CLIENT_FILE), { force: true });
  }
  db().prepare("UPDATE repositories SET gate_token_hash = NULL WHERE id = ?").run(repoId);
  audit("gate.uninstall", { repoId, repo: repo.full_name });
  return gateState(getRepo(repoId)!);
}

/** Change strict mode; rewrites the hook in place (keeping its token). */
export async function setGateStrict(repoId: number, strict: boolean, url: string): Promise<GateState> {
  const repo = getRepo(repoId);
  if (!repo) throw new Error("Unknown repo");
  db().prepare("UPDATE repositories SET gate_strict = ? WHERE id = ?").run(strict ? 1 : 0, repoId);
  const st = await gateState(repo);
  if (st.installed && st.hooksDir) {
    const hook = path.join(st.hooksDir, "pre-push");
    const token = /TESTPILOT_TOKEN="([^"]+)"/.exec(fs.readFileSync(hook, "utf8"))?.[1];
    if (token && sha256(token) === repo.gate_token_hash) fs.writeFileSync(hook, hookScript({ url: url.replace(/\/$/, ""), repoId, token, strict }), { mode: 0o755 });
    else return installGate(repoId, url, { strict });
  }
  return gateState(getRepo(repoId)!);
}

export { requestOrigin } from "@/lib/origin";

export function verifyGateToken(repoId: number, token: string | null): boolean {
  const repo = getRepo(repoId);
  if (!repo?.gate_token_hash || !token) return false;
  const a = Buffer.from(sha256(token), "hex");
  const b = Buffer.from(repo.gate_token_hash, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Strip credentials from a remote URL before storing or showing it. */
export function maskRemote(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.replace(/^(\w+:\/\/)[^/@]+@/, "$1***@").slice(0, 300);
}

function expireOld() {
  db()
    .prepare(`UPDATE push_requests SET status = 'expired', decided_at = datetime('now') WHERE status = 'pending' AND created_at < datetime('now', ?)`)
    .run(`-${GATE_TTL_MIN} minutes`);
}

export function getPushRequest(id: number): PushRequestRow | undefined {
  expireOld();
  const r = db().prepare("SELECT * FROM push_requests WHERE id = ?").get(id) as PushRequestRow | undefined;
  return r ? ({ ...r } as PushRequestRow) : undefined;
}

export function pushForScan(scanId: number): PushRequestRow | undefined {
  expireOld();
  const r = db().prepare("SELECT * FROM push_requests WHERE scan_id = ? ORDER BY id DESC LIMIT 1").get(scanId) as PushRequestRow | undefined;
  return r ? ({ ...r } as PushRequestRow) : undefined;
}

export function listPushRequests(opts: { repoId?: number; pendingOnly?: boolean; limit?: number } = {}) {
  expireOld();
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (opts.repoId) (where.push("p.repo_id = ?"), args.push(opts.repoId));
  if (opts.pendingOnly) where.push("p.status = 'pending'");
  const rows = db()
    .prepare(
      `SELECT p.*, r.full_name, s.status AS scan_status, s.score AS scan_score FROM push_requests p
       JOIN repositories r ON r.id = p.repo_id LEFT JOIN scans s ON s.id = p.scan_id
       ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY p.id DESC LIMIT ?`,
    )
    .all(...args, opts.limit ?? 50) as unknown as (PushRequestRow & { full_name: string; scan_status: string | null; scan_score: number | null })[];
  return rows.map((r) => ({ ...r }));
}

export function pendingPushCount(): number {
  expireOld();
  return (db().prepare("SELECT COUNT(*) AS n FROM push_requests WHERE status = 'pending'").get() as { n: number }).n;
}

export interface PushUpdate { localRef: string; localSha: string; remoteRef: string; remoteSha: string }

/**
 * Called by the hook. Reuses a request for the same commit (so pushing again after
 * Ctrl+C, or after approval, does not test twice) and starts a scan of that commit.
 */
export async function createPushRequest(input: { repoId: number; remote?: string; remoteUrl?: string; updates: PushUpdate[]; pushedBy?: string | null }, baseUrl: string) {
  expireOld();
  const u = input.updates.find((x) => /^[0-9a-f]{40}$/i.test(x.localSha) && !/^0+$/.test(x.localSha));
  if (!u) throw new Error("Nothing to test in this push.");
  const branches = [...new Set(input.updates.map((x) => x.remoteRef.replace(/^refs\/heads\//, "")))].join(", ");
  const sha = u.localSha.toLowerCase();
  const prior = db()
    .prepare("SELECT * FROM push_requests WHERE repo_id = ? AND sha = ? AND status IN ('pending','approved','blocked') ORDER BY id DESC LIMIT 1")
    .get(input.repoId, sha) as PushRequestRow | undefined;
  if (prior) return view({ ...prior } as PushRequestRow, baseUrl);

  const r = db()
    .prepare("INSERT INTO push_requests (repo_id, branch, local_ref, sha, remote, remote_url, pushed_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(input.repoId, branches, u.localRef, sha, (input.remote ?? "").slice(0, 100) || null, maskRemote(input.remoteUrl), input.pushedBy?.slice(0, 100) ?? null);
  const id = Number(r.lastInsertRowid);
  const { startScan } = await import("@/lib/scan/orchestrator");
  const branch = u.remoteRef.replace(/^refs\/heads\//, "");
  const scanId = startScan(input.repoId, "push", branch, undefined, { targetSha: sha });
  db().prepare("UPDATE push_requests SET scan_id = ? WHERE id = ?").run(scanId, id);
  const repo = getRepo(input.repoId)!;
  audit("gate.request", { id, repoId: input.repoId, repo: repo.full_name, branch: branches, sha: sha.slice(0, 12), scanId, pushedBy: input.pushedBy ?? null });
  return view(getPushRequest(id)!, baseUrl);
}

/** What the hook (and the UI) needs to know about a request. */
export function view(p: PushRequestRow, baseUrl: string) {
  const scan = p.scan_id ? (db().prepare("SELECT * FROM scans WHERE id = ?").get(p.scan_id) as ScanRow | undefined) : undefined;
  const prog = p.scan_id ? lastProgress(p.scan_id) : undefined;
  let counts: Record<string, number> | null = null;
  if (scan?.status === "done") {
    counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const f of db().prepare("SELECT severity FROM findings WHERE scan_id = ? AND status IN ('open','prompt_copied')").all(scan.id) as { severity: string }[]) counts[f.severity]++;
  }
  return {
    id: p.id,
    status: p.status,
    sha: p.sha,
    branch: p.branch,
    remote: p.remote,
    decidedBy: p.decided_by,
    note: p.note,
    reviewer: p.reviewer,
    reviewStartedAt: p.review_started_at,
    url: `${baseUrl.replace(/\/$/, "")}/scans/${p.scan_id}`,
    scan: scan
      ? { id: scan.id, status: scan.status, score: scan.score, error: scan.error?.slice(0, 200) ?? null, stage: prog?.stage ?? null, pct: prog?.pct ?? null, counts }
      : null,
  };
}

/**
 * Claim a waiting push for review, so others see "being reviewed by X" and do not
 * duplicate the work. `takeOver` replaces someone else's claim.
 */
export async function startReview(id: number, by: string, takeOver = false) {
  const p = getPushRequest(id);
  if (!p) throw new Error("Unknown push request");
  if (p.status !== "pending") throw new Error(`This push was already ${p.status}.`);
  if (p.reviewer === by) return p;
  if (p.reviewer && !takeOver) throw new Error(`${p.reviewer} is already reviewing this push.`);
  const r = db()
    .prepare("UPDATE push_requests SET reviewer = ?, review_started_at = datetime('now') WHERE id = ? AND status = 'pending' AND (reviewer IS ? OR ?)")
    .run(by.slice(0, 100), id, p.reviewer, takeOver ? 1 : 0);
  if (r.changes !== 1) throw new Error("Someone else just started reviewing this push.");
  const repo = getRepo(p.repo_id)!;
  audit("gate.review_started", { id, repo: repo.full_name, by, from: p.reviewer });
  const { notifyChannels, publicUrl } = await import("@/lib/notify");
  void notifyChannels(
    `TestPilot: ${by} is reviewing a push in ${repo.full_name}`,
    `${by} ${p.reviewer ? `took over from ${p.reviewer} and ` : ""}started reviewing the push to ${p.branch ?? "?"} (${p.sha.slice(0, 7)}) in ${repo.full_name}. ${publicUrl()}/scans/${p.scan_id}`,
  ).catch(() => undefined);
  return getPushRequest(id)!;
}

/** Give up a review claim (only your own). */
export function stopReview(id: number, by: string) {
  const r = db().prepare("UPDATE push_requests SET reviewer = NULL, review_started_at = NULL WHERE id = ? AND reviewer = ? AND status = 'pending'").run(id, by);
  if (r.changes) audit("gate.review_stopped", { id, by });
  return getPushRequest(id);
}

/** Approve or block. Only pending requests can be decided. */
export async function decidePush(id: number, decision: "approve" | "block", by: string, note?: string | null) {
  const p = getPushRequest(id);
  if (!p) throw new Error("Unknown push request");
  if (p.status !== "pending") throw new Error(`This push was already ${p.status}.`);
  const status = decision === "approve" ? "approved" : "blocked";
  db().prepare("UPDATE push_requests SET status = ?, decided_by = ?, note = ?, decided_at = datetime('now') WHERE id = ?").run(status, by.slice(0, 100), note?.slice(0, 500) || null, id);
  const repo = getRepo(p.repo_id)!;
  audit(`gate.${status}`, { id, repoId: p.repo_id, repo: repo.full_name, sha: p.sha.slice(0, 12), by });
  const { notifyChannels } = await import("@/lib/notify");
  void notifyChannels(
    `TestPilot: push ${status} in ${repo.full_name}`,
    `Push to ${p.branch ?? "?"} (${p.sha.slice(0, 7)}) in ${repo.full_name} was ${status} by ${by}${note ? `: ${note}` : ""}.`,
  ).catch(() => undefined);
  if (status === "approved") void postGithubStatus(id).catch(() => undefined);
  return getPushRequest(id)!;
}

/**
 * After approval the push happens a moment later, so the commit appears on GitHub
 * shortly after. Retry for up to 10 minutes, then give up quietly.
 */
async function postGithubStatus(id: number) {
  const { githubRepoFromRemote, setCommitStatus, githubUserToken } = await import("@/lib/github-user");
  const p = getPushRequest(id);
  if (!p || !githubUserToken()) return;
  const repo = getRepo(p.repo_id)!;
  let remoteUrl = p.remote_url;
  if (repo.local_path) {
    remoteUrl = await exec("git", ["remote", "get-url", p.remote || "origin"], { cwd: repo.local_path, timeout: 10_000 }).then((r) => r.stdout.trim(), () => remoteUrl);
  }
  const full = githubRepoFromRemote(remoteUrl);
  if (!full) return;
  const scan = p.scan_id ? (db().prepare("SELECT score FROM scans WHERE id = ?").get(p.scan_id) as { score: number | null } | undefined) : undefined;
  const desc = `Approved by ${p.decided_by}${scan?.score != null ? ` · score ${scan.score}` : ""}`;
  for (let i = 0; i < 40; i++) {
    if (await setCommitStatus(full, p.sha, "success", desc)) {
      db().prepare("UPDATE push_requests SET github_status = ? WHERE id = ?").run(`posted to ${full}`, id);
      return;
    }
    await new Promise((r) => setTimeout(r, 15_000).unref?.());
  }
  db().prepare("UPDATE push_requests SET github_status = 'not posted (commit not found on GitHub)' WHERE id = ?").run(id);
}

/** Scan for a push finished (or finally failed): tell the reviewer it is ready. */
export async function onScanFinished(scanId: number) {
  const p = pushForScan(scanId);
  if (!p || p.status !== "pending" || p.notified_at) return;
  db().prepare("UPDATE push_requests SET notified_at = datetime('now') WHERE id = ?").run(p.id);
  const repo = getRepo(p.repo_id)!;
  const v = view(p, (await import("@/lib/notify")).publicUrl());
  const c = v.scan?.counts;
  const result =
    v.scan?.status === "failed"
      ? `The test run failed (${v.scan.error ?? "error"}).`
      : `Score ${v.scan?.score ?? "?"}: ${c?.critical ?? 0} critical, ${c?.high ?? 0} high, ${c?.medium ?? 0} medium.`;
  const who = p.pushed_by ? `${p.pushed_by} is waiting to push` : "A push is waiting";
  const title = `Push waiting for approval: ${repo.full_name}`;
  const body = `${who} to ${p.branch ?? "?"} (${p.sha.slice(0, 7)}). ${result}`;
  const { desktopNotify } = await import("@/lib/desktop-notify");
  void desktopNotify(title, body, v.url).catch(() => undefined);
  const { notifyChannels } = await import("@/lib/notify");
  await notifyChannels(`TestPilot: ${title}`, `${body}\nReview and approve: ${v.url}`).catch(() => undefined);
}
