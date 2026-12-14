import { NextResponse } from "next/server";
import { audit, db } from "@/lib/db";

/** Records a prompt copy (audit log) and moves its open findings to "prompt_copied". */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const p = db().prepare("SELECT finding_ids FROM fix_prompts WHERE id = ?").get(id) as { finding_ids: string } | undefined;
  if (!p) return NextResponse.json({ error: "not found" }, { status: 404 });
  db().prepare("UPDATE fix_prompts SET copied_at = datetime('now') WHERE id = ?").run(id);
  const ids = JSON.parse(p.finding_ids) as number[];
  const upd = db().prepare("UPDATE findings SET status = 'prompt_copied' WHERE id = ? AND status = 'open'");
  for (const fid of ids) upd.run(fid);
  audit("prompt.copy", { id });
  return NextResponse.json({ ok: true });
}
