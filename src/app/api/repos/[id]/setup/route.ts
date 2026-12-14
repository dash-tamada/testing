import { NextResponse } from "next/server";
import { z } from "zod";
import { audit, db } from "@/lib/db";
import { getRepo } from "@/lib/queries";
import { parseBody } from "@/lib/validate";

const Setup = z.object({
  framework: z.string().max(60),
  packageManager: z.string().max(20),
  install: z.string().max(200),
  start: z.string().max(200),
  port: z.number().int().min(1).max(65535).nullable(),
  db: z.string().max(60),
  envVars: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)).max(200),
  routes: z.object({ pages: z.array(z.string().max(200)).max(500), api: z.array(z.string().max(200)).max(500) }),
});

/** Owner confirms (or edits) the auto-detected setup. Env var names only; values are never stored here. */
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!getRepo(id)) return NextResponse.json({ error: "Unknown repo" }, { status: 404 });
  const body = await parseBody(req, Setup);
  if ("error" in body) return body.error;
  db().prepare("UPDATE repositories SET setup = ? WHERE id = ?").run(JSON.stringify(body.data), id);
  audit("repo.setup_confirmed", { repoId: id });
  return NextResponse.json({ ok: true });
}
