import Link from "next/link";
import { githubConfigured, installUrl } from "@/lib/github";
import { installations, moduleOptions } from "@/lib/queries";
import { RepoPicker, LocalRepoForm } from "@/components/repo-picker";
import { GithubAccount } from "@/components/github-account";
import { githubUserToken } from "@/lib/github-user";

export const dynamic = "force-dynamic";

export default function ReposPage() {
  const modules = moduleOptions();
  const configured = githubConfigured();
  const insts = installations();
  const account = !!githubUserToken();
  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold">Repos</h1>
        <p className="text-sm text-muted">Pick a repo, branch and modules, then run a scan. Code is cloned into a temp folder and deleted after the scan.</p>
      </div>

      <section className="card p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="font-semibold">GitHub</h2>
          {configured && installUrl() && (
            <a href="/api/github/install" className="btn">{insts.length ? "Add account or repos" : "Connect GitHub"}</a>
          )}
        </div>
        {account || (configured && insts.length > 0) ? (
          <div className="space-y-4">
            {account && <GithubAccount refreshOnConnect />}
            <RepoPicker modules={modules} />
          </div>
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-muted">Connect your GitHub account to pick a repo. Sign in with your browser through the GitHub CLI, or paste a token.</p>
            <GithubAccount refreshOnConnect />
            {configured && <p className="text-xs text-muted">Or install the GitHub App (button above) for team webhooks and PR checks.</p>}
          </div>
        )}
      </section>

      <section className="card p-5">
        <h2 className="mb-1 font-semibold">Local folder</h2>
        <p className="mb-4 text-sm text-muted">Scan a repo already on this machine (it is scanned in place, nothing is copied). Try <code>fixtures/broken-repo</code> after running <code>npm run fixture</code>.</p>
        <LocalRepoForm modules={modules} />
      </section>
    </div>
  );
}
