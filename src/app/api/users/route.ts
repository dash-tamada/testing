import { NextResponse } from "next/server";
import { z } from "zod";
import { inviteUser, removeUser, setRole } from "@/lib/auth/users";
import { parseBody } from "@/lib/validate";

const RoleE = z.enum(["owner", "dev", "viewer"]);

/** Owner-only (enforced in middleware): invite by GitHub login, change role, remove. */
export async function POST(req: Request) {
  const body = await parseBody(req, z.object({ login: z.string().regex(/^[A-Za-z0-9-]{1,39}$/, "A GitHub username"), role: RoleE }));
  if ("error" in body) return body.error;
  try {
    inviteUser(body.data.login, body.data.role);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function PATCH(req: Request) {
  const body = await parseBody(req, z.object({ id: z.number().int().positive(), role: RoleE }));
  if ("error" in body) return body.error;
  try {
    setRole(body.data.id, body.data.role);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function DELETE(req: Request) {
  const id = Number(new URL(req.url).searchParams.get("id"));
  try {
    removeUser(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
