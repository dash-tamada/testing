import { NextResponse } from "next/server";
import { z } from "zod";
import { db, type RepoRow } from "@/lib/db";
import { gateState, installGate, setGateStrict, uninstallGate, requestOrigin } from "@/lib/push-gate";

export const dynamic = "force-dynamic";

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("install"), strict: z.boolean().optional() }),
  z.object({ action: z.literal("uninstall") }),
  z.object({ action: z.literal("strict"), strict: z.boolean() }),
]);

const repoOf = (id: number) => db().prepare("SELECT * FROM repositories WHERE id = ?").get(id) as RepoRow | undefined;

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const repo = repoOf(Number((await params).id));
  if (!repo) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(await gateState({ ...repo } as RepoRow));
}

/** Install, remove or change the push gate (owner only; writes to the repo's .git/hooks). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!repoOf(id)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const url = requestOrigin(req);
  try {
    const b = parsed.data;
    const st = b.action === "install" ? await installGate(id, url, { strict: b.strict }) : b.action === "uninstall" ? await uninstallGate(id) : await setGateStrict(id, b.strict, url);
    return NextResponse.json(st);
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
