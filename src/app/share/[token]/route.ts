import { audit } from "@/lib/db";
import { latestDoneScan, reportHtml, resolveShareLink } from "@/lib/report";

/**
 * Client viewer: a read-only report for one repo, reached by an unguessable link.
 * Shows that repo's latest finished scan only; no prompts, code or other repos.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const link = resolveShareLink((await params).token);
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Robots-Tag": "noindex, nofollow",
  };
  if (!link) return new Response("<!doctype html><title>Link expired</title><p>This report link is invalid, expired or revoked.</p>", { status: 404, headers });
  const scanId = latestDoneScan(link.repo_id);
  if (!scanId) return new Response("<!doctype html><title>No report</title><p>No finished scan yet.</p>", { status: 404, headers });
  audit("share.view", { linkId: link.id, scanId });
  return new Response(reportHtml(scanId, { shared: true }), { headers });
}
