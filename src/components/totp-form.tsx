"use client";

import { useState } from "react";

export function TotpForm() {
  const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null);
  return (
    <form
      className="flex gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        const r = await fetch("/api/auth/2fa", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
        if (r.ok) location.href = "/";
        else setErr((await r.json().catch(() => ({}))).error ?? "Wrong code");
      }}
    >
      <input className="input w-40 font-mono text-lg tracking-widest" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} aria-label="6-digit code" autoFocus />
      <button className="btn-primary">Verify</button>
      {err && <span className="self-center text-sm text-crit">{err}</span>}
    </form>
  );
}
