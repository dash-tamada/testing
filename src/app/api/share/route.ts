import { NextResponse } from "next/server";
import { z } from "zod";
import { getRepo } from "@/lib/queries";
import { createShareLink, revokeShareLink } from "@/lib/report";
import { parseBody } from "@/lib/validate";

const Body = z.object({ repoId: z.number().int().positive(), days: z.number().int().min(1).max(365).default(30), label: z.string().max(80).optional() });

/** Create a read-only share link for a repo's latest report. The token is shown once. */
export async function POST(req: Request) {
  const body = await parseBody(req, Body);
  if ("error" in body) return body.error;
  if (!getRepo(body.data.repoId)) return NextResponse.json({ error: "Unknown repo" }, { status: 404 });
  const { id, token } = createShareLink(body.data.repoId, body.data.days, body.data.label);
  return NextResponse.json({ id, path: `/share/${token}` });
}

export async function DELETE(req: Request) {
  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id required" }, { status: 400 });
  revokeShareLink(id);
  return NextResponse.json({ ok: true });
}
