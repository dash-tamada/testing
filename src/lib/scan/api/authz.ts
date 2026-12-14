import type { Severity } from "@/lib/db";
import type { LiveResponse } from "@/lib/live/http";
import type { Endpoint } from "@/lib/live/routes";
import { openSessions, type LiveSession } from "@/lib/live/sessions";
import type { ModuleContext } from "@/lib/scan/types";

/**
 * ARD module 4, auth matrix: no token, tampered or expired token, user A's
 * session on user B's records (IDOR), normal user on admin routes, a disabled
 * account through the API, and rate limiting on sign-in endpoints. Reads only
 * (GET), except the rate-limit probe, which sends failed sign-ins and is skipped
 * on production targets.
 */

export type Add = (ruleId: string, severity: Severity, title: string, path: string, evidence: string, why: string, fix: string, key?: string) => void;

const ok = (r: LiveResponse | null) => !!r && !r.error && r.status >= 200 && r.status < 300;
const denied = (r: LiveResponse) => r.status === 401 || r.status === 403 || (r.status >= 300 && r.status < 400 && /login|signin|auth/i.test(r.headers.get("location") ?? ""));

const DYNAMIC_SEG = /\[\[?\.\.\.\w+\]?\]|\[(\w+)\]|:(\w+)|\{(\w+)\}|<(?:\w+:)?(\w+)>/;

/** /api/notes/{id} -> { list: "/api/notes", at: (id) => "/api/notes/<id>" }; only a trailing id segment counts. */
export function idRoute(pattern: string): { list: string; at: (id: string) => string } | null {
  const segs = pattern.split("/");
  const last = segs[segs.length - 1];
  const m = DYNAMIC_SEG.exec(last);
  if (!m || m.index !== 0 || segs.slice(0, -1).some((s) => DYNAMIC_SEG.test(s))) return null;
  const list = segs.slice(0, -1).join("/") || "/";
  return { list, at: (id) => `${list.replace(/\/$/, "")}/${encodeURIComponent(id)}` };
}

/** Record ids from a list response: an array, or the first array under data/items/results/rows. */
export function recordIds(text: string): string[] {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return [];
  }
  const arr = Array.isArray(body)
    ? body
    : (Object.values((body as Record<string, unknown>) ?? {}).find((v) => Array.isArray(v)) as unknown[] | undefined) ?? [];
  return arr
    .map((x) => (x && typeof x === "object" ? ((x as Record<string, unknown>).id ?? (x as Record<string, unknown>)._id ?? (x as Record<string, unknown>).uuid) : undefined))
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .map(String);
}

export async function authMatrix(ctx: ModuleContext, endpoints: Endpoint[], add: Add): Promise<string[]> {
  const t = ctx.target!;
  const http = t.http;
  const notes: string[] = [];
  if (!t.credentials.length) return ["Auth matrix skipped: add test logins (two users, an admin and a disabled user) to test IDOR, roles and token handling."];
  ctx.stage("Signing in test users for the auth matrix");
  const sessions = await openSessions(t);
  const users = sessions.filter((s) => s.role === "user");
  const admins = sessions.filter((s) => s.role === "admin");
  const disabled = sessions.filter((s) => s.role === "disabled");
  notes.push(`Auth matrix with ${sessions.length} signed-in test login${sessions.length === 1 ? "" : "s"} (${users.length} user, ${admins.length} admin, ${disabled.length} disabled).`);
  if (!sessions.length) return notes;

  const gets = endpoints.filter((e) => e.method === "GET").slice(0, 25);
  const get = (path: string, s?: LiveSession, headers?: Record<string, string>) => http.request(path, { headers: headers ?? s?.headers ?? {} }).catch(() => null);

  // 1. Which endpoints need a session: denied anonymously, allowed for a signed-in user.
  ctx.stage("Auth matrix: protected endpoints");
  const anyUser = users[0] ?? admins[0];
  const prot: Endpoint[] = [];
  for (const e of gets) {
    const anon = await get(e.path);
    if (!anon || anon.error) continue;
    const isAdmin = /(^|\/)admin(\/|$)/i.test(e.pattern);
    if (isAdmin && ok(anon)) {
      add("admin-route-without-auth", "critical", "Admin endpoint works without logging in", `GET ${e.pattern}`, `GET ${e.path} with no session -> HTTP ${anon.status}`,
        "Anyone can reach admin functions.", "Require a session and the admin role on the server for every admin route.");
      continue;
    }
    if (!denied(anon)) continue;
    const asUser = anyUser ? await get(e.path, anyUser) : null;
    if (ok(asUser)) prot.push(e);
    // Normal user on an admin route.
    if (isAdmin) {
      for (const u of users) {
        const r = await get(e.path, u);
        if (ok(r)) {
          add("admin-route-open-to-users", "critical", "Normal user can use an admin endpoint", `GET ${e.pattern}`, `Test login "${u.label}" (role user) -> HTTP ${r!.status}`,
            "Any signed-up user can perform admin actions (privilege escalation).", "Check the caller's role on the server (requireRole('admin')) in this handler, not only in the UI.");
          break;
        }
      }
    }
  }
  notes.push(`${prot.length} endpoint${prot.length === 1 ? "" : "s"} need a session.`);

  // 2. Tampered, unsigned and expired tokens must be refused.
  ctx.stage("Auth matrix: tampered and expired tokens");
  const probe = prot.filter((e) => !e.dynamic).slice(0, 3);
  const signedIn = [...users, ...admins];
  const oneOfEach = [signedIn.find((s) => s.kind === "cookie"), signedIn.find((s) => s.kind === "header")].filter((s): s is LiveSession => !!s);
  for (const s of oneOfEach) {
    let hit = false;
    for (const e of probe) {
      for (const [i, h] of s.tamper().entries()) {
        const r = await get(e.path, undefined, h);
        if (ok(r)) {
          const what = s.kind === "cookie" ? "a session cookie with a changed value" : ["a JWT with a bad signature", "a JWT with alg \"none\"", "an expired JWT"][i] ?? "a changed token";
          add("session-not-verified", "critical", "Server accepts forged or expired sessions", `GET ${e.pattern}`, `${what} (based on test login "${s.label}") -> HTTP ${r!.status}`,
            "Anyone can forge a session for any user without a password.", "Verify the session on every request: check the JWT signature and expiry with your auth library (never decode without verifying), or look the session id up server-side.", s.kind);
          hit = true;
          break;
        }
      }
      if (hit) break;
    }
  }

  // 3. A disabled account must not get data through the API either.
  for (const s of disabled) {
    const e = prot.find((x) => !x.dynamic);
    if (!e) break;
    const r = await get(e.path, s);
    if (ok(r)) {
      add("disabled-account-api-access", "high", "Disabled account can still call the API", `GET ${e.pattern}`, `Test login "${s.label}" (disabled) -> HTTP ${r!.status}`,
        "Blocking a user does not stop their existing access.", "Check the account's disabled flag when validating the session (and revoke its sessions when it is disabled).");
    }
  }

  // 4. IDOR: user B reads user A's record by id.
  ctx.stage("Auth matrix: IDOR between two users");
  if (users.length >= 2) {
    const [a, b] = users;
    let checked = 0;
    for (const e of gets.filter((x) => x.dynamic)) {
      const route = idRoute(e.pattern);
      if (!route) continue;
      const listA = await get(route.list, a);
      const listB = await get(route.list, b);
      if (!ok(listA)) continue;
      const mineB = new Set(ok(listB) ? recordIds(listB!.text) : []);
      const theirs = recordIds(listA!.text).filter((id) => !mineB.has(id));
      if (!theirs.length) continue;
      checked++;
      const id = theirs[0];
      const r = await get(route.at(id), b);
      if (ok(r) && r!.text.includes(id)) {
        add("idor", "critical", "User can read another user's records (IDOR)", `GET ${e.pattern}`,
          `Test login "${b.label}" read ${route.at(id)}, a record listed only for "${a.label}" -> HTTP ${r!.status}`,
          "Any user can read other users' data by changing the id in the URL.", "Load the record with an owner filter (where id = ? and owner_id = session user), or enforce it with row-level security; return 404 when it is not theirs.");
      }
    }
    notes.push(checked ? `IDOR checked on ${checked} record endpoint${checked === 1 ? "" : "s"}.` : "IDOR: no list endpoint with per-user records found to compare.");
  } else {
    notes.push("IDOR skipped: needs two test logins with role user.");
  }

  // 5. Rate limiting on sign-in endpoints (failed logins).
  if (!t.isProduction) {
    const logins = endpoints.filter((e) => e.method === "POST" && /(login|signin|sign-in|token|session)(\/|$)/i.test(e.path)).slice(0, 2);
    for (const e of logins) {
      ctx.stage(`Rate limit on ${e.path}`);
      const body = JSON.stringify({ email: `nobody-${ctx.seed}@testpilot.test`, username: `nobody-${ctx.seed}`, password: "wrong-password-testpilot" });
      const t0 = Date.now();
      const rs = await Promise.all(Array.from({ length: 25 }, () => http.request(e.path, { method: "POST", headers: { "Content-Type": "application/json" }, body }).catch(() => null)));
      const limited = rs.some((r) => r && (r.status === 429 || r.headers.get("retry-after") || [...r.headers.keys()].some((k) => /ratelimit/i.test(k))));
      if (!limited && rs.some((r) => r && !r.error)) {
        add("no-rate-limit", "medium", "No rate limit on sign-in", `POST ${e.pattern}`, `25 failed sign-ins in ${((Date.now() - t0) / 1000).toFixed(1)} s, none refused (no 429 or rate-limit headers)`,
          "Attackers can try passwords as fast as the server answers (credential stuffing, brute force).", "Limit failed sign-ins per account and per IP (for example 5 per minute), return 429 with Retry-After, and alert on spikes.");
      }
    }
  }
  return notes;
}
