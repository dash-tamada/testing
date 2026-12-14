import { NextResponse } from "next/server";
import { z } from "zod";
import { authEnabled } from "@/lib/auth/session";
import { createJoinCodes, createOwner, currentSession, listJoinCodes, listUsers, LOGIN_RE, revokeJoinCode } from "@/lib/auth/users";
import { nextPathFor, setSessionCookie } from "@/lib/auth/cookie";
import { codesEnabled, lanAddresses, teamConfig, writeTeamConfig } from "@/lib/auth/team";
import { audit } from "@/lib/db";
import { parseBody } from "@/lib/validate";

export const dynamic = "force-dynamic";

export async function GET() {
  const cfg = teamConfig();
  return NextResponse.json({
    enabled: codesEnabled(),
    lan: !!cfg?.lan,
    listening: process.env.TESTPILOT_LISTEN ?? null,
    addresses: lanAddresses(),
    codes: codesEnabled() ? listJoinCodes() : [],
  });
}

const Body = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("setup"),
    login: z.string().regex(LOGIN_RE, "Username: 2-39 letters, numbers, dot, dash or underscore"),
    name: z.string().max(80).nullish(),
    password: z.string().min(10, "Password: at least 10 characters").max(200),
  }),
  z.object({ action: z.literal("codes"), n: z.number().int().min(1).max(20), role: z.enum(["dev", "viewer"]) }),
  z.object({ action: z.literal("revoke"), id: z.number().int().positive() }),
  z.object({ action: z.literal("lan"), on: z.boolean() }),
]);

/** Team sign-in with join codes (owner only once it is on; the middleware enforces that). */
export async function POST(req: Request) {
  const body = await parseBody(req, Body);
  if ("error" in body) return body.error;
  const b = body.data;
  const s = await currentSession();
  const by = s?.login ?? null;
  try {
    if (b.action === "setup") {
      // Only from single-user mode, which listens on 127.0.0.1: the person at this PC becomes the owner.
      if (authEnabled()) return NextResponse.json({ error: "Team sign-in is already on." }, { status: 400 });
      if (listUsers().length > 0) return NextResponse.json({ error: "There are already members. Sign in as an owner to add join codes." }, { status: 400 });
      writeTeamConfig({ enabled: false });
      const owner = createOwner(b.login, b.name?.trim() || null, b.password);
      const codes = createJoinCodes(5, "dev", b.login);
      writeTeamConfig({ enabled: true });
      audit("team.enabled", { owner: b.login });
      const res = NextResponse.json({ ok: true, next: nextPathFor(owner), codes });
      await setSessionCookie(res, owner, req);
      return res;
    }
    if (!codesEnabled()) return NextResponse.json({ error: "Turn on team sign-in first." }, { status: 400 });
    if (b.action === "codes") return NextResponse.json({ ok: true, codes: createJoinCodes(b.n, b.role, by) });
    if (b.action === "revoke") {
      revokeJoinCode(b.id, by);
      return NextResponse.json({ ok: true });
    }
    writeTeamConfig({ lan: b.on });
    audit("team.lan", { on: b.on, by });
    return NextResponse.json({ ok: true, restart: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
