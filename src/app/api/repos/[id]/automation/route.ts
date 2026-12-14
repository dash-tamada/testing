import { NextResponse } from "next/server";
import { z } from "zod";
import { audit, db } from "@/lib/db";
import { getRepo } from "@/lib/queries";
import { saveSchedule } from "@/lib/schedule";
import { ModuleList, parseBody } from "@/lib/validate";

const Body = z.object({
  blockMerge: z.boolean(),
  fixPrs: z.boolean(),
  nightly: z.object({ enabled: z.boolean(), hour: z.number().int().min(0).max(23), modules: ModuleList }),
});

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  if (!getRepo(id)) return NextResponse.json({ error: "Unknown repo" }, { status: 404 });
  const body = await parseBody(req, Body);
  if ("error" in body) return body.error;
  const { blockMerge, fixPrs, nightly } = body.data;
  db().prepare("UPDATE repositories SET block_merge = ?, fix_prs = ? WHERE id = ?").run(blockMerge ? 1 : 0, fixPrs ? 1 : 0, id);
  saveSchedule(id, nightly.enabled, nightly.hour, nightly.modules?.length ? nightly.modules : null);
  audit("repo.automation", { repoId: id, blockMerge, fixPrs, nightly: nightly.enabled ? nightly.hour : "off" });
  return NextResponse.json({ ok: true });
}
