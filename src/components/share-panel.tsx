"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { timeAgo } from "@/components/ui";

export interface ShareView {
  id: number;
  label: string | null;
  expires_at: string;
  revoked_at: string | null;
  last_viewed_at: string | null;
}

/** Read-only report links for client viewers: one repo, latest scan, expiring, revocable. */
export function SharePanel({ repoId, links }: { repoId: number; links: ShareView[] }) {
  const router = useRouter();
  const [days, setDays] = useState(30);
  const [label, setLabel] = useState("");
  const [fresh, setFresh] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const post = async (method: string, url: string, body?: unknown) => {
    const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error ?? r.statusText);
    return d;
  };
  return (
    <div className="card space-y-3 p-4 text-sm">
      <div>
        <h2 className="font-semibold">Share a read-only report</h2>
        <p className="text-muted">For a client: shows this repo's latest scan only (scores, findings with masked evidence, missing features). No fix prompts, code or other repos.</p>
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          setErr(null);
          try {
            const d = await post("POST", "/api/share", { repoId, days, label: label || undefined });
            setFresh(`${location.origin}${d.path}`);
            setLabel("");
            router.refresh();
          } catch (x) {
            setErr(String(x instanceof Error ? x.message : x));
          }
        }}
      >
        <input className="input w-56" placeholder="Label (e.g. client name)" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Share label" />
        <select className="input" value={days} onChange={(e) => setDays(Number(e.target.value))} aria-label="Link expiry">
          <option value={7}>Expires in 7 days</option>
          <option value={30}>Expires in 30 days</option>
          <option value={90}>Expires in 90 days</option>
        </select>
        <button className="btn-primary">Create link</button>
      </form>
      {fresh && (
        <p className="rounded border border-good/40 bg-good/5 p-2">
          Copy this link now; it is not shown again: <code className="select-all break-all font-mono text-xs">{fresh}</code>
        </p>
      )}
      {err && <p className="text-crit">{err}</p>}
      {links.length > 0 && (
        <ul className="divide-y divide-line">
          {links.map((l) => (
            <li key={l.id} className="flex items-center gap-3 py-1.5">
              <span className="font-medium">{l.label ?? `Link #${l.id}`}</span>
              <span className="text-muted">
                {l.revoked_at ? "revoked" : new Date(l.expires_at + "Z") < new Date() ? "expired" : `expires ${l.expires_at.slice(0, 10)}`} · {l.last_viewed_at ? `viewed ${timeAgo(l.last_viewed_at)}` : "not viewed"}
              </span>
              {!l.revoked_at && (
                <button type="button" className="ml-auto text-xs text-crit hover:underline" onClick={async () => (await post("DELETE", `/api/share?id=${l.id}`), router.refresh())}>
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
