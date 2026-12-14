import Link from "next/link";
import { notFound } from "next/navigation";
import { getRepo, getScan, moduleOptions, moduleRuns, scanFindings, scanPrompts } from "@/lib/queries";
import { ModuleCards } from "@/components/module-cards";
import { fixedSincePrevious } from "@/lib/scan/orchestrator";
import { db } from "@/lib/db";
import { ScoreRing, Trend, timeAgo } from "@/components/ui";
import { ScanProgress } from "@/components/scan-progress";
import { LiveView } from "@/components/live-view";
import { FindingsView } from "@/components/findings-view";
import { LiveResults } from "@/components/live-results";
import { SecurityPanel } from "@/components/security-panel";
import { FeatureChecklist } from "@/components/feature-checklist";
import { ReportActions } from "@/components/report-actions";
import { PushDecision, PushAutoRefresh, type PushView } from "@/components/push-decision";
import { pushForScan } from "@/lib/push-gate";
import { currentActor } from "@/lib/actor";
import { fixAvailability } from "@/lib/fix-run";
import { fixPrAvailability } from "@/lib/fix-pr";

function pushView(scanId: number): PushView | null {
  const p = pushForScan(scanId);
  if (!p) return null;
  return { id: p.id, status: p.status, sha: p.sha, branch: p.branch, pushedBy: p.pushed_by, decidedBy: p.decided_by, note: p.note, createdAt: p.created_at, decidedAt: p.decided_at, githubStatus: p.github_status, reviewer: p.reviewer, reviewStartedAt: p.review_started_at };
}

export const dynamic = "force-dynamic";


/** Claude Code + the GitHub account first; the API-based fix PR when only that is set up. */
function fixFor(repo: Parameters<typeof fixAvailability>[0] & Parameters<typeof fixPrAvailability>[0]) {
  const a = fixAvailability(repo);
  if (a.ok) return a;
  return repo.fix_prs && fixPrAvailability(repo).ok ? { ok: true } : a;
}

export default async function ScanPage({ params }: { params: Promise<{ id: string }> }) {
  const scan = getScan(Number((await params).id));
  if (!scan) notFound();
  const repo = getRepo(scan.repo_id)!;
  const push = pushView(scan.id);
  const me = await currentActor();

  if (scan.status === "queued" || scan.status === "running") {
    return (
      <div className="space-y-4">
        <Header repoId={repo.id} name={repo.full_name} scanId={scan.id} />
        {push && <PushDecision push={push} scanDone={false} me={me} />}
        {push?.status === "pending" && <PushAutoRefresh />}
        <ScanProgress scanId={scan.id} />
        <LiveView scanId={scan.id} />
      </div>
    );
  }

  const findings = scanFindings(scan.id);
  const prompts = scanPrompts(scan.id);
  const fixed = fixedSincePrevious(scan);
  const runs = moduleRuns(scan.id);
  const ran = new Set(runs.map((r) => r.module));
  const options = moduleOptions().filter((m) => ran.has(m.id));
  const prev = db()
    .prepare("SELECT score FROM scans WHERE repo_id = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 1")
    .get(scan.repo_id, scan.id) as { score: number } | undefined;
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) if (f.status === "open" || f.status === "prompt_copied") counts[f.severity]++;
  // Leaked keys still in git history: no code change clears these, only rotating the key.
  const historyLeaks = new Set(
    findings.filter((f) => f.module === "secrets" && f.in_history_only && (f.severity === "critical" || f.severity === "high") && (f.status === "open" || f.status === "prompt_copied")).map((f) => f.evidence),
  ).size;

  return (
    <div className="space-y-6">
      <Header repoId={repo.id} name={repo.full_name} scanId={scan.id} />
      {push && <PushDecision push={push} scanDone me={me} />}
      {push?.status === "pending" && <PushAutoRefresh />}
      {scan.status === "failed" ? (
        <div className="card border-crit/40 p-4 text-sm text-crit">Scan failed: {scan.error}</div>
      ) : (
        <div className="card flex flex-wrap items-center gap-6 p-5">
          <ScoreRing score={scan.score} size={96} />
          <div className="space-y-1 text-sm">
            <div>
              Score <b>{scan.score}</b> <Trend now={scan.score} before={prev?.score} />
              {scan.score === 40 && counts.critical > 0 && <span className="ml-2 text-xs text-muted">(capped at 40 while a Critical is open)</span>}
            </div>
            <div className="text-muted">
              {scan.branch ?? "working tree"} {scan.commit_sha && <code className="text-xs">{scan.commit_sha.slice(0, 7)}</code>} · {scan.trigger} · {timeAgo(scan.finished_at)}
            </div>
            <div className="text-muted">Claude tokens used: {scan.claude_tokens.toLocaleString()}</div>
            {historyLeaks > 0 && (
              <div className="max-w-xl text-xs text-crit">
                {historyLeaks === 1 ? "A leaked key is" : `${historyLeaks} leaked keys are`} still in git history. Code changes cannot clear this: rotate the key where it was issued, then set the finding to
                &ldquo;Fixed / rotated&rdquo; below. The score updates straight away.
              </div>
            )}
          </div>
          <div className="ml-auto flex gap-3 text-center text-sm">
            {(["critical", "high", "medium", "low"] as const).map((s) => (
              <div key={s} className="w-20 rounded-lg border border-line px-2 py-2">
                <div className="text-2xl font-semibold tabular-nums">{counts[s]}</div>
                <div className="text-xs capitalize text-muted">{s}</div>
              </div>
            ))}
          </div>
        </div>
      )}
      {scan.status === "done" && <ReportActions scanId={scan.id} />}
      {scan.status === "done" && <ModuleCards options={options} runs={runs} />}
      {fixed.length > 0 && (
        <div className="card border-good/40 p-4 text-sm">
          <b className="text-good">{fixed.length} fixed since the previous scan:</b>{" "}
          {fixed.slice(0, 6).map((f) => f.title).join(" · ")}
          {fixed.length > 6 && " …"}
        </div>
      )}
      {scan.status === "done" && <SecurityPanel run={runs.find((r) => r.module === "security")} />}
      {scan.status === "done" && <FeatureChecklist run={runs.find((r) => r.module === "features")} findings={findings} prompts={prompts} />}
      {scan.status === "done" && <LiveResults scanId={scan.id} />}
      {scan.status === "done" && <FindingsView scanId={scan.id} findings={findings} prompts={prompts} fix={fixFor(repo)} modules={options.map((o) => ({ id: o.id, name: o.name }))} />}
    </div>
  );
}

function Header({ repoId, name, scanId }: { repoId: number; name: string; scanId: number }) {
  return (
    <div className="flex items-baseline gap-3">
      <Link href={`/repos/${repoId}`} className="text-2xl font-semibold hover:text-accent">{name}</Link>
      <span className="text-muted">scan #{scanId}</span>
    </div>
  );
}
