"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { FixRunRow } from "@/lib/db";

/** "Fix with Claude" for one fix prompt: start a run, follow it live, link the PR. */
export function FixWithClaude({ promptId, prUrl, fix }: { promptId: number; prUrl: string | null; fix: { ok: boolean; reason?: string } }) {
  const router = useRouter();
  const [run, setRun] = useState<FixRunRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [showLog, setShowLog] = useState(false);
  const logRef = useRef<HTMLPreElement>(null);

  // Pick up a run already in progress (or the last result) for this prompt.
  useEffect(() => {
    let live = true;
    setRun(null);
    setError(null);
    fetch(`/api/prompts/${promptId}/pr`)
      .then((r) => r.json())
      .then((d) => live && setRun(d.run ?? null))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [promptId]);

  // Follow a running run.
  useEffect(() => {
    if (run?.status !== "running") return;
    const t = setInterval(async () => {
      const d = await fetch(`/api/fix-runs/${run.id}`).then((r) => r.json()).catch(() => null);
      if (!d?.run) return;
      setRun(d.run);
      if (d.run.status !== "running") router.refresh();
    }, 2000);
    return () => clearInterval(t);
  }, [run?.id, run?.status, router]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [run?.log, showLog]);

  async function start() {
    if (!confirm("Claude Code will make this fix on a copy of the repo, then TestPilot pushes it to a new branch and opens a pull request for review. Your main branch is not changed. Continue?")) return;
    setStarting(true);
    setError(null);
    const r = await fetch(`/api/prompts/${promptId}/pr`, { method: "POST" });
    const d = await r.json().catch(() => ({}));
    setStarting(false);
    if (!r.ok) return setError(d.error ?? "Could not start");
    if (d.url) return router.refresh(); // API-based fix PR (no run to follow)
    const s = await fetch(`/api/fix-runs/${d.runId}`).then((x) => x.json()).catch(() => null);
    setRun(s?.run ?? null);
    setShowLog(true);
  }

  const busy = starting || run?.status === "running";
  const url = run?.pr_url ?? prUrl;

  return (
    <div className="w-full space-y-1">
      <div className="flex flex-wrap items-center gap-2">
        {url && (
          <a className="btn" href={url} target="_blank" rel="noreferrer">
            View pull request ↗
          </a>
        )}
        {!url || run?.status === "failed" ? (
          <button className="btn" disabled={!fix.ok || busy} title={fix.ok ? "Claude fixes it on a new branch and opens a pull request" : fix.reason} onClick={start}>
            {busy ? "Claude is fixing…" : run?.status === "failed" ? "Try again with Claude" : "Fix with Claude → PR"}
          </button>
        ) : null}
        {run && (
          <button className="text-xs text-muted underline" onClick={() => setShowLog((v) => !v)}>
            {showLog ? "Hide details" : "Details"}
          </button>
        )}
      </div>
      {!fix.ok && !url && <p className="text-xs text-muted">{fix.reason}</p>}
      {run?.status === "running" && <p className="text-xs text-muted">⏳ {run.stage}… (this can take several minutes)</p>}
      {run?.status === "done" && <p className="text-xs text-good">✓ Pushed branch {run.branch} and opened a pull request. Review it on GitHub before merging.</p>}
      {run?.status === "failed" && <p className="text-xs text-crit">{run.error}</p>}
      {error && <p className="text-xs text-crit">{error}</p>}
      {showLog && run?.log && (
        <pre ref={logRef} className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md bg-stone-900 p-2 font-mono text-[11px] leading-snug text-stone-100">
          {run.log}
        </pre>
      )}
    </div>
  );
}
