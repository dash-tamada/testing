import { guardedHttp } from "@/lib/live/http";
import { makeFaker, validRecord, type Field } from "@/lib/live/dummy";
import type { Endpoint } from "@/lib/live/routes";
import { PUBLIC_PATH } from "@/lib/live/routes";
import type { ModuleContext } from "@/lib/scan/types";
import type { Add } from "./authz";

/**
 * Volume mode (ARD dummy-data engine): seed 10k to 1M rows through the app's own
 * create endpoints on a staging target, then time the matching list and search
 * requests. Never on production. Seeding stops at the time cap
 * (TESTPILOT_VOLUME_MINUTES, default 30) and reports how many rows went in.
 */

const LIST_CAP = 500;

function listSize(text: string): number {
  try {
    const j = JSON.parse(text);
    if (Array.isArray(j)) return j.length;
    const arr = Object.values(j ?? {}).find((v) => Array.isArray(v)) as unknown[] | undefined;
    return arr?.length ?? 0;
  } catch {
    return 0;
  }
}

export async function volumeMode(
  ctx: ModuleContext,
  endpoints: Endpoint[],
  fieldsFor: (e: Endpoint) => Field[],
  headers: Record<string, string>,
  add: Add,
): Promise<string[]> {
  const t = ctx.target!;
  if (!t.volumeRows || t.isProduction) return [];
  const f = makeFaker(ctx.seed + 7);
  const creates = endpoints.filter((e) => e.method === "POST" && !e.dynamic && !PUBLIC_PATH.test(e.path) && endpoints.some((g) => g.method === "GET" && g.path === e.path)).slice(0, 2);
  if (!creates.length) return ["Volume mode: no create endpoint with a matching list endpoint (POST and GET on the same path) to seed through."];
  const notes: string[] = [];
  const deadline = Date.now() + Number(process.env.TESTPILOT_VOLUME_MINUTES || 30) * 60_000;
  for (const e of creates) {
    const http = guardedHttp(t.origin, { concurrency: 8 });
    const timeList = async () => {
      const r = await http.request(e.path, { headers });
      const q = await http.request(`${e.path}?q=${encodeURIComponent("zz-volume")}&search=zz-volume`, { headers });
      return { ms: r.ms, size: listSize(r.text), capped: r.text.length >= 256 * 1024, searchMs: q.ms, ok: !r.error && r.status < 400 };
    };
    const before = await timeList();
    if (!before.ok) continue;
    let seeded = 0;
    let failed = 0;
    let issued = 0;
    const target = t.volumeRows;
    ctx.stage(`Volume mode: seeding ${target.toLocaleString()} rows into ${e.path}`);
    const worker = async () => {
      while (issued < target && Date.now() < deadline && failed < 50) {
        issued++;
        const rec = validRecord(fieldsFor(e), f);
        const r = await http.request(e.path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(rec) });
        if (r.status >= 200 && r.status < 300) seeded++;
        else failed++;
        if ((seeded + failed) % 500 === 0) ctx.stage(`Volume mode: ${seeded.toLocaleString()} / ${target.toLocaleString()} rows into ${e.path}`);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    const after = await timeList();
    notes.push(`Volume mode: seeded ${seeded.toLocaleString()} rows into ${e.path}${seeded < target ? ` (stopped: ${failed >= 50 ? "too many failed inserts" : "time cap"})` : ""}; list ${Math.round(before.ms)} -> ${Math.round(after.ms)} ms, search ${Math.round(before.searchMs)} -> ${Math.round(after.searchMs)} ms.`);
    const where = `GET ${e.pattern}`;
    if (after.capped || after.size > LIST_CAP) {
      add("unpaginated-list", "high", "List endpoint returns every row (no pagination)", where, `After seeding ${seeded.toLocaleString()} rows, GET ${e.path} returned ${after.capped ? "over 256 KB" : `${after.size.toLocaleString()} rows`} in one response`,
        "As data grows the response gets huge and slow, and eventually times out or runs the server out of memory.", "Page the endpoint (limit/offset or cursor, default 20-50, max 100) and add paging to the UI.");
    }
    if (after.ms > 1000 && after.ms > before.ms * 3) {
      add("slow-with-volume", "medium", "List gets slow as data grows", where, `${Math.round(before.ms)} ms before seeding, ${Math.round(after.ms)} ms with ${seeded.toLocaleString()} more rows`,
        "Pages that are fast in a fresh database become slow in production-sized data.", "Add indexes for the list's filter and sort columns, and paginate.");
    }
    if (after.searchMs > 1000 && after.searchMs > before.searchMs * 3) {
      add("slow-search-with-volume", "medium", "Search gets slow as data grows", `GET ${e.pattern}?q=`, `${Math.round(before.searchMs)} ms before seeding, ${Math.round(after.searchMs)} ms after`,
        "Search scans every row, so it slows down linearly with data.", "Add a trigram or full-text index (Postgres pg_trgm / tsvector) for the searched columns.");
    }
  }
  return notes;
}
