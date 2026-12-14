import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/lib/db";
import { SESSION_COOKIE, SESSION_HOURS, signSession } from "@/lib/auth/session";
import { currentSession, enableTotp, totpSecretFor, userById } from "@/lib/auth/users";
import { verifyTotp } from "@/lib/auth/totp";
import { parseBody } from "@/lib/validate";

const attempts = new Map<number, { n: number; until: number }>();

/** Verify a TOTP code (first-time setup or sign-in) and upgrade the session to mfa=true. */
export async function POST(req: Request) {
  const s = await currentSession();
  if (!s) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  const body = await parseBody(req, z.object({ code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code") }));
  if ("error" in body) return body.error;
  const a = attempts.get(s.uid);
  if (a && a.n >= 5 && a.until > Date.now()) return NextResponse.json({ error: "Too many attempts. Wait 5 minutes." }, { status: 429 });
  const u = userById(s.uid);
  const secret = u && totpSecretFor(u);
  if (!u || !secret) return NextResponse.json({ error: "Set up 2FA first" }, { status: 400 });
  if (!verifyTotp(secret, body.data.code)) {
    attempts.set(s.uid, { n: (a && a.until > Date.now() ? a.n : 0) + 1, until: Date.now() + 5 * 60_000 });
    audit("auth.2fa_failed", { login: u.login });
    return NextResponse.json({ error: "Wrong code" }, { status: 400 });
  }
  attempts.delete(s.uid);
  if (!u.totp_enabled) enableTotp(u.id);
  audit("auth.2fa_ok", { login: u.login });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, await signSession({ uid: u.id, login: u.login, role: u.role, mfa: true }), {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_HOURS * 3600,
    secure: new URL(req.url).protocol === "https:",
  });
  return res;
}
