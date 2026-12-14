import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { addCredential, deleteCredential, getTarget } from "@/lib/targets";
import { CredentialBody, parseBody } from "@/lib/validate";

export async function POST(req: Request) {
  const body = await parseBody(req, CredentialBody);
  if ("error" in body) return body.error;
  const { repoId, ...cred } = body.data;
  const t = getTarget(repoId);
  if (!t) return NextResponse.json({ error: "Set a target URL first" }, { status: 400 });
  addCredential(t.id, cred);
  return NextResponse.json({ ok: true });
}

export async function DELETE(req: Request) {
  const id = Number(new URL(req.url).searchParams.get("id"));
  if (!Number.isInteger(id) || id <= 0) return NextResponse.json({ error: "id required" }, { status: 400 });
  if (!db().prepare("SELECT id FROM test_credentials WHERE id = ?").get(id)) return NextResponse.json({ error: "not found" }, { status: 404 });
  deleteCredential(id);
  return NextResponse.json({ ok: true });
}
