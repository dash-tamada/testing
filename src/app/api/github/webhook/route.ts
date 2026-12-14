import { NextResponse } from "next/server";
import { audit, db, type RepoRow } from "@/lib/db";
import { verifyWebhook } from "@/lib/github";
import { startScan } from "@/lib/scan/orchestrator";

/** Push to the default branch and PR open/sync trigger a scan of repos already added to TestPilot. */
export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyWebhook(raw, req.headers.get("x-hub-signature-256"))) {
    return NextResponse.json({ error: "bad signature" }, { status: 401 });
  }
  const event = req.headers.get("x-github-event");
  const body = JSON.parse(raw);
  const repoId = body.repository?.id as number | undefined;
  const repo = repoId
    ? (db().prepare("SELECT * FROM repositories WHERE source = 'github' AND github_repo_id = ?").get(repoId) as unknown as RepoRow | undefined)
    : undefined;
  if (!repo) return NextResponse.json({ ignored: true });

  if (event === "push" && body.ref === `refs/heads/${repo.default_branch}`) {
    const scanId = startScan(repo.id, "push", repo.default_branch);
    audit("webhook.push", { repo: repo.full_name, scanId });
    return NextResponse.json({ scanId });
  }
  if (event === "pull_request" && ["opened", "synchronize", "reopened"].includes(body.action)) {
    // Fork PR branches are not in the base repo; scan only same-repo PRs.
    if (body.pull_request?.head?.repo?.id !== repoId) return NextResponse.json({ ignored: "fork" });
    const scanId = startScan(repo.id, "pr", body.pull_request.head.ref);
    audit("webhook.pr", { repo: repo.full_name, pr: body.number, scanId });
    return NextResponse.json({ scanId });
  }
  return NextResponse.json({ ignored: true });
}
