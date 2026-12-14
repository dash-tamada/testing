"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export function ScanProgress({ scanId }: { scanId: number }) {
  const router = useRouter();
  const [stage, setStage] = useState("Connecting…");
  const [pct, setPct] = useState(0);
  useEffect(() => {
    const es = new EventSource(`/api/scans/${scanId}/events`);
    es.onmessage = (m) => {
      const e = JSON.parse(m.data);
      setStage(e.stage);
      setPct(e.pct);
      if (e.done) {
        es.close();
        router.refresh();
      }
    };
    es.onerror = () => {
      es.close();
      setTimeout(() => router.refresh(), 1500);
    };
    return () => es.close();
  }, [scanId, router]);
  return (
    <div className="card p-6">
      <div className="mb-2 flex justify-between text-sm">
        <span>{stage}</span>
        <span className="tabular-nums text-muted">{pct}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-stone-100">
        <div className="h-full rounded-full bg-accent transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
