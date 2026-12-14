import { NextResponse } from "next/server";
import { githubConfigured, listInstallationRepos } from "@/lib/github";
import { githubUserToken, listUserRepos } from "@/lib/github-user";
import { installations } from "@/lib/queries";

export const dynamic = "force-dynamic";

/** Repos from GitHub App installations plus the connected account (App entries win on duplicates). */
export async function GET() {
  const app = githubConfigured();
  const account = !!githubUserToken();
  if (!app && !account) return NextResponse.json({ configured: false, repos: [] });
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  if (app) {
    for (const inst of installations()) {
      try {
        for (const r of await listInstallationRepos(inst.installation_id)) {
          seen.add(r.full_name);
          out.push({ installation_id: inst.installation_id, github_repo_id: r.id, full_name: r.full_name, owner: r.owner.login, language: r.language, default_branch: r.default_branch, pushed_at: r.pushed_at, private: r.private });
        }
      } catch (e) {
        errors.push(`${inst.account_login ?? inst.installation_id}: ${e instanceof Error ? e.message : e}`);
      }
    }
  }
  if (account) {
    try {
      for (const r of await listUserRepos()) {
        if (seen.has(r.full_name)) continue;
        out.push({ installation_id: null, github_repo_id: r.id, full_name: r.full_name, owner: r.owner.login, language: r.language, default_branch: r.default_branch, pushed_at: r.pushed_at, private: r.private });
      }
    } catch (e) {
      errors.push(`GitHub account: ${e instanceof Error ? e.message : e}`);
    }
  }
  return NextResponse.json({ configured: true, repos: out, errors });
}
