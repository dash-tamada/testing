import { NextResponse } from "next/server";
import { getFixRun } from "@/lib/fix-run";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const run = getFixRun(Number((await params).id));
  return run ? NextResponse.json({ run }) : NextResponse.json({ error: "Not found" }, { status: 404 });
}
