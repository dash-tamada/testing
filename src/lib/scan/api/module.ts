import { fingerprint } from "@/lib/mask";
import { scrubSecrets } from "@/lib/prompts";
import { maskPII, type LiveResponse } from "@/lib/live/http";
import { edgeCases, makeFaker, validRecord, extractShapes, SQLI_PAYLOAD, XSS_MARKER, type Field } from "@/lib/live/dummy";
import { discoverEndpoints, PUBLIC_PATH, type Endpoint } from "@/lib/live/routes";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";
import { authMatrix } from "./authz";
import { volumeMode } from "./volume";

const STACK = /(\n\s+at [\w.<>$]+ \(?[^\n]*:\d+:\d+\)?)|Traceback \(most recent call last\)|node_modules[\\/]|File "[^"]+", line \d+/;
const SQL_ERROR = /syntax error at or near|SQLITE_ERROR|You have an error in your SQL syntax|unterminated quoted string|unclosed quotation mark|ORA-\d{5}|PG::SyntaxError|SequelizeDatabaseError|PrismaClientKnownRequestError|QueryFailedError/i;
const PW_HASH = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}|\$argon2(id|i|d)\$|pbkdf2_sha256\$/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /(?:\+91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/g;

const MAX_ENDPOINTS = 40;

export async function runApi(ctx: ModuleContext): Promise<RawFinding[]> {
  const t = ctx.target!;
  const http = t.http;
  const findings: RawFinding[] = [];
  const f = makeFaker(ctx.seed);
  const authHeaders = authFor(ctx);
  const add = (ruleId: string, severity: Severity, title: string, path: string, evidence: string, why: string, fix: string, key = "") =>
    findings.push({
      module: "api",
      ruleId,
      severity,
      title,
      file: path,
      line: null,
      commit: null,
      inHistoryOnly: false,
      evidence: maskPII(scrubSecrets(evidence)).slice(0, 400),
      fingerprint: fingerprint("api", ruleId, path, key),
      meta: { why, fix },
    });

  // ---- 1. Transport and headers (home page) ----
  ctx.stage("Headers and transport");
  const home = await http.request(t.url);
  if (home.error) throw new Error(`Target did not respond: ${home.error}`);
  headerChecks(t.url, home, add);
  const cors = await http.request(t.url, { headers: { Origin: "https://evil.testpilot.invalid" } });
  const acao = cors.headers.get("access-control-allow-origin");
  if ((acao === "https://evil.testpilot.invalid" || acao === "*") && cors.headers.get("access-control-allow-credentials") === "true") {
    add("cors-reflects-origin", "high", "CORS lets any website make logged-in requests", "/", `Origin: https://evil.testpilot.invalid -> Access-Control-Allow-Origin: ${acao}, Allow-Credentials: true`,
      "Any site a logged-in user visits can read their data from this API.", "Allow only your own front-end origins, and never combine a wildcard or reflected origin with credentials.");
  }
  const missing = await http.request(`/testpilot-missing-${f.string.alphanumeric(8)}`);
  if (missing.status >= 500) add("error-on-404", "medium", "Unknown URLs crash the server", "/(unknown path)", `GET unknown path -> HTTP ${missing.status}`, "The not-found path throws instead of returning 404.", "Add a not-found handler that returns 404.");
  if (STACK.test(missing.text)) add("stack-trace-exposed", "high", "Stack trace returned to the client", "/(unknown path)", firstMatchLine(missing.text, STACK), "Error pages reveal file paths and code structure.", "Return a generic error body in production; log details server-side only.", "404");

  // ---- 2. Endpoint discovery ----
  ctx.stage("Finding endpoints");
  const shapes = extractShapes(ctx.files, ctx.read);
  const endpoints = (await discoverEndpoints(ctx.files, ctx.read, http)).slice(0, MAX_ENDPOINTS);
  const fieldsFor = (e: Endpoint): Field[] => {
    if (e.fields.length) return e.fields;
    const seg = e.path.split("/").filter(Boolean).find((s) => !/^(api|v\d|\d+|test)$/.test(s)) ?? "";
    const shape = shapes.find((s) => s.name.toLowerCase().replace(/s$/, "") === seg.toLowerCase().replace(/s$/, ""));
    return shape?.fields.filter((x) => !x.optional).slice(0, 12) ?? [{ name: "name", type: "string" }];
  };

  let tested = 0;
  let writesSkipped = 0;
  const slow: string[] = [];
  for (const [i, e] of endpoints.entries()) {
    ctx.stage(`Testing ${e.method} ${e.path} (${i + 1}/${endpoints.length})`);
    const isWrite = e.method !== "GET";
    if (isWrite && t.isProduction) {
      writesSkipped++;
      continue;
    }
    const body = (rec: Record<string, unknown>) => ({ method: e.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(rec) });
    const valid = validRecord(fieldsFor(e), f);

    // Anonymous request.
    const anon = isWrite ? await http.request(e.path, body(valid)) : await http.request(e.path);
    if (anon.error || anon.status === 404 || anon.status === 405) continue;
    tested++;
    const where = `${e.method} ${e.pattern}`;

    if (isWrite && anon.status >= 200 && anon.status < 300 && !PUBLIC_PATH.test(e.path)) {
      add("write-without-auth", "high", "Write endpoint works without logging in", where, `${e.method} ${e.path} with no session -> HTTP ${anon.status}`,
        "Anyone on the internet can create or change data through this endpoint.", "Check the session (or API key) at the top of the handler and return 401 when it is missing.");
    }
    if (anon.status >= 200 && anon.status < 300) piiChecks(where, anon, !PUBLIC_PATH.test(e.path), add);
    if (anon.status >= 500) add("endpoint-5xx", "medium", "Endpoint returns a server error for a normal request", where, `${e.method} ${e.path} -> HTTP ${anon.status}${anon.text ? `: ${anon.text.slice(0, 120)}` : ""}`,
      "A valid request crashes the handler.", "Find the exception in the server logs and handle it; return a 4xx for client mistakes.");
    if (STACK.test(anon.text)) add("stack-trace-exposed", "high", "Stack trace returned to the client", where, firstMatchLine(anon.text, STACK), "Errors reveal file paths and code structure.", "Return a generic error body; log details server-side only.");
    if (anon.status === 200 && /^\s*\{/.test(anon.text) && /^\s*\{\s*"(error|errors)"\s*:/.test(anon.text)) {
      add("error-with-200", "low", "Error returned with HTTP 200", where, `${e.method} ${e.path} -> HTTP 200 with body ${anon.text.slice(0, 80)}`,
        "Clients, caches and monitoring treat the failure as a success.", "Return the matching 4xx/5xx status code with the error body.");
    }
    // Duplicate emails: creating the same account-like record twice should fail.
    const emailField = Object.keys(valid).find((k) => /e-?mail/i.test(k));
    if (isWrite && e.method === "POST" && emailField && !t.isProduction && anon.status >= 200 && anon.status < 300) {
      const dup = await http.request(e.path, { ...body(valid), headers: { "Content-Type": "application/json", ...(authHeaders ?? {}) } });
      if (dup.status >= 200 && dup.status < 300 && /user|account|customer|member|signup|sign-up|register|subscriber|contact/i.test(e.path)) {
        add("duplicate-accepted", "medium", "Duplicate email accepted", where, `The same record (${emailField} included) was created twice: HTTP ${anon.status} then ${dup.status}`,
          "Duplicate accounts split a user's data and break sign-in and password reset.", `Add a unique index on ${emailField} (case-insensitive) and return 409 when it already exists.`);
      }
    }
    // Missing fields: an empty body must be rejected with 400, not stored.
    if (isWrite && !PUBLIC_PATH.test(e.path) && anon.status < 500) {
      const empty = await http.request(e.path, { method: e.method, headers: { "Content-Type": "application/json", ...(authHeaders ?? {}) }, body: "{}" });
      if (empty.status >= 200 && empty.status < 300) {
        add("accepts-empty-body", "medium", "Endpoint accepts a request with every field missing", where, `${e.method} ${e.path} with body {} -> HTTP ${empty.status}`,
          "Required fields are not validated, so incomplete records reach the database.", "Validate the body with a schema (zod / pydantic) and return 400 listing the missing fields.");
      }
    }

    // Same endpoint as a logged-in test user, when a header login exists.
    if (authHeaders && !isWrite) {
      const authed = await http.request(e.path, { headers: authHeaders });
      if (authed.status >= 200 && authed.status < 300) piiChecks(where, authed, false, add);
    }

    // Latency: median of 3 GETs.
    if (!isWrite && !e.dynamic) {
      const times = [anon.ms];
      for (let k = 0; k < 2; k++) times.push((await http.request(e.path, { headers: authHeaders ?? {} })).ms);
      const med = times.sort((a, b) => a - b)[1];
      if (med > 1000) {
        slow.push(`${e.path} ${Math.round(med)} ms`);
        add("slow-endpoint", med > 3000 ? "high" : "medium", "Slow endpoint", where, `Median of 3 requests: ${Math.round(med)} ms`, "Users wait more than a second for this response, and it gets worse under load.", "Profile the handler: add indexes for its queries, cache or paginate the result.");
      }
    }

    // Input fuzzing: one field at a time over a valid record (writes), or the query string (GETs).
    // Skipped when valid input already fails (that is reported above) or the endpoint is slow.
    if (anon.status >= 500 || slow.some((x) => x.startsWith(`${e.path} `))) continue;
    const targets = isWrite ? Object.keys(valid).slice(0, 2) : ["q"];
    for (const ec of edgeCases()) {
      for (const field of targets.length ? targets : ["name"]) {
        const r = isWrite
          ? await http.request(e.path, { ...body({ ...valid, [field]: ec.value }), headers: { "Content-Type": "application/json", ...(authHeaders ?? {}) } })
          : await http.request(`${e.path}${e.path.includes("?") ? "&" : "?"}${field}=${encodeURIComponent(String(ec.value))}`, { headers: authHeaders ?? {} });
        if (r.error) continue;
        if (ec.kind === "attack" && ec.value === SQLI_PAYLOAD && SQL_ERROR.test(r.text)) {
          add("sql-injection", "critical", "Database error triggered by SQL injection input", where, `${field} = ${SQLI_PAYLOAD} -> HTTP ${r.status}: ${firstMatchLine(r.text, SQL_ERROR)}`,
            "User input reaches the SQL text, so an attacker can read or change any data.", "Use parameterised queries ($1 / ? placeholders or the ORM) for every value that comes from the request.", field);
        }
        if (ec.value === XSS_MARKER && r.text.includes(XSS_MARKER) && /html/.test(r.headers.get("content-type") ?? "")) {
          add("reflected-xss", "high", "Input is echoed back as HTML (reflected XSS)", where, `${field} = ${XSS_MARKER} came back unescaped in a text/html response`,
            "An attacker can run script in a user's browser through a crafted link.", "Escape output (or return JSON with Content-Type: application/json) and add a Content-Security-Policy.", field);
        }
        if (r.status >= 500) {
          add("crash-on-bad-input", "medium", "Endpoint crashes on unexpected input", where, `${field} = ${ec.label} -> HTTP ${r.status}`,
            "Bad input causes a 500 instead of a clear 400, which usually means it is not validated.", "Validate the request body with a schema (zod / pydantic) and return 400 with the problems.", field);
        }
        if (STACK.test(r.text)) add("stack-trace-exposed", "high", "Stack trace returned to the client", where, firstMatchLine(r.text, STACK), "Errors reveal file paths and code structure.", "Return a generic error body; log details server-side only.");
      }
    }
  }

  // ---- 3. Volume mode (staging, opt-in) ----
  const volume = await volumeMode(ctx, endpoints, fieldsFor, authHeaders ?? {}, add).catch((e) => [`Volume mode failed: ${e instanceof Error ? e.message : e}`]);

  // ---- 4. Auth matrix: IDOR, roles, forged tokens, disabled accounts, rate limits ----
  const matrix = await authMatrix(ctx, endpoints, add).catch((e) => [`Auth matrix failed: ${e instanceof Error ? e.message : e}`]);

  // Keep one finding per (rule, endpoint): fuzzing can hit the same thing many times.
  const seen = new Set<string>();
  const unique = findings.filter((x) => {
    const k = `${x.ruleId}|${x.file}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  ctx.summary(
    [
      `Tested ${tested} of ${endpoints.length} discovered endpoints on ${t.origin} with ${http.count()} requests.`,
      writesSkipped ? `Skipped ${writesSkipped} write endpoints because this target is marked as production.` : "",
      authHeaders ? "Logged-in checks used the first header test login." : "No header test login: only anonymous requests were made.",
      slow.length ? `Slow: ${slow.join(", ")}.` : "",
      ...volume,
      ...matrix,
    ]
      .filter(Boolean)
      .join(" "),
  );
  return unique;
}

function authFor(ctx: ModuleContext): Record<string, string> | null {
  const c = ctx.target!.credentials.find((x) => x.kind === "header" && x.role !== "disabled");
  return c && c.kind === "header" ? { [c.name]: c.value } : null;
}

type Add = (ruleId: string, severity: Severity, title: string, path: string, evidence: string, why: string, fix: string, key?: string) => void;

function headerChecks(url: string, res: LiveResponse, add: Add) {
  const u = new URL(url);
  const h = res.headers;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname) || u.hostname.endsWith(".localhost");
  if (u.protocol === "http:" && !local) add("no-https", "high", "Site is served over plain HTTP", "/", `${u.origin} answered over http`, "Logins and data travel unencrypted.", "Serve only over HTTPS and redirect http to https.");
  if (u.protocol === "https:" && !h.get("strict-transport-security")) add("missing-hsts", "medium", "No Strict-Transport-Security header", "/", "Response has no HSTS header", "Browsers can be downgraded to http on the first visit.", "Send Strict-Transport-Security: max-age=31536000; includeSubDomains.");
  if (!h.get("content-security-policy")) add("missing-csp", "medium", "No Content-Security-Policy header", "/", "Response has no CSP header", "Any injected script runs with full access to the page.", "Add a Content-Security-Policy, starting with default-src 'self' and the hosts you actually load from.");
  if (!h.get("x-content-type-options")) add("missing-nosniff", "low", "No X-Content-Type-Options header", "/", "Missing X-Content-Type-Options: nosniff", "Browsers may guess content types and run uploaded files as script.", "Send X-Content-Type-Options: nosniff on every response.");
  if (!h.get("x-frame-options") && !/frame-ancestors/.test(h.get("content-security-policy") ?? "")) add("clickjacking", "low", "Page can be embedded in other sites (clickjacking)", "/", "No X-Frame-Options and no CSP frame-ancestors", "Another site can frame this page and trick users into clicks.", "Send X-Frame-Options: DENY or CSP frame-ancestors 'self'.");
  const powered = h.get("x-powered-by");
  if (powered) add("server-banner", "low", "Server reveals its framework", "/", `X-Powered-By: ${powered}`, "Version banners help attackers pick exploits.", "Remove the X-Powered-By header (e.g. poweredByHeader: false in next.config).");
  for (const c of res.headers.getSetCookie?.() ?? []) {
    const name = c.split("=")[0];
    const sessiony = /sess|auth|token|sid|jwt/i.test(name);
    const problems = [!/;\s*httponly/i.test(c) && "HttpOnly", u.protocol === "https:" && !/;\s*secure/i.test(c) && "Secure", !/;\s*samesite/i.test(c) && "SameSite"].filter(Boolean);
    if (sessiony && problems.length) add("cookie-flags", "medium", "Session cookie missing security flags", "/", `Cookie ${name} lacks ${problems.join(", ")}`, "Scripts or other sites can read or send the session cookie.", "Set HttpOnly, Secure and SameSite=Lax (or Strict) on session cookies.", name);
  }
}

function piiChecks(where: string, res: LiveResponse, anonymous: boolean, add: Add) {
  if (PW_HASH.test(res.text)) {
    add("password-hash-exposed", "critical", "API response contains password hashes", where, firstMatchLine(res.text, PW_HASH), "Hashes can be cracked offline; they should never leave the database.", "Select only the columns the client needs; never return password or hash fields.");
  }
  if (!anonymous) return;
  const emails = new Set(res.text.match(EMAIL) ?? []);
  const phones = new Set(res.text.match(PHONE) ?? []);
  if (emails.size >= 2 || phones.size >= 2) {
    add("pii-without-auth", "high", "Personal data returned without logging in", where, `Anonymous response lists ${emails.size} email addresses and ${phones.size} phone numbers`,
      "Anyone can download other users' contact details (data breach).", "Require a session for this endpoint and return only the caller's own records (or RLS on the table).");
  }
}

function firstMatchLine(text: string, re: RegExp): string {
  const m = re.exec(text);
  if (!m) return text.slice(0, 160);
  const start = Math.max(0, m.index - 60);
  return text.slice(start, m.index + 100).replace(/\s+/g, " ").trim();
}

export const apiModule: ScanModule = {
  id: "api",
  name: "API tests",
  description: "Calls the running app: headers and HTTPS, CORS, open write endpoints, PII and password hashes in responses, crashes and SQL errors on fuzzed input, slow routes; auth matrix (IDOR, admin routes, forged tokens, disabled users, sign-in rate limits)",
  needsTarget: true,
  run: runApi,
};
