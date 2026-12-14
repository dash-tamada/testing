import { NextResponse } from "next/server";
import { z } from "zod";
import { LOGIN_RE, redeemJoinCode } from "@/lib/auth/users";
import { clientKey, nextPathFor, setSessionCookie } from "@/lib/auth/cookie";
import { codesEnabled, limited } from "@/lib/auth/team";
import { parseBody } from "@/lib/validate";

const Body = z.object({
  code: z.string().min(8).max(40),
  login: z.string().regex(LOGIN_RE, "Username: 2-39 letters, numbers, dot, dash or underscore"),
  name: z.string().max(80).nullish(),
  password: z.string().min(10, "Password: at least 10 characters").max(200),
});

/** Join the team with a code from an owner: creates your account and signs you in. */
export async function POST(req: Request) {
  if (!codesEnabled()) return NextResponse.json({ error: "Joining with a code is off on this TestPilot." }, { status: 404 });
  if (limited(`join:${clientKey(req)}`, 10)) return NextResponse.json({ error: "Too many attempts. Wait 15 minutes." }, { status: 429 });
  const body = await parseBody(req, Body);
  if ("error" in body) return body.error;
  try {
    const u = redeemJoinCode(body.data.code, body.data.login, body.data.name?.trim() || null, body.data.password);
    const res = NextResponse.json({ ok: true, next: nextPathFor(u) });
    await setSessionCookie(res, u, req);
    return res;
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
