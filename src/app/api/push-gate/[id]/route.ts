import { NextResponse } from "next/server";
import { getPushRequest, verifyGateToken, view, requestOrigin } from "@/lib/push-gate";

export const dynamic = "force-dynamic";

/** Polled by the pre-push hook while it waits for a decision. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const p = getPushRequest(Number((await params).id));
  if (!p || !verifyGateToken(p.repo_id, req.headers.get("x-testpilot-gate"))) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(view(p, requestOrigin(req)));
}
