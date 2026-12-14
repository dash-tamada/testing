"use client";

import { useEffect, useState } from "react";

type Mode = "signin" | "join";

async function post(url: string, body: unknown): Promise<{ next?: string; error?: string }> {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return { error: d.issues?.[0]?.replace(/^\w+: /, "") ?? d.error ?? "Failed" };
  return d;
}

/** Username/password sign-in, and joining with a code from an owner. */
export function LoginForms({ github }: { github: boolean }) {
  const [mode, setMode] = useState<Mode>("signin");
  const [code, setCode] = useState("");
  const [login, setLogin] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Invite links carry the code in the #fragment, which never reaches the server or its logs.
  useEffect(() => {
    const fromHash = () => {
      const m = /code=([A-Za-z0-9-]+)/.exec(window.location.hash);
      if (m) {
        setCode(m[1]);
        setMode("join");
        history.replaceState(null, "", window.location.pathname);
      }
    };
    fromHash();
    window.addEventListener("hashchange", fromHash);
    return () => window.removeEventListener("hashchange", fromHash);
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const d = mode === "signin" ? await post("/api/auth/password", { login, password }) : await post("/api/auth/join", { code, login, name: name || null, password });
    setBusy(false);
    if (d.error) return setErr(d.error);
    window.location.href = d.next ?? "/";
  };

  return (
    <div className="space-y-4 text-left">
      <div className="flex rounded-lg border border-line p-1 text-sm">
        {(["signin", "join"] as const).map((m) => (
          <button key={m} type="button" className={`flex-1 rounded-md py-1.5 ${mode === m ? "bg-accent text-white" : "text-muted"}`} onClick={() => (setMode(m), setErr(null))}>
            {m === "signin" ? "Sign in" : "Join with a code"}
          </button>
        ))}
      </div>
      <form className="card space-y-3 p-4 text-sm" onSubmit={submit}>
        {mode === "join" && (
          <label className="block space-y-1">
            <span className="text-muted">Join code from your team owner</span>
            <input className="input w-full font-mono uppercase" placeholder="TP-XXXXX-XXXXX" value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="off" />
          </label>
        )}
        <label className="block space-y-1">
          <span className="text-muted">{mode === "join" ? "Choose a username" : "Username"}</span>
          <input className="input w-full" value={login} onChange={(e) => setLogin(e.target.value)} required autoComplete="username" />
        </label>
        {mode === "join" && (
          <label className="block space-y-1">
            <span className="text-muted">Your name (shown to the team)</span>
            <input className="input w-full" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
          </label>
        )}
        <label className="block space-y-1">
          <span className="text-muted">{mode === "join" ? "Choose a password (10+ characters)" : "Password"}</span>
          <input className="input w-full" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={mode === "join" ? 10 : 1} autoComplete={mode === "join" ? "new-password" : "current-password"} />
        </label>
        {err && <p className="text-crit">{err}</p>}
        <button className="btn-primary w-full" disabled={busy}>{busy ? "…" : mode === "join" ? "Join the team" : "Sign in"}</button>
      </form>
      {github && (
        <div className="text-center">
          <a className="btn inline-block" href="/api/auth/github">Sign in with GitHub</a>
        </div>
      )}
    </div>
  );
}
