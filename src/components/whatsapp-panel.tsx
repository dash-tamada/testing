"use client";

import { useCallback, useEffect, useState } from "react";

interface WaStatus {
  status: "off" | "starting" | "qr" | "connected" | "error";
  qr: string | null;
  number: string | null;
  name: string | null;
  error: string | null;
  saved: boolean;
}

/** Link WhatsApp as a device (QR from the phone) so alerts come from your own WhatsApp. */
export function WhatsappPanel() {
  const [s, setS] = useState<WaStatus | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await fetch("/api/whatsapp");
    if (r.ok) setS(await r.json());
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  // Poll while linking: the QR rotates every ~20 s and the phone scan finishes the link.
  useEffect(() => {
    if (!s || (s.status !== "qr" && s.status !== "starting")) return;
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [s, load]);

  const act = async (action: "link" | "unlink" | "test") => {
    setBusy(true);
    setMsg(null);
    const r = await fetch("/api/whatsapp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action }) });
    const d = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) setMsg(d.error ?? "Failed");
    else {
      setS(d);
      if (action === "test") setMsg("Test message sent.");
    }
  };

  if (!s) return <p className="text-muted">Checking WhatsApp…</p>;
  return (
    <div className="space-y-3">
      {s.status === "connected" ? (
        <div className="flex flex-wrap items-center gap-3">
          <span className="h-2.5 w-2.5 rounded-full bg-good" />
          <span>
            Linked to <b>{s.number}</b>
            {s.name && <span className="text-muted"> ({s.name})</span>}. Alerts and push-gate messages come from this WhatsApp.
          </span>
          <button className="btn ml-auto" disabled={busy} onClick={() => act("test")}>Send test</button>
          <button className="btn" disabled={busy} onClick={() => confirm("Unlink WhatsApp? TestPilot is removed from your phone's Linked devices.") && act("unlink")}>Unlink</button>
        </div>
      ) : s.status === "qr" && s.qr ? (
        <div className="flex flex-wrap items-start gap-4">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={s.qr} alt="WhatsApp link QR code" className="h-56 w-56 rounded-md border border-line bg-white p-1" />
          <ol className="list-decimal space-y-1 pl-5 text-muted">
            <li>Open WhatsApp on your phone.</li>
            <li>Tap <b>⋮</b> (Android) or <b>Settings</b> (iPhone) → <b>Linked devices</b> → <b>Link a device</b>.</li>
            <li>Point the phone at this code. It refreshes by itself.</li>
          </ol>
          <button className="btn" disabled={busy} onClick={() => act("unlink")}>Cancel</button>
        </div>
      ) : s.status === "starting" ? (
        <p className="text-muted">Connecting to WhatsApp…</p>
      ) : (
        <div className="space-y-2">
          <button className="btn-primary" disabled={busy} onClick={() => act("link")}>Link WhatsApp</button>
          {s.status === "error" && <p className="text-crit">Could not connect: {s.error}</p>}
        </div>
      )}
      <p className="text-xs text-muted">
        Messages go to the numbers in <b>WhatsApp alerts to</b> below, or to your own &quot;Message yourself&quot; chat if that is empty. This uses an unofficial WhatsApp Web client: WhatsApp can restrict numbers that send automated
        messages this way, so a spare number is safest. The link keys are stored encrypted on this PC.
      </p>
      {msg && <p className={msg.startsWith("Test") ? "text-good" : "text-crit"}>{msg}</p>}
    </div>
  );
}
