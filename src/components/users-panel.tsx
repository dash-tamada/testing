"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

export interface UserView {
  id: number;
  login: string;
  role: "owner" | "dev" | "viewer";
  twofa: boolean;
  lastLogin: string | null;
}

const ROLE_HELP = { owner: "everything, 2FA required", dev: "scans, prompts, finding status", viewer: "read only" };

export function UsersPanel({ users, me, githubInvite = true }: { users: UserView[]; me: string; githubInvite?: boolean }) {
  const router = useRouter();
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<UserView["role"]>("dev");
  const [err, setErr] = useState<string | null>(null);
  const call = async (method: string, url: string, body?: unknown) => {
    setErr(null);
    const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) setErr((await r.json().catch(() => ({}))).error ?? "Failed");
    router.refresh();
  };
  return (
    <div className="space-y-3">
      <ul className="divide-y divide-line">
        {users.map((u) => (
          <li key={u.id} className="flex items-center gap-3 py-1.5">
            <span className="w-40 font-medium">{u.login}{u.login === me && <span className="text-muted"> (you)</span>}</span>
            <select className="input py-0.5" value={u.role} onChange={(e) => call("PATCH", "/api/users", { id: u.id, role: e.target.value })} aria-label={`Role for ${u.login}`}>
              <option value="owner">owner</option>
              <option value="dev">dev</option>
              <option value="viewer">viewer</option>
            </select>
            <span className="text-muted">{u.lastLogin ? `signed in ${u.lastLogin.slice(0, 10)}` : "invited"}{u.role === "owner" ? (u.twofa ? " · 2FA on" : " · 2FA at next sign-in") : ""}</span>
            {u.login !== me && <button className="ml-auto text-xs text-crit hover:underline" onClick={() => call("DELETE", `/api/users?id=${u.id}`)}>Remove</button>}
          </li>
        ))}
      </ul>
      {githubInvite && <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={async (e) => {
          e.preventDefault();
          await call("POST", "/api/users", { login, role });
          setLogin("");
        }}
      >
        <input className="input w-48" placeholder="GitHub username" value={login} onChange={(e) => setLogin(e.target.value)} aria-label="GitHub username to add" />
        <select className="input" value={role} onChange={(e) => setRole(e.target.value as UserView["role"])} aria-label="Role">
          {(["owner", "dev", "viewer"] as const).map((r) => <option key={r} value={r}>{r}: {ROLE_HELP[r]}</option>)}
        </select>
        <button className="btn-primary">Add member</button>
        {err && <span className="text-crit">{err}</span>}
      </form>}
    </div>
  );
}
