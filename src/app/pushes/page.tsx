import Link from "next/link";
import { listPushRequests } from "@/lib/push-gate";
import { timeAgo } from "@/components/ui";

export const dynamic = "force-dynamic";

const TONE: Record<string, string> = { pending: "text-high", approved: "text-good", blocked: "text-crit", expired: "text-muted" };

export default function PushesPage() {
  const rows = listPushRequests({ limit: 100 });
  const pending = rows.filter((r) => r.status === "pending");
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">Pushes</h1>
        <p className="text-sm text-muted">Pushes held by the push gate. Open one to see its test results and approve or block it.</p>
      </div>
      {pending.length > 0 && (
        <div className="card border-high/50 p-4 text-sm">
          <b>{pending.length} waiting for approval</b>
          <ul className="mt-2 space-y-1">
            {pending.map((p) => (
              <li key={p.id}>
                <Link className="text-accent" href={`/scans/${p.scan_id}`}>
                  {p.full_name} · {p.branch} @ {p.sha.slice(0, 7)}
                </Link>{" "}
                <span className="text-muted">by {p.pushed_by ?? "unknown"} · {timeAgo(p.created_at)} · test {p.scan_status === "done" ? `done, score ${p.scan_score}` : p.scan_status}</span>{" "}
                {p.reviewer ? <span className="rounded-full bg-accent/10 px-2 py-0.5 text-xs text-accent">being reviewed by {p.reviewer}</span> : <span className="rounded-full bg-high/10 px-2 py-0.5 text-xs text-high">needs a reviewer</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="card overflow-x-auto p-4">
        {rows.length === 0 ? (
          <p className="text-sm text-muted">No pushes yet. Install the push gate on a local repo from its page.</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-xs text-muted">
              <tr><th className="py-1">Repo</th><th>Push</th><th>By</th><th>When</th><th>Score</th><th>Status</th></tr>
            </thead>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id} className="border-t border-line">
                  <td className="py-2">{p.full_name}</td>
                  <td>{p.scan_id ? <Link className="text-accent" href={`/scans/${p.scan_id}`}>{p.branch} @ {p.sha.slice(0, 7)}</Link> : p.sha.slice(0, 7)}</td>
                  <td>{p.pushed_by ?? "—"}</td>
                  <td className="text-muted">{timeAgo(p.created_at)}</td>
                  <td>{p.scan_status === "done" ? p.scan_score : p.scan_status ?? "—"}</td>
                  <td className={`capitalize ${TONE[p.status]}`}>{p.status}{p.decided_by ? ` · ${p.decided_by}` : p.reviewer ? ` · reviewing: ${p.reviewer}` : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
