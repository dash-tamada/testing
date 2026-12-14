import fs from "node:fs";
import path from "node:path";
import { ARTIFACTS_ROOT } from "@/lib/scan/orchestrator";
import type { StageResult } from "@/lib/scan/load/module";
import { db } from "@/lib/db";

/** Screenshots (UI), videos and traces (E2E) and the load table for one scan. */
export function LiveResults({ scanId }: { scanId: number }) {
  const dir = path.join(ARTIFACTS_ROOT, String(scanId));
  if (!fs.existsSync(dir)) return null;
  const url = (...p: string[]) => `/api/artifacts/${scanId}/${p.map(encodeURIComponent).join("/")}`;
  const read = <T,>(...p: string[]): T | null => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, ...p), "utf8")) as T;
    } catch {
      return null;
    }
  };
  const shots = read<{ path: string; width: number; file: string }[]>("ui", "screenshots.json") ?? [];
  const pages = [...new Set(shots.map((s) => s.path))];
  const load = read<{ paths: string[]; stages: StageResult[]; breakAt: number | null; profileName?: string; signedIn?: number; growth?: { path: string; first: number; last: number }[] }>("load", "load.json");
  const uiData = (() => {
    try {
      const r = db().prepare("SELECT data FROM module_runs WHERE scan_id = ? AND module = 'ui'").get(scanId) as { data: string | null } | undefined;
      return r?.data ? (JSON.parse(r.data) as { a11y?: Record<string, number>; annotated?: { path: string; file: string; issues: number }[] }) : null;
    } catch {
      return null;
    }
  })();
  const e2eDir = path.join(dir, "e2e");
  const videos = fs.existsSync(path.join(e2eDir, "video")) ? fs.readdirSync(path.join(e2eDir, "video")).filter((f) => f.endsWith(".webm")) : [];
  const traces = fs.existsSync(e2eDir) ? fs.readdirSync(e2eDir).filter((f) => f.endsWith(".zip")) : [];
  const stills = fs.existsSync(e2eDir) ? fs.readdirSync(e2eDir).filter((f) => f.endsWith(".jpg")) : [];
  if (!pages.length && !load && !videos.length && !traces.length) return null;

  return (
    <div className="space-y-4">
      {load && (
        <div className="card overflow-x-auto">
          <div className="border-b border-line px-4 py-3 font-semibold">
            {load.profileName ?? "Load test"} {load.breakAt ? <span className="text-crit">· broke at {load.breakAt} users</span> : <span className="text-good">· held every stage</span>}
            <span className="ml-2 text-xs font-normal text-muted">{load.paths.join(", ")}{load.signedIn ? ` · ${load.signedIn} signed-in sessions` : ""}</span>
          </div>
          <table className="w-full text-sm tabular-nums">
            <thead className="text-left text-xs uppercase tracking-wide text-muted">
              <tr><th className="px-4 py-2">Stage</th><th>Users</th><th>Req/s</th><th>p50</th><th>p95</th><th>p99</th><th>Errors</th><th>Slowest</th></tr>
            </thead>
            <tbody className="divide-y divide-line">
              {load.stages.map((s, i) => (
                <tr key={`${s.label ?? ""}${s.vus}${i}`} className={s.vus === load.breakAt ? "bg-crit/5" : ""}>
                  <td className="px-4 py-1.5 text-muted">{s.label ?? `step ${i + 1}`}</td>
                  <td>{s.vus}</td>
                  <td>{s.rps}</td>
                  <td>{s.p50} ms</td>
                  <td>{s.p95} ms</td>
                  <td>{s.p99} ms</td>
                  <td className={s.errorRate > 0.05 ? "text-crit" : ""}>{(s.errorRate * 100).toFixed(1)}%</td>
                  <td className="font-mono text-xs">{s.slowest ? `${s.slowest.path} (${s.slowest.p95} ms)` : "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {uiData?.a11y && Object.keys(uiData.a11y).length > 0 && (
        <div className="card p-4 text-sm">
          <div className="mb-2 font-semibold">Accessibility score per page</div>
          <div className="flex flex-wrap gap-2">
            {Object.entries(uiData.a11y).map(([p, score]) => (
              <div key={p} className="rounded border border-line px-3 py-1.5">
                <span className={`font-semibold tabular-nums ${score >= 90 ? "text-good" : score >= 70 ? "text-med" : "text-crit"}`}>{score}</span>
                <span className="ml-2 font-mono text-xs">{p}</span>
              </div>
            ))}
          </div>
          {uiData.annotated && uiData.annotated.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-3">
              {uiData.annotated.map((a) => (
                <a key={a.file} href={url("ui", a.file)} target="_blank" className="block">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={url("ui", a.file)} alt={`Accessibility issues marked on ${a.path}`} loading="lazy" className="max-h-64 w-80 rounded border border-line object-cover object-top" />
                  <div className="text-xs text-muted">{a.path} · {a.issues} issues marked</div>
                </a>
              ))}
            </div>
          )}
        </div>
      )}
      {pages.length > 0 && (
        <details className="card" open>
          <summary className="cursor-pointer px-4 py-3 font-semibold">Screenshots · {pages.length} pages at 375 / 768 / 1440 px</summary>
          <div className="space-y-4 border-t border-line p-4">
            {pages.map((p) => (
              <div key={p}>
                <div className="mb-1 font-mono text-xs text-muted">{p}</div>
                <div className="flex items-start gap-3 overflow-x-auto">
                  {[375, 768, 1440].map((w) => {
                    const s = shots.find((x) => x.path === p && x.width === w);
                    return s ? (
                      <a key={w} href={url("ui", s.file)} target="_blank" className="shrink-0">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={url("ui", s.file)} alt={`${p} at ${w}px`} loading="lazy" className="max-h-72 rounded border border-line object-top" style={{ width: w === 375 ? 110 : w === 768 ? 180 : 300, objectFit: "cover" }} />
                        <div className="text-center text-[10px] text-muted">{w}px</div>
                      </a>
                    ) : null;
                  })}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
      {(videos.length > 0 || traces.length > 0) && (
        <details className="card">
          <summary className="cursor-pointer px-4 py-3 font-semibold">E2E recordings · {videos.length} videos, {traces.length} traces</summary>
          <div className="space-y-3 border-t border-line p-4 text-sm">
            <div className="flex flex-wrap gap-3">
              {videos.slice(0, 6).map((v) => (
                <video key={v} src={url("e2e", "video", v)} controls preload="none" className="w-72 rounded border border-line" />
              ))}
              {stills.map((s) => (
                <a key={s} href={url("e2e", s)} target="_blank" className="text-xs text-accent">{s}</a>
              ))}
            </div>
            <div className="text-muted">
              Traces:{" "}
              {traces.map((t) => (
                <a key={t} href={url("e2e", t)} className="mr-3 font-mono text-xs text-accent">{t}</a>
              ))}
              <span className="text-xs">open with <code>npx playwright show-trace &lt;file&gt;</code></span>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
