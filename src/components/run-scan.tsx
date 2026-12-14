"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { defaultPicked, ModulePicker, type ModuleOption } from "@/components/module-picker";

export function RunScanButton({
  repoId,
  defaultBranch,
  canPickBranch,
  modules,
  liveReady,
}: {
  repoId: number;
  defaultBranch: string | null;
  canPickBranch: boolean;
  modules: ModuleOption[];
  liveReady: boolean;
}) {
  const router = useRouter();
  const [branch, setBranch] = useState("");
  const [picked, setPicked] = useState(defaultPicked(modules, liveReady));
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const [modeB, setModeB] = useState(false);
  const securityPicked = picked.includes("security");
  return (
    <div className="space-y-3">
      <ModulePicker options={modules} value={picked} onChange={setPicked} liveReady={liveReady} />
      <div className="flex items-center gap-2">
        {canPickBranch && (
          <input className="input w-56 font-mono" placeholder={defaultBranch ?? "branch"} value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Branch" />
        )}
        {liveReady && (
          <label className="flex items-center gap-1.5 text-sm" title="Opens real browser windows on the computer running TestPilot, slowed down so you can follow. The live view on the scan page works either way.">
            <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
            Show browser windows
          </label>
        )}
        {securityPicked && (
          <label className="flex items-center gap-1.5 text-sm text-high" title="Mode B: run the Security strength probes even when the target URL has not passed ownership verification. Only do this for a host you own and are authorised to test. Mode A (verified only) is the default.">
            <input type="checkbox" checked={modeB} onChange={(e) => setModeB(e.target.checked)} />
            Allow security probes on an unverified URL
          </label>
        )}
        <span className="flex-1 text-sm text-muted">{picked.length} of {modules.length} modules{!liveReady && " · live modules need a verified target URL"}</span>
        <button
          className="btn-primary"
          disabled={busy || picked.length === 0}
          onClick={async () => {
            setBusy(true);
            const res = await fetch("/api/scans", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ repoId, branch: branch || defaultBranch, modules: picked, showBrowser: show, securityUnverified: modeB }),
            });
            const d = await res.json();
            if (res.ok) router.push(`/scans/${d.scanId}`);
            else {
              alert(d.error + (d.issues ? `\n${d.issues.join("\n")}` : ""));
              setBusy(false);
            }
          }}
        >
          {busy ? "Starting…" : "Run scan"}
        </button>
      </div>
    </div>
  );
}
