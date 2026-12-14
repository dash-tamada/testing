import type { GuardedHttp } from "@/lib/live/http";
import { jsonSchemaFields, type Field } from "@/lib/live/dummy";

export interface Endpoint {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Concrete path to call, dynamic segments filled in. */
  path: string;
  /** As declared, e.g. /api/orders/[id]. */
  pattern: string;
  source: string;
  fields: Field[];
  dynamic: boolean;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof METHODS)[number];

function fill(pattern: string): { path: string; dynamic: boolean } {
  let dynamic = false;
  const path = pattern
    .replace(/\[\[?\.\.\.\w+\]?\]/g, () => ((dynamic = true), "test"))
    .replace(/\[(\w+)\]|:(\w+)|\{(\w+)\}|<(?:\w+:)?(\w+)>/g, (_, a, b, c, d) => {
      dynamic = true;
      return /id$/i.test(a ?? b ?? c ?? d) ? "1" : "test";
    });
  return { path: path || "/", dynamic };
}

/** Next.js app-router segment list -> URL path (route groups and parallel slots dropped). */
function nextPath(segments: string[]): string {
  return "/" + segments.filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@")).join("/");
}

export function discoverFromCode(files: string[], read: (f: string) => string | null): Endpoint[] {
  const out: Endpoint[] = [];
  const add = (method: Method, pattern: string, source: string, fields: Field[] = []) => {
    const { path, dynamic } = fill(pattern.replace(/\/+$/, "") || "/");
    if (!out.some((e) => e.method === method && e.path === path)) out.push({ method, path, pattern, source, fields, dynamic });
  };
  for (const f of files) {
    if (!/\.(ts|tsx|js|jsx|mjs|py)$/.test(f) || /(\.test\.|\.spec\.|__tests__|\/tests?\/)/.test(f)) continue;
    const app = /(?:^|\/)app\/(.*)\/route\.(ts|js|tsx|jsx)$/.exec(f);
    const pages = /(?:^|\/)pages\/api\/(.*)\.(ts|js)$/.exec(f);
    const text = read(f);
    if (!text) continue;
    if (app) {
      const pattern = nextPath(app[1].split("/"));
      for (const m of text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) add(m[1] as Method, pattern, f, bodyFields(text));
      continue;
    }
    if (pages) {
      const pattern = "/api/" + pages[1].replace(/(^|\/)index$/, "");
      const ms = [...text.matchAll(/method\s*===?\s*["'](GET|POST|PUT|PATCH|DELETE)["']/g)].map((m) => m[1] as Method);
      for (const m of ms.length ? ms : (["GET"] as Method[])) add(m, pattern, f, bodyFields(text));
      continue;
    }
    // Express / Fastify / Hono / Koa routers.
    for (const m of text.matchAll(/\b(?:app|router|server|api|route)\.(get|post|put|patch|delete)\(\s*["'`](\/[^"'`]*)["'`]/g)) add(m[1].toUpperCase() as Method, m[2], f);
    // FastAPI / Flask.
    for (const m of text.matchAll(/@\w+\.(get|post|put|patch|delete)\(\s*["'](\/[^"']*)["']/g)) add(m[1].toUpperCase() as Method, m[2], f);
    for (const m of text.matchAll(/@\w+\.route\(\s*["'](\/[^"']*)["'](?:[^)]*methods\s*=\s*\[([^\]]*)\])?/g)) {
      const ms = m[2] ? [...m[2].matchAll(/["'](\w+)["']/g)].map((x) => x[1].toUpperCase()) : ["GET"];
      for (const x of ms) if ((METHODS as readonly string[]).includes(x)) add(x as Method, m[1], f);
    }
  }
  return out;
}

function bodyFields(text: string): Field[] {
  // First zod object in the handler file is usually the body schema.
  const m = /z\.object\(\s*\{([^}]*)\}/.exec(text);
  if (!m) return [];
  return [...m[1].matchAll(/["']?(\w+)["']?\s*:\s*z\.(\w+)\(([^)]*)\)([^,\n]*)/g)].map((x) => ({
    name: x[1],
    type: /email/.test(x[4]) ? "email" : x[2] === "number" ? "number" : x[2] === "boolean" ? "boolean" : "string",
    optional: /optional|nullish/.test(x[4]),
  }));
}

/** OpenAPI 3 / Swagger 2 JSON: from the repo or served by the app. */
export function discoverFromOpenApi(spec: unknown, source: string): Endpoint[] {
  const s = spec as { paths?: Record<string, Record<string, { requestBody?: { content?: Record<string, { schema?: unknown }> }; parameters?: { in: string; schema?: unknown }[] }>>; basePath?: string };
  if (!s?.paths) return [];
  const out: Endpoint[] = [];
  for (const [p, ops] of Object.entries(s.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      const M = method.toUpperCase();
      if (!(METHODS as readonly string[]).includes(M)) continue;
      const schema = op?.requestBody?.content?.["application/json"]?.schema ?? op?.parameters?.find((x) => x.in === "body")?.schema;
      const pattern = (s.basePath && s.basePath !== "/" ? s.basePath : "") + p;
      const { path, dynamic } = fill(pattern);
      out.push({ method: M as Method, path, pattern, source, fields: jsonSchemaFields(schema), dynamic });
    }
  }
  return out;
}

/** Postman v2 collections: items nest in folders; the URL is raw or a path array. */
export function discoverFromPostman(coll: unknown, source: string): Endpoint[] {
  const out: Endpoint[] = [];
  const walk = (items: unknown[]) => {
    for (const it of items as { item?: unknown[]; request?: { method?: string; url?: string | { raw?: string; path?: string[] }; body?: { mode?: string; raw?: string } } }[]) {
      if (Array.isArray(it.item)) walk(it.item);
      const r = it.request;
      if (!r) continue;
      const method = (r.method ?? "GET").toUpperCase();
      if (!METHODS.includes(method as Method)) continue;
      let raw = typeof r.url === "string" ? r.url : (r.url?.raw ?? (r.url?.path ? "/" + r.url.path.join("/") : ""));
      raw = raw.replace(/\{\{[^}]+\}\}/, "").replace(/^https?:\/\/[^/]+/, "").split("?")[0];
      if (!raw.startsWith("/")) raw = "/" + raw;
      let fields: Field[] = [];
      if (r.body?.mode === "raw" && r.body.raw) {
        try {
          const sample = JSON.parse(r.body.raw.replace(/\{\{[^}]+\}\}/g, "x"));
          if (sample && typeof sample === "object" && !Array.isArray(sample)) {
            fields = Object.entries(sample).map(([name, v]) => ({ name, type: typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : /email/i.test(name) ? "email" : "string" }) as Field);
          }
        } catch {
          /* not JSON */
        }
      }
      const pattern = raw.replace(/\/:(\w+)/g, "/:$1");
      const { path, dynamic } = fill(pattern);
      out.push({ method: method as Method, path, pattern, source, fields, dynamic });
    }
  };
  const items = (coll as { item?: unknown[] })?.item;
  if (Array.isArray(items)) walk(items);
  return out;
}

export async function discoverEndpoints(files: string[], read: (f: string) => string | null, http: GuardedHttp | null): Promise<Endpoint[]> {
  const found = discoverFromCode(files, read);
  for (const f of files.filter((x) => /(^|\/)(openapi|swagger)\.json$/i.test(x))) {
    try {
      found.push(...discoverFromOpenApi(JSON.parse(read(f) ?? ""), f));
    } catch {
      /* not JSON */
    }
  }
  for (const f of files.filter((x) => /\.postman_collection\.json$|(^|\/)postman\/.+\.json$/i.test(x))) {
    try {
      found.push(...discoverFromPostman(JSON.parse(read(f) ?? ""), f));
    } catch {
      /* not JSON */
    }
  }
  if (http) {
    for (const p of ["/openapi.json", "/swagger.json", "/api/openapi.json", "/api-docs", "/v3/api-docs"]) {
      const r = await http.request(p);
      if (r.status === 200 && /^\s*\{/.test(r.text)) {
        try {
          found.push(...discoverFromOpenApi(JSON.parse(r.text), `${p} (served)`));
          break;
        } catch {
          /* ignore */
        }
      }
    }
  }
  // Merge duplicates, preferring the entry with known body fields.
  const byKey = new Map<string, Endpoint>();
  for (const e of found) {
    const k = `${e.method} ${e.path}`;
    const prev = byKey.get(k);
    if (!prev || (!prev.fields.length && e.fields.length)) byKey.set(k, e);
  }
  return [...byKey.values()];
}

/** Paths that are meant to be public (sign-in, webhooks, health checks, contact forms). */
export const PUBLIC_PATH = /(^|\/)(auth|login|logout|signin|sign-in|signup|sign-up|register|session|callback|webhooks?|health|healthz|status|ping|public|contact|subscribe|newsletter|forgot|reset|verify|otp|og|sitemap|robots)(\/|$|\.)/i;
