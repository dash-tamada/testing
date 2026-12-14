"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export interface AutomationView {
  isGithub: boolean;
  blockMerge: boolean;
  fixPrs: boolean;
  nightlyEnabled: boolean;
  nightlyHour: number;
  lastNightly: string | null;
}

/** Per-repo automation (ARD automation hooks): nightly scan, merge blocking, fix PRs. */
export function AutomationPanel({ repoId, view }: { repoId: number; view: AutomationView }) {
  const router = useRouter();
  const [v, setV] = useState(view);
  const [msg, setMsg] = useState<string | null>(null);
  const save = async (next: AutomationView) => {
    setV(next);
    const r = await fetch(`/api/repos/${repoId}/automation`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ blockMerge: next.blockMerge, fixPrs: next.fixPrs, nightly: { enabled: next.nightlyEnabled, hour: next.nightlyHour } }),
    });
    setMsg(r.ok ? "Saved" : ((await r.json().catch(() => ({}))).error ?? "Save failed"));
    setTimeout(() => setMsg(null), 1500);
    router.refresh();
  };
  return (
    <div className="card space-y-3 p-4 text-sm">
      <div className="flex items-center">
        <h2 className="font-semibold">Automation</h2>
        {msg && <span className="ml-auto text-xs text-muted">{msg}</span>}
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={v.nightlyEnabled} onChange={(e) => save({ ...v, nightlyEnabled: e.target.checked })} />
        Nightly scan at
        <select className="input py-0.5" value={v.nightlyHour} disabled={!v.nightlyEnabled} onChange={(e) => save({ ...v, nightlyHour: Number(e.target.value) })} aria-label="Nightly scan hour">
          {Array.from({ length: 24 }, (_, h) => (
            <option key={h} value={h}>{String(h).padStart(2, "0")}:00</option>
          ))}
        </select>
        <span className="text-muted">(this computer&apos;s time{v.lastNightly ? `, last ran ${v.lastNightly}` : ""})</span>
      </label>
      <label className={`flex items-start gap-2 ${v.isGithub ? "" : "opacity-50"}`}>
        <input type="checkbox" className="mt-1" disabled={!v.isGithub} checked={v.blockMerge} onChange={(e) => save({ ...v, blockMerge: e.target.checked })} />
        <span>
          Fail the GitHub Check on a new Critical
          <span className="block text-muted">Push and PR scans post a &quot;TestPilot&quot; check. Make it a required check in branch protection to block merging.</span>
        </span>
      </label>
      <label className={`flex items-start gap-2 ${v.isGithub ? "" : "opacity-50"}`}>
        <input type="checkbox" className="mt-1" disabled={!v.isGithub} checked={v.fixPrs} onChange={(e) => save({ ...v, fixPrs: e.target.checked })} />
        <span>
          Allow &quot;Open fix PR&quot;
          <span className="block text-muted">Claude writes the fix on a new testpilot/fix-* branch and opens a draft PR for you to review. Never commits to the default branch. Needs Contents and Pull requests write on the GitHub App.</span>
        </span>
      </label>
      {!v.isGithub && <p className="text-xs text-muted">Checks and fix PRs need a repo connected through GitHub.</p>}
    </div>
  );
}
