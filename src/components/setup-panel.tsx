"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { DetectedSetup } from "@/lib/scan/detect";

/** Auto-detected run setup for the repo, for the owner to confirm or edit. */
export function SetupPanel({ repoId, detected, confirmed }: { repoId: number; detected: DetectedSetup | null; confirmed: DetectedSetup | null }) {
  const router = useRouter();
  const base = confirmed ?? detected;
  const [v, setV] = useState(base);
  const [editing, setEditing] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  if (!v) return null;
  const changed = !!detected && !!confirmed && JSON.stringify(detected) !== JSON.stringify(confirmed);
  const save = async () => {
    const r = await fetch(`/api/repos/${repoId}/setup`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(v) });
    setMsg(r.ok ? "Confirmed" : ((await r.json().catch(() => ({}))).error ?? "Save failed"));
    setEditing(false);
    router.refresh();
  };
  const field = (label: string, key: "framework" | "packageManager" | "install" | "start" | "db") => (
    <div className="flex items-center gap-3">
      <span className="w-36 text-muted">{label}</span>
      {editing ? <input className="input flex-1 font-mono text-xs" value={v[key]} onChange={(e) => setV({ ...v, [key]: e.target.value })} aria-label={label} /> : <span className="font-mono text-xs">{v[key] || "–"}</span>}
    </div>
  );
  return (
    <div className="card space-y-2 p-4 text-sm">
      <div className="flex items-center gap-2">
        <h2 className="font-semibold">Detected setup</h2>
        <span className={`text-xs ${confirmed ? "text-good" : "text-high"}`}>{confirmed ? "confirmed" : "not confirmed yet"}</span>
        {changed && <span className="text-xs text-high">· the latest scan detected something different</span>}
        <span className="ml-auto flex gap-2">
          {msg && <span className="text-xs text-muted">{msg}</span>}
          {changed && <button className="btn" onClick={() => setV(detected)}>Use latest detection</button>}
          <button className="btn" onClick={() => setEditing(!editing)}>{editing ? "Cancel" : "Edit"}</button>
          {(!confirmed || editing || changed) && <button className="btn-primary" onClick={save}>Confirm</button>}
        </span>
      </div>
      {field("Framework", "framework")}
      {field("Package manager", "packageManager")}
      {field("Install", "install")}
      {field("Start command", "start")}
      <div className="flex items-center gap-3">
        <span className="w-36 text-muted">Port</span>
        {editing ? <input className="input w-24" type="number" value={v.port ?? ""} onChange={(e) => setV({ ...v, port: e.target.value ? Number(e.target.value) : null })} aria-label="Port" /> : <span className="font-mono text-xs">{v.port ?? "–"}</span>}
      </div>
      {field("Database", "db")}
      <div className="flex gap-3">
        <span className="w-36 shrink-0 text-muted">Env vars ({v.envVars.length})</span>
        <span className="font-mono text-xs leading-relaxed">{v.envVars.join(", ") || "none found"}</span>
      </div>
      <details>
        <summary className="cursor-pointer text-muted">Routes: {v.routes.pages.length} pages, {v.routes.api.length} API</summary>
        <div className="mt-1 grid grid-cols-2 gap-3 font-mono text-xs">
          <ul>{v.routes.pages.map((r) => <li key={r}>{r}</li>)}</ul>
          <ul>{v.routes.api.map((r) => <li key={r}>{r}</li>)}</ul>
        </div>
      </details>
    </div>
  );
}
