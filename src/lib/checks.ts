import { audit, db, type RepoRow, type ScanRow } from "@/lib/db";
import { gh, githubConfigured, scopedToken } from "@/lib/github";
import { newCriticals, publicUrl } from "@/lib/notify";

/**
 * GitHub Check on push and PR scans (ARD automation hooks): score and top
 * findings on the commit. With "block merge" on for the repo, a new Critical
 * makes the check fail; mark "TestPilot" as a required check in branch
 * protection to actually block the merge.
 */

export interface CheckPayload {
  name: string;
  head_sha: string;
  status: "completed";
  conclusion: "success" | "failure" | "neutral";
  details_url: string;
  output: { title: string; summary: string };
}

export function checkPayload(repo: Pick<RepoRow, "block_merge">, scan: Pick<ScanRow, "id" | "score" | "commit_sha">, open: { severity: string; title: string; file: string | null; line: number | null }[], fresh: number): CheckPayload {
  const crit = open.filter((f) => f.severity === "critical").length;
  const high = open.filter((f) => f.severity === "high").length;
  const conclusion = fresh > 0 && repo.block_merge ? "failure" : crit > 0 ? "neutral" : "success";
  const top = open.slice(0, 10).map((f) => `- **${f.severity}** ${f.title}${f.file ? ` (\`${f.file}${f.line ? `:${f.line}` : ""}\`)` : ""}`);
  return {
    name: "TestPilot",
    head_sha: scan.commit_sha!,
    status: "completed",
    conclusion,
    details_url: `${publicUrl()}/scans/${scan.id}`,
    output: {
      title: `Score ${scan.score ?? "–"}/100 · ${crit} Critical, ${high} High${fresh ? ` · ${fresh} new Critical` : ""}`,
      summary: [
        fresh && repo.block_merge ? `**Blocking:** ${fresh} new Critical finding${fresh === 1 ? "" : "s"} since the last scan.` : "",
        top.length ? "Top findings:" : "No open findings.",
        ...top,
        "",
        `Fix prompts and evidence: ${publicUrl()}/scans/${scan.id}`,
      ]
        .filter((l) => l !== "")
        .join("\n")
        .slice(0, 60_000),
    },
  };
}

export async function postScanCheck(scanId: number): Promise<boolean> {
  const scan = db().prepare("SELECT * FROM scans WHERE id = ?").get(scanId) as ScanRow | undefined;
  if (!scan || scan.status !== "done" || !scan.commit_sha || !["push", "pr"].includes(scan.trigger)) return false;
  const repo = db().prepare("SELECT * FROM repositories WHERE id = ?").get(scan.repo_id) as unknown as RepoRow;
  if (repo.source !== "github" || !repo.installation_id || !repo.github_repo_id || !githubConfigured()) return false;
  const open = db()
    .prepare(
      `SELECT severity, title, file, line FROM findings WHERE scan_id = ? AND status IN ('open','prompt_copied')
       ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END LIMIT 50`,
    )
    .all(scanId) as { severity: string; title: string; file: string | null; line: number | null }[];
  const payload = checkPayload(repo, scan, open, newCriticals(scan).length);
  const token = await scopedToken(repo.installation_id, repo.github_repo_id, { checks: "write" });
  await gh(`/repos/${repo.full_name}/check-runs`, `token ${token}`, { method: "POST", body: JSON.stringify(payload) });
  audit("check.posted", { scanId, repo: repo.full_name, conclusion: payload.conclusion });
  return true;
}
