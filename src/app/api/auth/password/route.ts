import { NextResponse } from "next/server";
import { z } from "zod";
import { signInPassword } from "@/lib/auth/users";
import { clientKey, nextPathFor, setSessionCookie } from "@/lib/auth/cookie";
import { codesEnabled, limited } from "@/lib/auth/team";
import { parseBody } from "@/lib/validate";

/** Username + password sign-in (accounts made with a join code). */
export async function POST(req: Request) {
  if (!codesEnabled()) return NextResponse.json({ error: "Password sign-in is off." }, { status: 404 });
  const body = await parseBody(req, z.object({ login: z.string().min(1).max(40), password: z.string().min(1).max(200) }));
  if ("error" in body) return body.error;
  if (limited(`pw:${clientKey(req)}:${body.data.login.toLowerCase()}`, 8)) return NextResponse.json({ error: "Too many attempts. Wait 15 minutes." }, { status: 429 });
  const u = signInPassword(body.data.login, body.data.password);
  if (!u) return NextResponse.json({ error: "Wrong username or password." }, { status: 401 });
  const res = NextResponse.json({ ok: true, next: nextPathFor(u) });
  await setSessionCookie(res, u, req);
  return res;
}
