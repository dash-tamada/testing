import { NextResponse } from "next/server";
import { startScan } from "@/lib/scan/orchestrator";
import { parseBody, StartScanBody } from "@/lib/validate";
import type { ModuleId } from "@/lib/scan/types";

export async function POST(req: Request) {
  const body = await parseBody(req, StartScanBody);
  if ("error" in body) return body.error;
  try {
    const scanId = startScan(body.data.repoId, "manual", body.data.branch ?? null, body.data.modules as ModuleId[] | undefined, { showBrowser: body.data.showBrowser, securityUnverified: body.data.securityUnverified });
    return NextResponse.json({ scanId });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
