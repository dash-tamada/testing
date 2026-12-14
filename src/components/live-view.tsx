"use client";

import { useEffect, useRef, useState } from "react";

interface Frame { view: string; url: string; data: string; at: number }
interface Log { text: string; level: "info" | "error"; at: number }

/**
 * Watch the automated tests as they run: the browser screens TestPilot is
 * driving (refreshed about twice a second) and a running log of what it does.
 */
export function LiveView({ scanId }: { scanId: number }) {
  const [frames, setFrames] = useState<Record<string, Frame>>({});
  const [logs, setLogs] = useState<Log[]>([]);
  const [pinned, setPinned] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const es = new EventSource(`/api/scans/${scanId}/live`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      if (e.type === "frame") {
        setFrames((f) => {
          const next = { ...f };
          if (e.data) next[e.view] = e;
          else delete next[e.view];
          return next;
        });
      } else if (e.type === "log") setLogs((l) => [...l.slice(-199), e]);
      else if (e.type === "end") {
        setEnded(true);
        es.close();
      }
    };
    return () => es.close();
  }, [scanId]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [logs]);

  const views = Object.values(frames).sort((a, b) => b.at - a.at);
  const main = (pinned && frames[pinned]) || views[0];
  const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  return (
    <div className="card overflow-hidden">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5 text-sm">
        <span className={`h-2 w-2 rounded-full ${ended ? "bg-stone-300" : "animate-pulse bg-crit"}`} />
        <span className="font-semibold">{ended ? "Live view ended" : "Live view"}</span>
        <span className="text-muted">{main ? `${main.view} · ${main.url}` : ended ? "" : "Waiting for the browser tests to start…"}</span>
        {pinned && <button className="ml-auto text-xs text-accent" onClick={() => setPinned(null)}>Follow latest</button>}
      </div>
      <div className="grid gap-0 lg:grid-cols-[1fr_340px]">
        <div className="bg-stone-900 p-3">
          {main ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={`data:image/jpeg;base64,${main.data}`} alt={`Live screen: ${main.view} on ${main.url}`} className="mx-auto max-h-[60vh] w-auto rounded shadow-lg" />
          ) : (
            <div className="grid h-64 place-items-center text-sm text-stone-400">
              {ended ? "No browser tests ran in this scan." : "Code checks run first; the browser appears here when the API, E2E or UI tests start."}
            </div>
          )}
          {views.length > 1 && (
            <div className="mt-3 flex gap-2 overflow-x-auto">
              {views.map((v) => (
                <button key={v.view} onClick={() => setPinned(v.view)} className={`shrink-0 rounded border-2 ${main?.view === v.view ? "border-accent" : "border-transparent"}`} title={`${v.view} · ${v.url}`}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={`data:image/jpeg;base64,${v.data}`} alt={v.view} className="h-16 w-auto rounded" />
                  <div className="max-w-32 truncate px-1 text-[10px] text-stone-300">{v.view}</div>
                </button>
              ))}
            </div>
          )}
        </div>
        <div ref={logRef} className="max-h-[60vh] min-h-64 overflow-y-auto border-l border-line p-3 font-mono text-xs leading-relaxed" aria-live="polite">
          {logs.length === 0 && <p className="text-muted">Activity will appear here.</p>}
          {logs.map((l, i) => (
            <div key={i} className={l.level === "error" ? "text-crit" : ""}>
              <span className="text-muted">{time(l.at)}</span> {l.text}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
