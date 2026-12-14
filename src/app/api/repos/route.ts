import fs from "node:fs";
import { githubUserToken } from "@/lib/github-user";
import { gh } from "@/lib/github";
import path from "node:path";
import { NextResponse } from "next/server";
import { audit, db } from "@/lib/db";
import { startScan } from "@/lib/scan/orchestrator";
import { AddRepoBody, parseBody } from "@/lib/validate";
import type { ModuleId } from "@/lib/scan/types";

/** Add a repo (from the GitHub picker or a local folder) and optionally start a scan. */
export async function POST(req: Request) {
  const parsed = await parseBody(req, AddRepoBody);
  if ("error" in parsed) return parsed.error;
  const b = parsed.data;
  let repoId: number;
  if (b.source === "local") {
    const p = path.resolve(b.path);
    if ( !fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      return NextResponse.json({ error: "Folder not found" }, { status: 400 });
    }
    db()
      .prepare(
        `INSERT INTO repositories (source, full_name, local_path, default_branch) VALUES ('local', ?, ?, NULL)
         ON CONFLICT(source, full_name) DO UPDATE SET local_path = excluded.local_path`,
      )
      .run(`local/${path.basename(p)}`, p);
    repoId = (db().prepare("SELECT id FROM repositories WHERE source = 'local' AND full_name = ?").get(`local/${path.basename(p)}`) as { id: number }).id;
  } else {
    if (b.installation_id) {
      const known = db().prepare("SELECT 1 FROM github_installations WHERE installation_id = ?").get(b.installation_id);
      if (!known) return NextResponse.json({ error: "Unknown installation" }, { status: 400 });
    } else {
      // Connected account: only repos that account can actually read.
      const t = githubUserToken();
      if (!t) return NextResponse.json({ error: "Connect your GitHub account in Settings first." }, { status: 400 });
      const ok = await gh<{ id: number }>(`/repos/${b.full_name}`, `Bearer ${t.token}`).then((r) => r.id === b.github_repo_id, () => false);
      if (!ok) return NextResponse.json({ error: `Your GitHub account cannot read ${b.full_name}.` }, { status: 400 });
    }
    db()
      .prepare(
        `INSERT INTO repositories (source, github_repo_id, installation_id, full_name, language, default_branch, private)
         VALUES ('github', ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source, full_name) DO UPDATE SET github_repo_id = excluded.github_repo_id,
           installation_id = COALESCE(excluded.installation_id, repositories.installation_id), language = excluded.language, default_branch = excluded.default_branch`,
      )
      .run(b.github_repo_id, b.installation_id ?? null, b.full_name, b.language ?? null, b.default_branch ?? "main", b.private ? 1 : 0);
    repoId = (db().prepare("SELECT id FROM repositories WHERE source = 'github' AND full_name = ?").get(b.full_name) as { id: number }).id;
  }
  audit("repo.add", { repoId, source: b.source });
  const scanId = b.scan ? startScan(repoId, "manual", b.source === "github" ? b.branch : null, b.modules as ModuleId[] | undefined) : null;
  return NextResponse.json({ repoId, scanId });
}
