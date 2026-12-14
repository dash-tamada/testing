"use client";

import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";

export interface GatePush {
  id: number;
  scan_id: number | null;
  branch: string | null;
  sha: string;
  status: string;
  pushed_by: string | null;
  decided_by: string | null;
  created_at: string;
  scan_score: number | null;
  scan_status: string | null;
  reviewer: string | null;
}

/** Install the pre-push gate in a local repo and see its recent push requests. */
export function GatePanel(props: { repoId: number; installed: boolean; strict: boolean; problem?: string; chained: boolean; pushes: GatePush[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const act = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    const r = await fetch(`/api/repos/${props.repoId}/gate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    setBusy(false);
    if (!r.ok) setErr((await r.json().catch(() => ({}))).error ?? "Failed");
    router.refresh();
  };
  const tone: Record<string, string> = { pending: "text-high", approved: "text-good", blocked: "text-crit", expired: "text-muted" };
  return (
    <div className="card space-y-3 p-4 text-sm">
      <div className="flex items-center gap-2">
        <h2 className="font-semibold">Push gate</h2>
        <span className={`rounded-full px-2 py-0.5 text-xs ${props.installed ? "bg-good/10 text-good" : "bg-line text-muted"}`}>{props.installed ? "On" : "Off"}</span>
      </div>
      <p className="text-muted">
        When anyone runs <code>git push</code> in this folder, TestPilot tests the exact commit being pushed and notifies you. The push waits in their terminal until someone clicks Approve here (or Block).
      </p>
      {props.problem ? (
        <p className="text-high">{props.problem}</p>
      ) : props.installed ? (
        <div className="flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={props.strict} disabled={busy} onChange={(e) => act({ action: "strict", strict: e.target.checked })} />
            Block pushes while TestPilot is not running
          </label>
          <button className="btn ml-auto" disabled={busy} onClick={() => confirm("Remove the push gate from this repo?") && act({ action: "uninstall" })}>Remove gate</button>
        </div>
      ) : (
        <button className="btn-primary" disabled={busy} onClick={() => act({ action: "install" })}>Install push gate</button>
      )}
      {props.installed && (
        <p className="text-xs text-muted">
          Installed in <code>.git/hooks/pre-push</code>{props.chained && " (your earlier pre-push hook still runs first)"}. Skip it once with <code>git push --no-verify</code>.
        </p>
      )}
      {err && <p className="text-crit">{err}</p>}
      {props.pushes.length > 0 && (
        <table className="w-full text-left text-xs">
          <thead className="text-muted">
            <tr><th className="py-1">Push</th><th>By</th><th>Score</th><th>Status</th></tr>
          </thead>
          <tbody>
            {props.pushes.map((p) => (
              <tr key={p.id} className="border-t border-line">
                <td className="py-1.5">
                  {p.scan_id ? <Link className="text-accent" href={`/scans/${p.scan_id}`}>{p.branch} @ {p.sha.slice(0, 7)}</Link> : `${p.branch} @ ${p.sha.slice(0, 7)}`}
                </td>
                <td>{p.pushed_by ?? "—"}</td>
                <td>{p.scan_status === "done" ? p.scan_score : p.scan_status ?? "—"}</td>
                <td className={`capitalize ${tone[p.status] ?? ""}`}>{p.status}{p.decided_by ? ` · ${p.decided_by}` : p.reviewer ? ` · reviewing: ${p.reviewer}` : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
