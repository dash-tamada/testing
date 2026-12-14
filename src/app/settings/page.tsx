import { githubConfigured, installUrl } from "@/lib/github";
import { claudeConfigured, claudeMode } from "@/lib/claude";
import { installations, recentAudit } from "@/lib/queries";
import { timeAgo } from "@/components/ui";
import { NotifyForm } from "@/components/notify-form";
import { WhatsappPanel } from "@/components/whatsapp-panel";
import { channels, getSetting } from "@/lib/notify";
import { db } from "@/lib/db";
import { recentMail } from "@/lib/mail/catcher";
import { authEnabled, oauthEnabled } from "@/lib/auth/session";
import { currentSession, listUsers } from "@/lib/auth/users";
import { UsersPanel } from "@/components/users-panel";
import { GithubAccount } from "@/components/github-account";
import { TeamPanel } from "@/components/team-panel";
import { codesEnabled } from "@/lib/auth/team";

export const dynamic = "force-dynamic";

const ERRORS: Record<string, string> = {
  "github-not-configured": "Set GITHUB_APP_SLUG (and the other GitHub App values) in .env.local first.",
  "missing-installation": "GitHub did not send an installation id.",
  "install-verify-failed": "Could not verify the installation with GitHub. Check GITHUB_APP_ID and the private key path.",
};

export default async function Settings({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const { error } = await searchParams;
  const insts = installations();
  const log = recentAudit(25);
  const targets = db()
    .prepare(
      `SELECT r.full_name, t.url, t.verified_at, t.verify_method, t.is_production, t.allow_load,
         (SELECT COUNT(*) FROM test_credentials c WHERE c.target_id = t.id) AS creds,
         s.enabled AS nightly, s.hour
       FROM targets t JOIN repositories r ON r.id = t.repo_id LEFT JOIN schedules s ON s.repo_id = t.repo_id ORDER BY r.full_name`,
    )
    .all() as { full_name: string; url: string; verified_at: string | null; verify_method: string | null; is_production: number; allow_load: number; creds: number; nightly: number | null; hour: number | null }[];
  const schedules = db().prepare("SELECT r.full_name, s.hour, s.last_run_on FROM schedules s JOIN repositories r ON r.id = s.repo_id WHERE s.enabled = 1 ORDER BY s.hour").all() as { full_name: string; hour: number; last_run_on: string | null }[];
  const mail = recentMail(10);
  const mailPort = process.env.TESTPILOT_MAILCATCHER_PORT;
  const session = await currentSession();
  const isOwner = !authEnabled() || session?.role === "owner";
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Settings</h1>
      {error && <div className="card border-crit/40 p-3 text-sm text-crit">{ERRORS[error] ?? error}</div>}

      {isOwner && (
        <section className="card space-y-3 p-5 text-sm">
          <div>
            <h2 className="font-semibold">GitHub account</h2>
            <p className="text-muted">Connect your own GitHub to scan your repos and post push-gate results on commits. No GitHub App needed; for a team with webhooks and PR checks, use the GitHub App below.</p>
          </div>
          <GithubAccount />
        </section>
      )}

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">GitHub App (teams, optional)</h2>
        <Row label="App credentials" ok={githubConfigured()} detail={githubConfigured() ? `App id ${process.env.GITHUB_APP_ID}` : "GITHUB_APP_ID / GITHUB_APP_PRIVATE_KEY_PATH missing"} />
        <Row label="Install link" ok={Boolean(installUrl())} detail={installUrl() ?? "GITHUB_APP_SLUG missing"} />
        <Row label="Webhook secret" ok={Boolean(process.env.GITHUB_WEBHOOK_SECRET)} detail="Needed for scan-on-push and PR scans" />
        <div className="pt-2">
          <div className="mb-1 text-muted">Installations</div>
          {insts.length ? (
            <ul className="list-inside list-disc">
              {insts.map((i) => (
                <li key={i.id}>{i.account_login} <span className="text-muted">(installation {i.installation_id})</span></li>
              ))}
            </ul>
          ) : (
            <p className="text-muted">None yet.</p>
          )}
        </div>
      </section>

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Claude fix prompts</h2>
        <Row
          label="Claude"
          ok={claudeConfigured()}
          detail={
            claudeMode() === "api"
              ? `API, model ${process.env.TESTPILOT_CLAUDE_MODEL || "claude-sonnet-5-5"}, budget ${process.env.TESTPILOT_CLAUDE_TOKEN_BUDGET || 40000} output tokens per scan`
              : claudeMode() === "cli"
                ? "Using the Claude Code CLI you are signed in to on this machine — no API key needed"
                : "Not available: prompts use the built-in template. Install and sign in to Claude Code, or set ANTHROPIC_API_KEY / sign in with `ant auth login`."
          }
        />
        <p className="text-muted">Only masked evidence and code with secrets scrubbed is sent to Claude. Critical and High groups are rewritten by Claude; the rest use the template.{claudeMode() === "cli" && " On the CLI login Claude also writes the architecture review, E2E user flows and feature review. Only the screenshot (vision) review and Open fix PR need the API."}</p>
      </section>

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Members</h2>
        {authEnabled() ? (
          isOwner ? (
            <div className="space-y-5">
              {codesEnabled() && <TeamPanel mode="owner" />}
              <UsersPanel githubInvite={oauthEnabled()} me={session?.login ?? ""} users={listUsers().map((u) => ({ id: u.id, login: u.login, role: u.role, twofa: !!u.totp_enabled, lastLogin: u.last_login_at }))} />
            </div>
          ) : (
            <p className="text-muted">Signed in as {session?.login} ({session?.role}). Owners manage members.</p>
          )
        ) : (
          <div className="space-y-2">
            <p className="text-muted">Local single-user mode: no sign-in, and only this PC can open TestPilot.</p>
            <TeamPanel mode="setup" />
            <p className="text-xs text-muted">Teams that prefer GitHub sign-in can set GITHUB_OAUTH_CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET and TESTPILOT_SESSION_SECRET instead (see README).</p>
          </div>
        )}
      </section>

      {isOwner && (
        <section className="card space-y-3 p-5 text-sm">
          <div>
            <h2 className="font-semibold">WhatsApp</h2>
            <p className="text-muted">Link your WhatsApp like WhatsApp Web, by scanning a QR code. No Twilio account needed.</p>
          </div>
          <WhatsappPanel />
        </section>
      )}

      {isOwner && <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Notifications</h2>
        <NotifyForm
          initial={{
            alertEmailTo: getSetting("alert_email_to") ?? "",
            alertWhatsappTo: getSetting("alert_whatsapp_to") ?? "",
            alertSlack: getSetting("alert_slack") !== "off",
            weeklyEmailTo: getSetting("weekly_email_to") ?? "",
            weeklyDay: Number(getSetting("weekly_day") ?? 1),
            weeklyHour: Number(getSetting("weekly_hour") ?? 9),
            channels: channels(),
          }}
        />
      </section>}

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Schedules</h2>
        {schedules.length ? (
          <ul className="divide-y divide-line">
            {schedules.map((s) => (
              <li key={s.full_name} className="flex gap-3 py-1.5">
                <span className="w-16 font-mono">{String(s.hour).padStart(2, "0")}:00</span>
                <span className="font-medium">{s.full_name}</span>
                <span className="text-muted">{s.last_run_on ? `last ran ${s.last_run_on}` : "not run yet"}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted">No nightly scans. Turn one on from a repo&apos;s Automation panel.</p>
        )}
      </section>

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Verified domains and test-login vault</h2>
        <p className="text-muted">Live, load and attack-style tests run only on verified hosts. Test logins are encrypted (AES-256-GCM) and decrypted only inside the runner; only their hints are shown here.</p>
        {targets.length ? (
          <table className="w-full text-left">
            <thead className="text-xs uppercase text-muted">
              <tr><th className="py-1">Repo</th><th>Target</th><th>Verified</th><th>Mode</th><th>Test logins</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {targets.map((t) => (
                <tr key={t.full_name}>
                  <td className="py-1.5 font-medium">{t.full_name}</td>
                  <td className="font-mono text-xs">{t.url}</td>
                  <td className={t.verified_at ? "text-good" : "text-crit"}>{t.verified_at ? `${t.verify_method} · ${timeAgo(t.verified_at)}` : "not verified"}</td>
                  <td>{t.is_production ? `production${t.allow_load ? " (load allowed)" : ""}` : "staging"}</td>
                  <td>{t.creds}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-muted">No targets yet.</p>
        )}
        <p className="text-muted">Vault key: {process.env.TESTPILOT_VAULT_KEY ? "TESTPILOT_VAULT_KEY (env)" : "local key file in data/"}.</p>
      </section>

      <section className="card space-y-2 p-5 text-sm">
        <h2 className="font-semibold">Mail catcher</h2>
        <p className="text-muted">
          {mailPort
            ? `Listening on 127.0.0.1:${mailPort}. Point the staging app's SMTP at it (no TLS, any login): mail is captured here and never delivered.`
            : "Off. Set TESTPILOT_MAILCATCHER_PORT (e.g. 1025) to capture the staging app's outgoing email instead of sending it."}
        </p>
        {mail.length > 0 && (
          <ul className="divide-y divide-line">
            {mail.map((m) => (
              <li key={m.id} className="py-1.5">
                <div className="flex gap-3"><span className="w-24 shrink-0 text-muted">{timeAgo(m.received_at)}</span><span className="font-medium">{m.subject}</span><span className="text-muted">to {m.rcpt_to}</span></div>
                <details className="ml-28"><summary className="cursor-pointer text-xs text-muted">Body</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap font-mono text-xs">{m.body}</pre></details>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card p-5 text-sm">
        <h2 className="mb-2 font-semibold">Audit log</h2>
        <ul className="divide-y divide-line">
          {log.map((l) => (
            <li key={l.id} className="flex gap-3 py-1.5">
              <span className="w-24 shrink-0 text-muted">{timeAgo(l.at)}</span>
              <span className="w-36 shrink-0 font-medium">{l.action}</span>
              <span className="truncate font-mono text-xs text-muted">{l.detail}</span>
            </li>
          ))}
          {log.length === 0 && <li className="py-2 text-muted">Nothing yet.</li>}
        </ul>
      </section>
    </div>
  );
}

function Row({ label, ok, detail }: { label: string; ok: boolean; detail: string }) {
  return (
    <div className="flex gap-3">
      <span className={ok ? "text-good" : "text-crit"}>{ok ? "●" : "○"}</span>
      <span className="w-36 font-medium">{label}</span>
      <span className="truncate text-muted">{detail}</span>
    </div>
  );
}
