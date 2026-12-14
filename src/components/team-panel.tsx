"use client";

import { useCallback, useEffect, useState } from "react";

interface Code {
  id: number;
  code: string;
  role: "dev" | "viewer";
  expires_at: string;
  used_by: string | null;
  state: "open" | "used" | "expired" | "revoked";
}
interface Team {
  enabled: boolean;
  lan: boolean;
  listening: string | null;
  addresses: string[];
  codes: Code[];
}

async function call(body: unknown) {
  const r = await fetch("/api/team", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.issues?.[0]?.replace(/^\w+: /, "") ?? d.error ?? "Failed");
  return d;
}

/** Turn on team sign-in (single-user mode), or manage join codes and network access (owner). */
export function TeamPanel({ mode }: { mode: "setup" | "owner" }) {
  const [t, setT] = useState<Team | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({ login: "", name: "", password: "" });
  const [role, setRole] = useState<"dev" | "viewer">("dev");
  const [copied, setCopied] = useState<number | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/team");
    if (r.ok) setT(await r.json());
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const port = typeof window !== "undefined" ? window.location.port || "3100" : "3100";
  const base = t?.lan && t.addresses[0] ? `http://${t.addresses[0]}:${port}` : typeof window !== "undefined" ? window.location.origin : "";
  const copy = async (c: Code) => {
    await navigator.clipboard.writeText(`Join TestPilot: ${base}/login#code=${c.code}\nOr open ${base}/login and enter the code ${c.code}`);
    setCopied(c.id);
    setTimeout(() => setCopied(null), 1500);
  };

  if (mode === "setup")
    return (
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            const d = await call({ action: "setup", login: f.login, name: f.name || null, password: f.password });
            window.location.href = d.next ?? "/settings";
          });
        }}
      >
        <p className="text-muted">
          Turn on team sign-in to share this TestPilot. You become the owner (with an authenticator app code), and TestPilot makes 5 join codes. Each teammate opens TestPilot, picks <b>Join with a code</b>, and
          chooses a username and password. No GitHub setup needed.
        </p>
        <div className="grid gap-2 sm:grid-cols-3">
          <input className="input" placeholder="Your username" value={f.login} onChange={(e) => setF({ ...f, login: e.target.value })} required autoComplete="username" aria-label="Username" />
          <input className="input" placeholder="Your name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} aria-label="Name" />
          <input className="input" type="password" placeholder="Password (10+ characters)" minLength={10} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} required autoComplete="new-password" aria-label="Password" />
        </div>
        <button className="btn-primary" disabled={busy}>Turn on team sign-in</button>
        {err && <p className="text-crit">{err}</p>}
      </form>
    );

  if (!t) return <p className="text-muted">Loading…</p>;
  const open = t.codes.filter((c) => c.state === "open");
  const listeningAll = t.listening === "0.0.0.0";
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-medium">Join codes</h3>
          <span className="text-xs text-muted">single use · valid 7 days · {open.length} unused</span>
          <select className="input ml-auto py-1" value={role} onChange={(e) => setRole(e.target.value as "dev" | "viewer")} aria-label="Role for new codes">
            <option value="dev">dev (run scans, review pushes)</option>
            <option value="viewer">viewer (read only)</option>
          </select>
          <button className="btn" disabled={busy} onClick={() => run(() => call({ action: "codes", n: 5, role }))}>Generate 5 codes</button>
        </div>
        {t.codes.length === 0 ? (
          <p className="text-muted">No codes yet.</p>
        ) : (
          <table className="w-full text-left text-xs">
            <thead className="text-muted">
              <tr><th className="py-1">Code</th><th>Role</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {t.codes.map((c) => (
                <tr key={c.id} className="border-t border-line">
                  <td className={`py-1.5 font-mono ${c.state === "open" ? "" : "text-muted line-through"}`}>{c.code}</td>
                  <td>{c.role}</td>
                  <td className={c.state === "open" ? "text-good" : "text-muted"}>
                    {c.state === "used" ? `joined: ${c.used_by}` : c.state === "open" ? `open until ${c.expires_at.slice(0, 10)}` : c.state}
                  </td>
                  <td className="text-right">
                    {c.state === "open" && (
                      <>
                        <button className="text-accent" onClick={() => copy(c)}>{copied === c.id ? "Copied" : "Copy invite"}</button>
                        <button className="ml-3 text-muted hover:text-crit" disabled={busy} onClick={() => run(() => call({ action: "revoke", id: c.id }))}>Revoke</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="space-y-1 border-t border-line pt-3">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={t.lan} disabled={busy} onChange={(e) => run(() => call({ action: "lan", on: e.target.checked }))} />
          Let teammates on my network open TestPilot
        </label>
        <p className="text-xs text-muted">
          {t.lan
            ? listeningAll
              ? `On. Teammates open ${t.addresses.map((a) => `http://${a}:${port}`).join(" or ") || "this PC's address"}. Windows may ask to allow Node.js through the firewall.`
              : "Restart TestPilot (close it and open it from the shortcut) to apply. Windows may then ask to allow Node.js through the firewall; allow it for private networks."
            : listeningAll
              ? "Restart TestPilot to go back to this PC only."
              : "Off: only this PC can open TestPilot. Teammates elsewhere need this on (same Wi-Fi or office network), or a tunnel you set up."}
        </p>
      </div>
      {err && <p className="text-crit">{err}</p>}
    </div>
  );
}
