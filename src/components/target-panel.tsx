"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export interface TargetView {
  url: string;
  token: string;
  verified_at: string | null;
  verify_method: string | null;
  is_production: number;
  allow_load: number;
  load_profile: string;
  load_peak: number;
  volume_rows: number;
  browsers: string;
  local: boolean;
}

export interface CredentialView {
  id: number;
  label: string;
  role: string;
  kind: string;
  hint: string;
}

async function call(url: string, method: string, body?: unknown) {
  const res = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const d = await res.json().catch(() => ({}));
  if (!res.ok && res.status !== 422) throw new Error((d.error ?? res.statusText) + (d.issues ? `: ${d.issues.join("; ")}` : ""));
  return d;
}

export function TargetPanel({ repoId, target, credentials, verifyPath }: { repoId: number; target: TargetView | null; credentials: CredentialView[]; verifyPath: string }) {
  const router = useRouter();
  const [url, setUrl] = useState(target?.url ?? "");
  const [prod, setProd] = useState(!!target?.is_production);
  const [load, setLoad] = useState(!!target?.allow_load);
  const [profile, setProfile] = useState(target?.load_profile ?? "stress");
  const [peak, setPeak] = useState(target?.load_peak ?? 20);
  const [volume, setVolume] = useState(target?.volume_rows ?? 0);
  const [browsers, setBrowsers] = useState<string[]>((target?.browsers ?? "chromium").split(","));
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setMsg(null);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card divide-y divide-line">
      <div className="p-4">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="font-semibold">Live testing target</h2>
          {target && (
            <span className={`rounded-full px-2 py-0.5 text-xs ${target.verified_at ? "bg-good/10 text-good" : "bg-high/10 text-high"}`}>
              {target.verified_at ? `verified (${target.verify_method})` : "not verified"}
            </span>
          )}
        </div>
        <p className="mb-3 text-sm text-muted">The running app the API, E2E, UI and load modules test. Use staging or a local dev server; TestPilot only sends requests to this host.</p>
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            run("save", async () => {
              await call("/api/targets", "POST", { repoId, url, isProduction: prod, allowLoad: load, loadProfile: profile, loadPeak: peak, volumeRows: volume, browsers });
              setMsg({ ok: true, text: "Saved." });
            });
          }}
        >
          <div className="flex gap-2">
            <input className="input flex-1 font-mono" placeholder="https://staging.example.com  or  http://localhost:3000" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Target URL" />
            <button className="btn-primary" disabled={!url || busy !== null}>{busy === "save" ? "Saving…" : "Save"}</button>
          </div>
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={prod} onChange={(e) => setProd(e.target.checked)} /> This is production (no form or write requests; smaller load stages)
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={load} onChange={(e) => setLoad(e.target.checked)} /> Allow load testing
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <label className="flex items-center gap-1.5">
              Load profile
              <select className="input py-1" value={profile} onChange={(e) => setProfile(e.target.value)} aria-label="Load profile">
                <option value="smoke">Smoke (5 users, 1 min)</option>
                <option value="load">Load (expected peak, 10 min)</option>
                <option value="stress">Stress (ramp until it breaks)</option>
                <option value="spike">Spike (5x peak, then recovery)</option>
                <option value="soak">Soak (half peak, 1 hour)</option>
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              Expected peak users
              <input className="input w-20 py-1" type="number" min={1} max={200} value={peak} onChange={(e) => setPeak(Number(e.target.value) || 1)} aria-label="Expected peak users" />
            </label>
            <label className="flex items-center gap-1.5" title="Seed this many records through the app's create endpoints, then time list and search pages. Staging only.">
              Volume mode rows
              <select className="input py-1" value={volume} onChange={(e) => setVolume(Number(e.target.value))} aria-label="Volume mode rows">
                <option value={0}>Off</option>
                <option value={10000}>10k</option>
                <option value={100000}>100k</option>
                <option value={1000000}>1M</option>
              </select>
            </label>
            <span className="flex items-center gap-2">
              E2E browsers
              {["chromium", "firefox", "webkit"].map((b) => (
                <label key={b} className="flex items-center gap-1">
                  <input type="checkbox" checked={browsers.includes(b)} onChange={(e) => setBrowsers((x) => (e.target.checked ? [...x, b] : x.length > 1 ? x.filter((y) => y !== b) : x))} /> {b}
                </label>
              ))}
            </span>
          </div>
        </form>
        {msg && <p className={`mt-2 text-sm ${msg.ok ? "text-good" : "text-crit"}`}>{msg.text}</p>}
      </div>

      {target && !target.verified_at && (
        <div className="space-y-2 p-4 text-sm">
          <div className="font-medium">Prove you own {new URL(target.url).host}</div>
          {target.local ? (
            <p className="text-muted">Local addresses verify instantly.</p>
          ) : (
            <ol className="list-decimal space-y-1 pl-5 text-muted">
              <li>
                Serve a file at <code className="font-mono text-ink">{new URL(target.url).origin}{verifyPath}</code> containing <code className="select-all font-mono text-ink">{target.token}</code>, or
              </li>
              <li>
                add a DNS TXT record on <code className="font-mono text-ink">{new URL(target.url).hostname}</code> (or <code className="font-mono text-ink">_testpilot.{new URL(target.url).hostname}</code>) with value{" "}
                <code className="select-all font-mono text-ink">testpilot-verification={target.token}</code>
              </li>
            </ol>
          )}
          <button
            className="btn-primary"
            disabled={busy !== null}
            onClick={() =>
              run("verify", async () => {
                const r = await call("/api/targets/verify", "POST", { repoId });
                setMsg({ ok: r.ok, text: r.ok ? `Verified: ${r.detail}` : `Not verified: ${r.detail}` });
              })
            }
          >
            {busy === "verify" ? "Checking…" : "Verify ownership"}
          </button>
        </div>
      )}

      {target && <Credentials repoId={repoId} credentials={credentials} busy={busy} run={run} />}
    </div>
  );
}

function Credentials({ repoId, credentials, busy, run }: { repoId: number; credentials: CredentialView[]; busy: string | null; run: (k: string, fn: () => Promise<void>) => void }) {
  const [kind, setKind] = useState<"form" | "header">("form");
  const [label, setLabel] = useState("");
  const [role, setRole] = useState("user");
  const [a, setA] = useState("");
  const [b, setB] = useState("");
  return (
    <div className="space-y-3 p-4 text-sm">
      <div>
        <div className="font-medium">Test logins</div>
        <p className="text-muted">Dummy accounts on the target (ARD: two normal users, one admin, one disabled). Encrypted at rest and decrypted only while a scan runs; never shown again or sent to Claude.</p>
      </div>
      {credentials.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line">
          {credentials.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-3 py-2">
              <span className="font-medium">{c.label}</span>
              <span className="rounded bg-stone-100 px-1.5 text-xs">{c.role}</span>
              <span className="text-xs text-muted">{c.kind === "form" ? "login form" : "header"}</span>
              <span className="flex-1 font-mono text-xs text-muted">{c.hint}</span>
              <button className="text-xs text-crit" disabled={busy !== null} onClick={() => run(`del${c.id}`, async () => void (await call(`/api/targets/credentials?id=${c.id}`, "DELETE")))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run("cred", async () => {
            await call("/api/targets/credentials", "POST", kind === "form" ? { repoId, kind, label, role, username: a, password: b } : { repoId, kind, label, role, name: a, value: b });
            setLabel("");
            setA("");
            setB("");
          });
        }}
      >
        <input className="input w-32" placeholder="Label (qa-user-1)" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Label" />
        <select className="input" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">
          <option value="user">user</option>
          <option value="admin">admin</option>
          <option value="disabled">disabled</option>
        </select>
        <select className="input" value={kind} onChange={(e) => setKind(e.target.value as "form" | "header")} aria-label="Kind">
          <option value="form">Login form</option>
          <option value="header">API header</option>
        </select>
        <input className="input w-48" placeholder={kind === "form" ? "Email or username" : "Header name (Authorization)"} value={a} onChange={(e) => setA(e.target.value)} aria-label={kind === "form" ? "Username" : "Header name"} autoComplete="off" />
        <input className="input w-48" type="password" placeholder={kind === "form" ? "Password" : "Header value (Bearer …)"} value={b} onChange={(e) => setB(e.target.value)} aria-label={kind === "form" ? "Password" : "Header value"} autoComplete="new-password" />
        <button className="btn-primary" disabled={!label || !a || !b || busy !== null}>{busy === "cred" ? "Adding…" : "Add login"}</button>
      </form>
    </div>
  );
}
