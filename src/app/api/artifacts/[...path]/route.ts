import fs from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { ARTIFACTS_ROOT } from "@/lib/scan/orchestrator";

const TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".png": "image/png", ".webm": "video/webm", ".zip": "application/zip", ".json": "application/json" };

/** Serves screenshots, videos and traces from data/artifacts. Read-only, no path escapes. */
export async function GET(_req: Request, { params }: { params: Promise<{ path: string[] }> }) {
  const parts = (await params).path.map((p) => decodeURIComponent(p));
  if (parts.some((p) => p === ".." || p.includes("/") || p.includes("\\") || p.startsWith("."))) return new NextResponse("Bad path", { status: 400 });
  const file = path.resolve(ARTIFACTS_ROOT, ...parts);
  if (!file.startsWith(ARTIFACTS_ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return new NextResponse("Not found", { status: 404 });
  const ext = path.extname(file).toLowerCase();
  const type = TYPES[ext];
  if (!type) return new NextResponse("Not found", { status: 404 });
  return new NextResponse(fs.readFileSync(file), {
    headers: {
      "Content-Type": type,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      ...(ext === ".zip" ? { "Content-Disposition": `attachment; filename="${path.basename(file)}"` } : {}),
    },
  });
}
