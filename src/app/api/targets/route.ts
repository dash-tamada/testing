import { NextResponse } from "next/server";
import { getRepo } from "@/lib/queries";
import { saveTarget } from "@/lib/targets";
import { parseBody, TargetBody } from "@/lib/validate";

export async function POST(req: Request) {
  const body = await parseBody(req, TargetBody);
  if ("error" in body) return body.error;
  const { repoId, url, isProduction, allowLoad, loadProfile, loadPeak, volumeRows, browsers } = body.data;
  if (!getRepo(repoId)) return NextResponse.json({ error: "Unknown repo" }, { status: 404 });
  try {
    const t = saveTarget(repoId, url, { isProduction, allowLoad, loadProfile, loadPeak, volumeRows, browsers });
    return NextResponse.json({ url: t.url, verified: !!t.verified_at });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
