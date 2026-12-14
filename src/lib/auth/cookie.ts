import type { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_HOURS, signSession } from "./session";
import type { UserRow } from "./users";

/** Where to go after sign-in: owners confirm a TOTP code first. */
export const nextPathFor = (u: UserRow) => (u.role === "owner" ? "/login/2fa" : "/");

/** Sign in `u`: owners get a short pre-2FA session and must confirm a TOTP code at /login/2fa. */
export async function setSessionCookie(res: NextResponse, u: UserRow, req: Request) {
  const needsMfa = u.role === "owner";
  const token = await signSession({ uid: u.id, login: u.login, role: u.role, mfa: !needsMfa }, needsMfa ? 0.25 : SESSION_HOURS);
  res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", path: "/", maxAge: SESSION_HOURS * 3600, secure: new URL(req.url).protocol === "https:" });
  return needsMfa ? "/login/2fa" : "/";
}

/** Best-effort client address for rate limiting. */
export const clientKey = (req: Request) => (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "local";
