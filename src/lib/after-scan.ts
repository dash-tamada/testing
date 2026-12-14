import { audit } from "@/lib/db";

/** Work that follows a finished scan: alerts on new Criticals, then the GitHub Check for push/PR scans. */
export async function afterScan(scanId: number) {
  const { alertNewCriticals } = await import("@/lib/notify");
  await alertNewCriticals(scanId).catch((e) => audit("alert.error", { scanId, error: String(e).slice(0, 200) }));
  const { postScanCheck } = await import("@/lib/checks");
  await postScanCheck(scanId).catch((e) => audit("check.error", { scanId, error: String(e).replace(/gh[sp]_[A-Za-z0-9]+/g, "gh*_***").slice(0, 200) }));
}
