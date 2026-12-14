"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export interface PushView {
  id: number;
  status: "pending" | "approved" | "blocked" | "expired";
  sha: string;
  branch: string | null;
  pushedBy: string | null;
  decidedBy: string | null;
  note: string | null;
  createdAt: string;
  decidedAt: string | null;
  githubStatus: string | null;
  reviewer: string | null;
  reviewStartedAt: string | null;
}

const since = (t: string | null) => {
  if (!t) return "";
  const m = Math.max(0, Math.round((Date.now() - new Date(t.replace(" ", "T") + "Z").getTime()) / 60000));
  return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
};

/** Banner on a push-gate scan: someone is waiting in their terminal for this decision. */
export function PushDecision({ push, scanDone, me }: { push: PushView; scanDone: boolean; me: string }) {
  const router = useRouter();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const other = push.reviewer && push.reviewer !== me ? push.reviewer : null;
  const decide = async (decision: "approve" | "block" | "review" | "takeover" | "release") => {
    if (decision === "approve" && !scanDone && !confirm("The test is still running. Approve the push anyway?")) return;
    if ((decision === "approve" || decision === "block") && other && !confirm(`${other} is reviewing this push. ${decision === "approve" ? "Approve" : "Block"} it anyway?`)) return;
    if (decision === "takeover" && !confirm(`Take over the review from ${other}?`)) return;
    setBusy(true);
    setErr(null);
    const r = await fetch(`/api/pushes/${push.id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision, note: note || null }) });
    setBusy(false);
    if (!r.ok) setErr((await r.json().catch(() => ({}))).error ?? "Failed");
    router.refresh();
  };
  const who = push.pushedBy ?? "Someone";
  const target = `${push.branch ?? "?"} @ ${push.sha.slice(0, 7)}`;

  if (push.status !== "pending") {
    const tone = push.status === "approved" ? "border-good/40 text-good" : push.status === "blocked" ? "border-crit/40 text-crit" : "border-line text-muted";
    return (
      <div className={`card p-4 text-sm ${tone}`}>
        <b className="capitalize">Push {push.status}</b>
        <span className="text-ink">
          {" "}
          · {target}
          {push.decidedBy && <> · by {push.decidedBy}</>}
          {push.note && <> · “{push.note}”</>}
        </span>
        {push.status === "expired" && <span className="text-muted"> · no decision within the time limit; the push was cancelled</span>}
        {push.githubStatus && <div className="mt-1 text-xs text-muted">GitHub commit status: {push.githubStatus}</div>}
      </div>
    );
  }
  return (
    <div className="card space-y-3 border-high/50 bg-high/5 p-4 text-sm">
      <div>
        <b>Push waiting for approval.</b> {who} is pushing <code className="text-xs">{target}</code> and their <code className="text-xs">git push</code> is paused until you decide.
        {!scanDone && <span className="text-muted"> The test is still running.</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-white px-3 py-2">
        {push.reviewer ? (
          <>
            <span className="h-2 w-2 animate-pulse rounded-full bg-accent" />
            <span>
              {other ? <b>{other}</b> : <b>You</b>} {other ? "is" : "are"} reviewing this push <span className="text-muted">· started {since(push.reviewStartedAt)}</span>
            </span>
            {other ? (
              <button className="btn ml-auto" disabled={busy} onClick={() => decide("takeover")}>Take over</button>
            ) : (
              <button className="btn ml-auto" disabled={busy} onClick={() => decide("release")}>Stop reviewing</button>
            )}
          </>
        ) : (
          <>
            <span className="text-muted">Nobody is reviewing this yet.</span>
            <button className="btn-primary ml-auto" disabled={busy} onClick={() => decide("review")}>Start review</button>
          </>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input className="input flex-1" placeholder="Note for the person pushing (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
        <button className="btn-primary" disabled={busy} onClick={() => decide("approve")}>Approve push</button>
        <button className="btn border-crit/40 text-crit" disabled={busy} onClick={() => decide("block")}>Block push</button>
      </div>
      {err && <p className="text-crit">{err}</p>}
    </div>
  );
}

/** Refreshes the page while a push is pending, so a decision made elsewhere shows up. */
export function PushAutoRefresh() {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => router.refresh(), 5000);
    return () => clearInterval(t);
  }, [router]);
  return null;
}
