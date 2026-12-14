"use client";

import { useState } from "react";

export interface NotifyView {
  alertEmailTo: string;
  alertWhatsappTo: string;
  alertSlack: boolean;
  weeklyEmailTo: string;
  weeklyDay: number;
  weeklyHour: number;
  channels: { slack: boolean; email: boolean; whatsapp: boolean; whatsappLinked?: boolean };
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Alert recipients and the weekly portfolio email. Channel secrets stay in env. */
export function NotifyForm({ initial }: { initial: NotifyView }) {
  const [v, setV] = useState(initial);
  const [msg, setMsg] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const set = <K extends keyof NotifyView>(k: K, val: NotifyView[K]) => setV({ ...v, [k]: val });
  const off = (ok: boolean, env: string) => (ok ? null : <span className="text-xs text-muted"> (set {env} to enable)</span>);
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const { channels: _c, ...body } = v;
        const r = await fetch("/api/settings", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const d = await r.json().catch(() => ({}));
        setMsg(r.ok ? "Saved" : (d.error ?? "Save failed"));
      }}
    >
      <p className="text-muted">On a new Critical finding, an alert with the finding titles, file locations and a link is sent. Evidence and secret values are never included.</p>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={v.alertSlack} disabled={!v.channels.slack} onChange={(e) => set("alertSlack", e.target.checked)} />
        Slack{off(v.channels.slack, "TESTPILOT_SLACK_WEBHOOK_URL")}
      </label>
      <label className="flex items-center gap-2">
        <span className="w-36">Email alerts to</span>
        <input className="input w-72" type="email" value={v.alertEmailTo} onChange={(e) => set("alertEmailTo", e.target.value)} placeholder="you@example.com" />
        {off(v.channels.email, "TESTPILOT_SMTP_URL")}
      </label>
      <label className="flex items-center gap-2">
        <span className="w-36">WhatsApp alerts to</span>
        <input className="input w-72" value={v.alertWhatsappTo} onChange={(e) => set("alertWhatsappTo", e.target.value)} placeholder={v.channels.whatsappLinked ? "empty = message yourself; or +91…, +91…" : "+919812345678"} />
        {v.channels.whatsappLinked ? <span className="text-xs text-good">linked WhatsApp</span> : off(v.channels.whatsapp, "TESTPILOT_TWILIO_SID / _TOKEN / _WHATSAPP_FROM, or link WhatsApp above,")}
      </label>
      <div className="border-t border-line pt-3" />
      <label className="flex flex-wrap items-center gap-2">
        <span className="w-36">Weekly portfolio to</span>
        <input className="input w-72" type="email" value={v.weeklyEmailTo} onChange={(e) => set("weeklyEmailTo", e.target.value)} placeholder="leave empty for none" />
        on
        <select className="input" value={v.weeklyDay} onChange={(e) => set("weeklyDay", Number(e.target.value))} aria-label="Weekly email day">
          {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
        </select>
        at
        <select className="input" value={v.weeklyHour} onChange={(e) => set("weeklyHour", Number(e.target.value))} aria-label="Weekly email hour">
          {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{String(h).padStart(2, "0")}:00</option>)}
        </select>
      </label>
      <div className="flex items-center gap-2">
        <button className="btn-primary">Save notifications</button>
        <button
          type="button"
          className="btn"
          onClick={async () => {
            const r = await fetch("/api/settings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "weekly" }) });
            setPreview((await r.json()).text ?? null);
          }}
        >
          Preview weekly email
        </button>
        {msg && <span className="text-xs text-muted">{msg}</span>}
      </div>
      {preview && <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded bg-stone-50 p-3 font-mono text-xs">{preview}</pre>}
    </form>
  );
}
