import Link from "next/link";
import { notFound } from "next/navigation";
import { getRepo, latestModuleRuns, moduleOptions, repoScans } from "@/lib/queries";
import { UPCOMING } from "@/lib/scan/modules";
import { ScoreRing, Sparkline, timeAgo, scoreColor } from "@/components/ui";
import { ModuleCards } from "@/components/module-cards";
import { RunScanButton } from "@/components/run-scan";
import { TargetPanel } from "@/components/target-panel";
import { SharePanel } from "@/components/share-panel";
import { AutomationPanel } from "@/components/automation-panel";
import { getSchedule } from "@/lib/schedule";
import { SetupPanel } from "@/components/setup-panel";
import { HistoryChart } from "@/components/history-chart";
import { db } from "@/lib/db";
import { GatePanel } from "@/components/gate-panel";
import { gateState, listPushRequests } from "@/lib/push-gate";
import { listShareLinks } from "@/lib/report";
import { getTarget, isLocalHost, listCredentials, VERIFY_PATH } from "@/lib/targets";

export const dynamic = "force-dynamic";



export default async function RepoPage({ params }: { params: Promise<{ id: string }> }) {
  const repo = getRepo(Number((await params).id));
  if (!repo) notFound();
  const scans = repoScans(repo.id);
  const done = scans.filter((s) => s.status === "done");
  const latest = done[0];
  const options = moduleOptions();
  const runs = latestModuleRuns(repo.id);
  const target = getTarget(repo.id);
  const creds = target ? listCredentials(target.id) : [];

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-5">
        <ScoreRing score={latest?.score} size={88} />
        <div className="flex-1">
          <h1 className="text-2xl font-semibold">{repo.full_name}</h1>
          <p className="text-sm text-muted">
            {repo.source === "local" ? repo.local_path : `default branch ${repo.default_branch}`} · last scan {timeAgo(latest?.finished_at)}
          </p>
        </div>
        <Sparkline values={done.slice().reverse().map((s) => s.score ?? 0)} />
      </div>

      <HistoryChart
        points={done
          .slice(0, 30)
          .reverse()
          .map((s) => ({
            id: s.id,
            score: s.score ?? 0,
            at: s.finished_at ?? s.created_at,
            trigger: s.trigger,
            crit: (db().prepare("SELECT COUNT(*) AS n FROM findings WHERE scan_id = ? AND severity = 'critical' AND status IN ('open','prompt_copied')").get(s.id) as { n: number }).n,
          }))}
      />

      <div className="card p-4">
        <RunScanButton key={String(!!target?.verified_at)} repoId={repo.id} defaultBranch={repo.default_branch} canPickBranch={repo.source === "github"} modules={options} liveReady={!!target?.verified_at} />
      </div>

      <TargetPanel
        repoId={repo.id}
        target={target && { url: target.url, token: target.token, verified_at: target.verified_at, verify_method: target.verify_method, is_production: target.is_production, allow_load: target.allow_load, load_profile: target.load_profile, load_peak: target.load_peak, volume_rows: target.volume_rows, browsers: target.browsers, local: isLocalHost(new URL(target.url).hostname) }}
        credentials={creds}
        verifyPath={VERIFY_PATH}
      />

      <ModuleCards options={options} runs={runs} upcoming={UPCOMING} />

      <SetupPanel repoId={repo.id} detected={repo.detected ? JSON.parse(repo.detected) : null} confirmed={repo.setup ? JSON.parse(repo.setup) : null} />

      <AutomationPanel
        repoId={repo.id}
        view={(() => {
          const s = getSchedule(repo.id);
          return { isGithub: repo.source === "github", blockMerge: !!repo.block_merge, fixPrs: !!repo.fix_prs, nightlyEnabled: !!s?.enabled, nightlyHour: s?.hour ?? 2, lastNightly: s?.last_run_on ?? null };
        })()}
      />

      {repo.source === "local" && (
        <GatePanel
          repoId={repo.id}
          {...(await gateState(repo))}
          pushes={listPushRequests({ repoId: repo.id, limit: 8 }).map(({ id, scan_id, branch, sha, status, pushed_by, decided_by, created_at, scan_score, scan_status, reviewer }) => ({ id, scan_id, branch, sha, status, pushed_by, decided_by, created_at, scan_score, scan_status, reviewer }))}
        />
      )}

      <SharePanel repoId={repo.id} links={listShareLinks(repo.id).map(({ id, label, expires_at, revoked_at, last_viewed_at }) => ({ id, label, expires_at, revoked_at, last_viewed_at }))} />

      <div className="card">
        <div className="border-b border-line px-4 py-3 font-semibold">Scan history</div>
        <table className="w-full text-sm">
          <thead className="text-left text-xs uppercase tracking-wide text-muted">
            <tr>
              <th className="px-4 py-2">Scan</th>
              <th>Trigger</th>
              <th>Branch / commit</th>
              <th>Status</th>
              <th>Score</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {scans.map((s) => (
              <tr key={s.id}>
                <td className="px-4 py-2"><Link href={`/scans/${s.id}`} className="text-accent">#{s.id}</Link></td>
                <td>{s.trigger}</td>
                <td className="font-mono text-xs">{s.branch ?? "—"} {s.commit_sha?.slice(0, 7)}</td>
                <td className={s.status === "failed" ? "text-crit" : ""}>{s.status}</td>
                <td className={`font-semibold tabular-nums ${scoreColor(s.score)}`}>{s.score ?? "–"}</td>
                <td className="text-muted">{timeAgo(s.finished_at ?? s.created_at)}</td>
              </tr>
            ))}
            {scans.length === 0 && (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-muted">No scans yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
