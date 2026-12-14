import { requestOrigin } from "@/lib/origin";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { SESSION_COOKIE, SESSION_HOURS, signSession } from "@/lib/auth/session";
import { signInGithub } from "@/lib/auth/users";

export async function GET(req: Request) {
  const u = new URL(req.url);
  const state = u.searchParams.get("state") ?? "";
  const expected = (await cookies()).get("tp_oauth_state")?.value ?? "";
  const fail = (e: string) => NextResponse.redirect(new URL(`/login?error=${e}`, requestOrigin(req)));
  if (!state || state.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected))) return fail("state");
  const code = u.searchParams.get("code");
  if (!code) return fail("cancelled");

  const tok = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: process.env.GITHUB_OAUTH_CLIENT_ID, client_secret: process.env.GITHUB_OAUTH_CLIENT_SECRET, code, redirect_uri: new URL("/api/auth/callback", requestOrigin(req)).toString() }),
  }).then((r) => r.json() as Promise<{ access_token?: string }>);
  if (!tok.access_token) return fail("github");
  const gh = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${tok.access_token}`, "User-Agent": "testpilot", Accept: "application/vnd.github+json" } }).then(
    (r) => (r.ok ? (r.json() as Promise<{ id: number; login: string; name: string | null }>) : null),
  );
  // The OAuth token is used once for identity and then dropped; it is never stored.
  if (!gh) return fail("github");
  const user = signInGithub(gh);
  if (!user) return fail("not-invited");

  const needsMfa = user.role === "owner";
  const token = await signSession({ uid: user.id, login: user.login, role: user.role, mfa: !needsMfa }, needsMfa ? 0.25 : SESSION_HOURS);
  const res = NextResponse.redirect(new URL(needsMfa ? "/login/2fa" : "/", requestOrigin(req)));
  res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_HOURS * 3600, secure: u.protocol === "https:" });
  res.cookies.delete("tp_oauth_state");
  return res;
}
