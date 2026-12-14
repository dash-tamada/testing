import { NextResponse } from "next/server";
import { verifyAndStore } from "@/lib/targets";
import { parseBody, RepoIdBody } from "@/lib/validate";

export async function POST(req: Request) {
  const body = await parseBody(req, RepoIdBody);
  if ("error" in body) return body.error;
  try {
    const r = await verifyAndStore(body.data.repoId);
    return NextResponse.json(r, { status: r.ok ? 200 : 422 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
