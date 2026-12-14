import { NextResponse } from "next/server";
import { audit } from "@/lib/db";
import { findingsCsv, loadScan, reportHtml, reportPdf } from "@/lib/report";

/** GET ?format=csv|html|pdf — download the scan report. Every export is audit-logged. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const id = Number((await params).id);
  const format = new URL(req.url).searchParams.get("format") ?? "html";
  const d = loadScan(id);
  if (!d || d.scan.status !== "done") return NextResponse.json({ error: "No finished scan with that id" }, { status: 404 });
  const base = `testpilot-${d.repo.full_name.replace(/[^\w.-]+/g, "-")}-scan-${id}`;
  audit("export", { scanId: id, format });
  const headers = (type: string, ext: string) => ({ "Content-Type": type, "Content-Disposition": `attachment; filename="${base}.${ext}"`, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (format === "csv") return new NextResponse(findingsCsv(id), { headers: headers("text/csv; charset=utf-8", "csv") });
  if (format === "pdf") {
    const pdf = await reportPdf(id);
    return new NextResponse(new Uint8Array(pdf!), { headers: headers("application/pdf", "pdf") });
  }
  if (format === "html") return new NextResponse(reportHtml(id), { headers: headers("text/html; charset=utf-8", "html") });
  return NextResponse.json({ error: "format must be csv, html or pdf" }, { status: 400 });
}
