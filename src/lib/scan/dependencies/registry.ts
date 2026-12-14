import type { Ecosystem, Pkg } from "./lockfiles";
import type { Severity } from "@/lib/db";

/**
 * Public data sources. Only package names and versions are sent (the same as
 * `osv-scanner` / `npm audit`), never code. Results are cached per process.
 */

const UA = { "User-Agent": "testpilot-scanner" };
const TIMEOUT = 15_000;

async function getJson<T>(url: string, init: RequestInit = {}): Promise<T | null> {
  try {
    const res = await fetch(url, { ...init, headers: { ...UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(TIMEOUT) });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    }),
  );
  return out;
}

// ---------------- OSV ----------------

export interface Vuln {
  id: string;
  aliases: string[];
  summary: string;
  severity: Severity;
  fixed: string | null;
}

interface OsvVuln {
  id: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  database_specific?: { severity?: string };
  severity?: { type: string; score: string }[];
  affected?: { package?: { name: string; ecosystem: string }; ranges?: { events: Record<string, string>[] }[]; database_specific?: { severity?: string } }[];
}

const vulnCache = new Map<string, OsvVuln | null>();

function mapSeverity(v: OsvVuln): Severity {
  const label = (v.database_specific?.severity ?? v.affected?.find((a) => a.database_specific?.severity)?.database_specific?.severity ?? "").toUpperCase();
  if (label === "CRITICAL") return "critical";
  if (label === "HIGH") return "high";
  if (label === "MODERATE" || label === "MEDIUM") return "medium";
  if (label === "LOW") return "low";
  // CVSS v3 vector without a label: estimate from impact metrics.
  const vec = v.severity?.find((s) => s.type.startsWith("CVSS"))?.score ?? "";
  if (/C:H.*I:H|I:H.*A:H|C:H.*A:H/.test(vec) && /AV:N/.test(vec) && /PR:N/.test(vec)) return "critical";
  if (/[CIA]:H/.test(vec)) return "high";
  return "medium";
}

/** Lowest fixed release above the installed version (advisories can list fixes on several release lines). */
function fixedVersion(v: OsvVuln, name: string, installed: string): string | null {
  const fixes: string[] = [];
  for (const a of v.affected ?? []) {
    if (a.package && a.package.name.toLowerCase() !== name.toLowerCase()) continue;
    for (const r of a.ranges ?? []) for (const e of r.events) if (e.fixed) fixes.push(e.fixed);
  }
  return fixes.filter((f) => cmpVersion(f, installed) > 0).sort(cmpVersion)[0] ?? null;
}

export function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x - y;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

/** Batch query (1000 per request), then fetch details for each distinct vuln id. */
export async function osvLookup(pkgs: Pkg[]): Promise<Map<Pkg, Vuln[]>> {
  const result = new Map<Pkg, Vuln[]>();
  for (let start = 0; start < pkgs.length; start += 1000) {
    const chunk = pkgs.slice(start, start + 1000);
    const res = await getJson<{ results: { vulns?: { id: string }[] }[] }>("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ queries: chunk.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) }),
    });
    if (!res) throw new Error("OSV API unreachable");
    res.results.forEach((r, i) => {
      if (r.vulns?.length) result.set(chunk[i], r.vulns.map((v) => ({ id: v.id }) as Vuln));
    });
  }
  const ids = [...new Set([...result.values()].flat().map((v) => v.id))].filter((id) => !vulnCache.has(id));
  await pool(ids, 8, async (id) => vulnCache.set(id, await getJson<OsvVuln>(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`)));
  for (const [pkg, vulns] of result) {
    result.set(
      pkg,
      vulns.map(({ id }) => {
        const d = vulnCache.get(id);
        return {
          id,
          aliases: d?.aliases ?? [],
          summary: (d?.summary ?? d?.details ?? "").split("\n")[0].slice(0, 160),
          severity: d ? mapSeverity(d) : "medium",
          fixed: d ? fixedVersion(d, pkg.name, pkg.version) : null,
        };
      }),
    );
  }
  return result;
}

// ---------------- Registry metadata ----------------

export interface PkgMeta {
  license: string | null;
  deprecated: string | null;
  lastPublish: string | null;
  latest: string | null;
}

const metaCache = new Map<string, PkgMeta | null>();

export async function registryMeta(ecosystem: Ecosystem, name: string): Promise<PkgMeta | null> {
  const key = `${ecosystem}:${name}`;
  if (metaCache.has(key)) return metaCache.get(key)!;
  let meta: PkgMeta | null = null;
  if (ecosystem === "npm") {
    const enc = name.replace("/", "%2F");
    const [latest, abbrev] = await Promise.all([
      getJson<{ version: string; license?: string | { type: string }; deprecated?: string }>(`https://registry.npmjs.org/${enc}/latest`),
      getJson<{ modified?: string }>(`https://registry.npmjs.org/${enc}`, { headers: { Accept: "application/vnd.npm.install-v1+json" } }),
    ]);
    if (latest) {
      meta = {
        license: typeof latest.license === "string" ? latest.license : (latest.license?.type ?? null),
        deprecated: latest.deprecated ?? null,
        lastPublish: abbrev?.modified ?? null,
        latest: latest.version,
      };
    }
  } else {
    const d = await getJson<{ info: { license?: string; version: string; classifiers?: string[]; yanked?: boolean }; urls?: { upload_time_iso_8601?: string }[] }>(
      `https://pypi.org/pypi/${encodeURIComponent(name)}/json`,
    );
    if (d) {
      const classifier = d.info.classifiers?.find((c) => c.startsWith("License ::"))?.split("::").pop()?.trim() ?? null;
      meta = {
        license: (d.info.license && d.info.license.length < 60 ? d.info.license : null) || classifier,
        deprecated: d.info.classifiers?.some((c) => c.includes("Inactive")) ? "Marked inactive on PyPI" : null,
        lastPublish: d.urls?.[0]?.upload_time_iso_8601 ?? null,
        latest: d.info.version,
      };
    }
  }
  metaCache.set(key, meta);
  return meta;
}
// ---------------- Module format (npm) ----------------

export type ModuleFormat = "esm-only" | "cjs" | "dual";

interface NpmVersionDoc {
  type?: string;
  main?: string;
  exports?: unknown;
  dependencies?: Record<string, string>;
}

const versionCache = new Map<string, NpmVersionDoc | null>();

export async function npmVersionDoc(name: string, version: string): Promise<NpmVersionDoc | null> {
  const key = `${name}@${version}`;
  if (!versionCache.has(key)) versionCache.set(key, await getJson<NpmVersionDoc>(`https://registry.npmjs.org/${name.replace("/", "%2F")}/${encodeURIComponent(version)}`));
  return versionCache.get(key)!;
}

/** Whether a published package can be require()d. */
export function moduleFormat(doc: NpmVersionDoc): ModuleFormat {
  const conditions = new Set<string>();
  const walk = (e: unknown) => {
    if (!e || typeof e !== "object") return;
    for (const [k, v] of Object.entries(e)) {
      if (!k.startsWith(".")) conditions.add(k);
      walk(v);
    }
  };
  walk(doc.exports);
  const esmType = doc.type === "module" || /\.mjs$/.test(doc.main ?? "");
  const canRequire = conditions.has("require") || conditions.has("node-addons") || /\.cjs$/.test(doc.main ?? "");
  const canImport = conditions.has("import");
  if (esmType) return canRequire ? "dual" : "esm-only";
  if (canImport && !conditions.has("require") && !conditions.has("default") && typeof doc.exports === "object") return "esm-only";
  return canImport ? "dual" : "cjs";
}

/**
 * Does version satisfy a simple npm range (^, ~, exact, >=)? null when the range is too complex to judge here.
 */
export function satisfiesSimple(version: string, range: string): boolean | null {
  const r = range.trim();
  const m = /^(\^|~|>=|=)?\s*v?(\d+)\.(\d+)\.(\d+)$/.exec(r);
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m || !v) return null;
  const [want, have] = [[+m[2], +m[3], +m[4]], [+v[1], +v[2], +v[3]]];
  const ge = cmpVersion(version, `${want[0]}.${want[1]}.${want[2]}`) >= 0;
  switch (m[1]) {
    case ">=":
      return ge;
    case "~":
      return ge && have[0] === want[0] && have[1] === want[1];
    case "^":
      if (want[0] > 0) return ge && have[0] === want[0];
      if (want[1] > 0) return ge && have[0] === 0 && have[1] === want[1];
      return have.join(".") === want.join(".");
    default:
      return have.join(".") === want.join(".");
  }
}

export const __test = { fixedVersion };
