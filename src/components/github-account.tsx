"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

interface State {
  account: { login: string; name: string | null; source: "token" | "cli" } | null;
  cliInstalled: boolean;
  cliOff: boolean;
  app: boolean;
  windows: boolean;
}

/** Connect a GitHub account: the GitHub CLI login on this PC, or a pasted token. */
export function GithubAccount({ refreshOnConnect = false }: { refreshOnConnect?: boolean }) {
  const router = useRouter();
  const [s, setS] = useState<State | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/github/account");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = (await r.json()) as State;
      setS(d);
      return d;
    } catch (e) {
      const d: State = { account: null, cliInstalled: false, cliOff: false, app: false, windows: false };
      setS((prev) => prev ?? d);
      setErr(`Could not check GitHub (${e instanceof Error ? e.message : e}). Reload to try again.`);
      return d;
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      if (poll.current) clearInterval(poll.current);
    };
  }, [load]);

  const connected = () => {
    setWaiting(false);
    if (poll.current) clearInterval(poll.current);
    setMsg(null);
    if (refreshOnConnect) router.refresh();
  };

  async function act(body: unknown, method = "POST") {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch("/api/github/account", { method, headers: { "Content-Type": "application/json" }, body: method === "POST" ? JSON.stringify(body) : undefined });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error ?? "Failed");
      return d;
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function cliLogin() {
    const d = await act({ action: "cli-login" });
    if (!d) return;
    if (!d.ok) return setErr(d.detail);
    setMsg(d.detail);
    setWaiting(true);
    const started = Date.now();
    poll.current = setInterval(async () => {
      const st = await load();
      if (st.account) connected();
      else if (Date.now() - started > 10 * 60_000) {
        setWaiting(false);
        if (poll.current) clearInterval(poll.current);
        setMsg("Still not signed in. Finish in the GitHub window, then click Refresh.");
      }
    }, 3000);
  }

  if (!s) return <p className="text-sm text-muted">Checking GitHub…</p>;

  if (s.account)
    return (
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="h-2.5 w-2.5 rounded-full bg-good" />
        <span>
          Connected as <b>@{s.account.login}</b>
          {s.account.name && <span className="text-muted"> ({s.account.name})</span>}
          <span className="text-muted"> · {s.account.source === "cli" ? "using your GitHub CLI login" : "using a saved token"}</span>
        </span>
        <button
          className="btn ml-auto"
          disabled={busy}
          onClick={async () => {
            if (!confirm("Disconnect GitHub from TestPilot? Your GitHub CLI login is not touched.")) return;
            await act(null, "DELETE");
            await load();
            if (refreshOnConnect) router.refresh();
          }}
        >
          Disconnect
        </button>
      </div>
    );

  return (
    <div className="space-y-3 text-sm">
      <div className="flex flex-wrap gap-2">
        {s.cliInstalled && s.cliOff && (
          <button className="btn-primary" disabled={busy} onClick={async () => { await act({ action: "use-cli" }); const st = await load(); if (st.account) connected(); else setErr("The GitHub CLI is not signed in. Use Sign in with GitHub."); }}>
            Use my GitHub CLI login
          </button>
        )}
        {s.cliInstalled && (
          <button className={s.cliOff ? "btn" : "btn-primary"} disabled={busy || waiting} onClick={cliLogin}>
            {waiting ? "Waiting for GitHub sign-in…" : "Sign in with GitHub"}
          </button>
        )}
        <button className="btn" onClick={() => setShowToken(!showToken)}>{showToken ? "Hide token" : "Use a token instead"}</button>
        {waiting && <button className="btn" onClick={() => void load().then((st) => st.account && connected())}>Refresh</button>}
      </div>
      {!s.cliInstalled && (
        <p className="text-muted">
          Install the <a className="text-accent" href="https://cli.github.com" target="_blank" rel="noreferrer">GitHub CLI</a> to sign in with your browser, or paste a token.
        </p>
      )}
      {showToken && (
        <form
          className="flex flex-wrap gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const d = await act({ action: "token", token });
            if (d) {
              setToken("");
              setShowToken(false);
              await load();
              connected();
            }
          }}
        >
          <input className="input flex-1 font-mono" type="password" autoComplete="off" placeholder="ghp_… or github_pat_…" value={token} onChange={(e) => setToken(e.target.value)} aria-label="GitHub token" />
          <button className="btn-primary" disabled={busy || token.length < 10}>Save</button>
          <p className="w-full text-xs text-muted">
            Needs read access to your repos (and commit statuses to post push-gate results).{" "}
            <a className="text-accent" href="https://github.com/settings/tokens/new?scopes=repo&description=TestPilot" target="_blank" rel="noreferrer">Create a token</a>. Stored encrypted on this PC.
          </p>
        </form>
      )}
      {msg && <p className="text-muted">{msg}</p>}
      {err && <p className="text-crit">{err}</p>}
    </div>
  );
}
