import { NextResponse } from "next/server";
import { audit, db } from "@/lib/db";
import { rescoreScans } from "@/lib/rescore";
import { FindingStatusBody, parseBody } from "@/lib/validate";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const body = await parseBody(req, FindingStatusBody);
  if ("error" in body) return body.error;
  const { status } = body.data;
  const f = db().prepare("SELECT repo_id, scan_id, fingerprint FROM findings WHERE id = ?").get(id) as
    | { repo_id: number; scan_id: number; fingerprint: string }
    | undefined;
  if (!f) return NextResponse.json({ error: "not found" }, { status: 404 });
  // Apply to this scan and any newer scan of the repo, so the next re-scan carries it.
  db()
    .prepare("UPDATE findings SET status = ? WHERE repo_id = ? AND fingerprint = ? AND scan_id >= ?")
    .run(status, f.repo_id, f.fingerprint, f.scan_id);
  rescoreScans(f.repo_id, f.scan_id);
  audit("finding.status", { id, status });
  return NextResponse.json({ ok: true });
}
