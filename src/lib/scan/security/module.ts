import { fingerprint } from "@/lib/mask";
import { scrubSecrets } from "@/lib/prompts";
import { maskPII } from "@/lib/live/http";
import type { LiveResponse } from "@/lib/live/http";
import { discoverEndpoints } from "@/lib/live/routes";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";

/**
 * Security strength (ARD: attack-style tests, verified hosts only). Active but
 * non-destructive probes a penetration tester runs first, plus a hardening
 * grade. Everything here reads or sends throwaway input through the verified
 * origin only; it never writes real data and the credential probe is skipped on
 * production. Overlapping API/auth checks (CORS, SQLi, IDOR, tokens, sign-in
 * rate limiting) live in the api module; this module grades the rest.
 */

type Verdict = "pass" | "warn" | "fail" | "skip";
interface Check { name: string; verdict: Verdict; detail: string }
interface Category { key: string; label: string; checks: Check[] }

const PASSWD = /root:.*:0:0:|\[boot loader\]|\[fonts\]|; for 16-bit app support/i;
const SENSITIVE: { path: string; sig: RegExp; sev: Severity; what: string }[] = [
  { path: "/.env", sig: /^[A-Z0-9_]+=/m, sev: "critical", what: "environment file with secrets" },
  { path: "/.git/HEAD", sig: /^ref:\s+refs\//m, sev: "critical", what: "Git repository" },
  { path: "/.git/config", sig: /\[core\]|\[remote /, sev: "critical", what: "Git config" },
  { path: "/.aws/credentials", sig: /aws_access_key_id/i, sev: "critical", what: "AWS credentials" },
  { path: "/config.json", sig: /["'](password|secret|apiKey|api_key|token)["']\s*:/i, sev: "high", what: "config with secrets" },
  { path: "/.npmrc", sig: /_authToken=/, sev: "high", what: "npm auth token" },
  { path: "/backup.sql", sig: /(INSERT INTO|CREATE TABLE)/i, sev: "high", what: "database backup" },
  { path: "/.DS_Store", sig: /Bud1|\x00\x00\x00/, sev: "low", what: "macOS directory listing" },
];
const REDIRECT_PARAMS = ["next", "redirect", "redirect_uri", "redirect_url", "url", "return", "returnTo", "return_to", "continue", "dest", "destination", "goto", "to"];
const EVIL = "https://evil.testpilot.invalid/x";
const WEAK_CREDS: [string, string][] = [["admin", "admin"], ["admin", "password"], ["admin", "admin123"], ["administrator", "password"], ["root", "root"], ["test", "test"], ["user", "user"]];

const setCookies = (r: LiveResponse): string[] => {
  const h = r.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const one = r.headers.get("set-cookie");
  return one ? [one] : [];
};
const hasSession = (cookies: string[]) => cookies.some((c) => /(^|; )?(sid|sess|session|connect\.sid|auth|token|jwt|__session)/i.test(c.split("=")[0]?.trim() ?? c));

export async function runSecurity(ctx: ModuleContext): Promise<RawFinding[]> {
  const t = ctx.target!;
  const http = t.http;
  const findings: RawFinding[] = [];
  const cats: Category[] = [];
  const cat = (key: string, label: string) => {
    const c: Category = { key, label, checks: [] };
    cats.push(c);
    return (name: string, verdict: Verdict, detail: string) => c.checks.push({ name, verdict, detail });
  };
  const add = (ruleId: string, severity: Severity, title: string, path: string, evidence: string, why: string, fix: string, key = "") =>
    findings.push({
      module: "security", ruleId, severity, title, file: path, line: null, commit: null, inHistoryOnly: false,
      evidence: maskPII(scrubSecrets(evidence)).slice(0, 400),
      fingerprint: fingerprint("security", ruleId, path, key), meta: { why, fix },
    });

  // ---- Transport ----
  ctx.stage("Transport and TLS");
  const home = await http.request(t.url);
  if (home.error) throw new Error(`Target did not respond: ${home.error}`);
  const tr = cat("transport", "Transport & TLS");
  const isHttps = new URL(t.url).protocol === "https:";
  const host = new URL(t.url).hostname.toLowerCase();
  const local = host === "localhost" || host === "::1" || host === "[::1]" || host.startsWith("127.") || host.endsWith(".localhost") || host.endsWith(".test");
  if (isHttps) tr("HTTPS", "pass", "Served over HTTPS.");
  else if (local) tr("HTTPS", "skip", "Local dev host served over HTTP (fine for localhost).");
  else { tr("HTTPS", "fail", "Served over plain HTTP."); add("no-https", "high", "Site served over plain HTTP", "/", `${t.url} is not HTTPS`, "Traffic, cookies and logins can be read or changed on the network.", "Serve the whole site over HTTPS and redirect HTTP to HTTPS."); }
  const hsts = home.headers.get("strict-transport-security");
  const maxAge = hsts && /max-age=(\d+)/.exec(hsts)?.[1];
  if (!isHttps) tr("HSTS", "skip", "Not applicable without HTTPS.");
  else if (!hsts) { tr("HSTS", "warn", "No Strict-Transport-Security header."); add("no-hsts", "medium", "No HSTS header", "/", "No Strict-Transport-Security header on the home page", "Browsers may still connect over HTTP first, which can be hijacked.", "Send Strict-Transport-Security: max-age=31536000; includeSubDomains (add preload once you are sure)."); }
  else if (maxAge && Number(maxAge) < 15552000) { tr("HSTS", "warn", `max-age=${maxAge} is short.`); }
  else tr("HSTS", "pass", hsts);

  // ---- Security headers ----
  ctx.stage("Security headers");
  const hd = cat("headers", "Security headers");
  const H = home.headers;
  const csp = H.get("content-security-policy");
  if (!csp) { hd("Content-Security-Policy", "warn", "Missing."); add("no-csp", "medium", "No Content-Security-Policy", "/", "No Content-Security-Policy header", "A strong CSP is the main defence that stops injected scripts from running (XSS).", "Add a Content-Security-Policy; start in report-only mode, then enforce (avoid unsafe-inline)."); }
  else { hd("Content-Security-Policy", /unsafe-inline|unsafe-eval|\*/.test(csp) ? "warn" : "pass", csp.slice(0, 160)); if (/unsafe-inline|unsafe-eval/.test(csp)) add("weak-csp", "low", "Content-Security-Policy allows unsafe-inline/eval", "/", csp.slice(0, 200), "unsafe-inline / unsafe-eval let injected scripts run, weakening the CSP.", "Remove unsafe-inline and unsafe-eval; use nonces or hashes for inline scripts."); }
  const xfo = H.get("x-frame-options");
  const frameAncestors = csp && /frame-ancestors/i.test(csp);
  if (!xfo && !frameAncestors) { hd("Clickjacking (X-Frame-Options / frame-ancestors)", "fail", "Neither set — page can be framed."); add("clickjacking", "medium", "Page can be embedded in a frame (clickjacking)", "/", "No X-Frame-Options and no CSP frame-ancestors", "An attacker can frame your pages and trick users into clicking hidden controls.", "Send X-Frame-Options: DENY (or SAMEORIGIN) and a CSP frame-ancestors directive."); }
  else hd("Clickjacking (X-Frame-Options / frame-ancestors)", "pass", xfo ?? "frame-ancestors in CSP");
  const nosniff = H.get("x-content-type-options");
  if (nosniff?.toLowerCase() === "nosniff") hd("X-Content-Type-Options", "pass", "nosniff");
  else { hd("X-Content-Type-Options", "warn", "Not set to nosniff."); add("no-nosniff", "low", "Missing X-Content-Type-Options: nosniff", "/", "No X-Content-Type-Options header", "Browsers may guess content types, which can turn an upload into runnable script.", "Send X-Content-Type-Options: nosniff."); }
  hd("Referrer-Policy", H.get("referrer-policy") ? "pass" : "warn", H.get("referrer-policy") ?? "Not set.");
  hd("Permissions-Policy", H.get("permissions-policy") ? "pass" : "warn", H.get("permissions-policy") ?? "Not set.");
  const banner = [H.get("server"), H.get("x-powered-by")].filter(Boolean).join(", ");
  if (/\d/.test(banner)) { hd("Version banner", "warn", banner); add("version-banner", "low", "Server reveals software versions", "/", banner, "Version numbers tell attackers exactly which known exploits to try.", "Remove or generalise the Server and X-Powered-By headers."); }
  else hd("Version banner", "pass", banner || "No version headers.");

  // ---- Cookies ----
  ctx.stage("Cookie flags");
  const ck = cat("cookies", "Cookie flags");
  const cookies = setCookies(home);
  if (!cookies.length) ck("Cookies", "skip", "No cookies set on the home page.");
  for (const c of cookies) {
    const name = c.split("=")[0];
    const flags: string[] = [];
    if (!/;\s*secure/i.test(c) && isHttps) flags.push("not Secure");
    if (!/;\s*httponly/i.test(c)) flags.push("not HttpOnly");
    if (!/;\s*samesite/i.test(c)) flags.push("no SameSite");
    const session = hasSession([c]);
    if (flags.length) {
      ck(name, session ? "fail" : "warn", flags.join(", "));
      if (session) add("insecure-session-cookie", "high", "Session cookie is missing security flags", "/", `Set-Cookie ${name}: ${flags.join(", ")}`, "A session cookie without HttpOnly can be stolen by injected scripts; without Secure it can leak over HTTP; without SameSite it enables CSRF.", "Set Secure, HttpOnly and SameSite=Lax (or Strict) on session cookies.", name);
    } else ck(name, "pass", "Secure, HttpOnly, SameSite set.");
  }

  // ---- Exposed files ----
  ctx.stage("Exposed files and directories");
  const ex = cat("exposed", "Exposed files");
  let exposed = 0;
  for (const s of SENSITIVE) {
    const r = await http.request(s.path).catch(() => null);
    if (r && !r.error && r.status === 200 && s.sig.test(r.text)) {
      exposed++;
      add("exposed-sensitive-file", s.sev, `${s.what[0].toUpperCase()}${s.what.slice(1)} is downloadable`, s.path, `GET ${s.path} -> HTTP 200 (${s.what})`, "Anyone on the internet can download this file and read its contents.", `Block ${s.path} at the server/CDN and remove it from the web root.`, s.path);
    }
  }
  ex("Sensitive paths", exposed ? "fail" : "pass", exposed ? `${exposed} of ${SENSITIVE.length} downloadable.` : `Checked ${SENSITIVE.length} common paths; none served.`);

  // ---- Endpoints for traversal and redirect probes ----
  const endpoints = (await discoverEndpoints(ctx.files, ctx.read, http)).slice(0, 25);
  const COMMON = ["/go", "/redirect", "/out", "/link", "/url", "/login", "/download", "/file"];
  const getPaths = [...new Set([t.url, ...endpoints.filter((e) => e.method === "GET" && !e.dynamic).map((e) => e.path), ...COMMON])].slice(0, 16);

  // ---- Path traversal ----
  ctx.stage("Path traversal");
  const pt = cat("traversal", "Path traversal");
  const travPayloads = ["../../../../etc/passwd", "..%2f..%2f..%2f..%2fetc%2fpasswd", "../../../../windows/win.ini", "....//....//....//etc/passwd"];
  let travHit = false;
  outer: for (const base of getPaths) {
    for (const p of travPayloads) {
      const url = base.includes("?") ? `${base}&file=${p}` : `${base}?file=${p}`;
      const r = await http.request(url).catch(() => null);
      if (r && !r.error && r.status === 200 && PASSWD.test(r.text)) {
        travHit = true;
        add("path-traversal", "critical", "Path traversal returns server files", base, `${url} returned a system file`, "An attacker can read any file the server can, including config and secrets.", "Never build file paths from user input; use an allow-list of file ids and resolve within a fixed directory.", base);
        break outer;
      }
    }
  }
  pt("File parameter traversal", travHit ? "fail" : "pass", travHit ? "A traversal payload returned a system file." : `Tried ${travPayloads.length} payloads on ${getPaths.length} path(s); none leaked files.`);

  // ---- Open redirect ----
  ctx.stage("Open redirect");
  const rd = cat("redirects", "Open redirect");
  let redirectHit = false;
  outer2: for (const base of getPaths) {
    for (const param of REDIRECT_PARAMS) {
      const url = base.includes("?") ? `${base}&${param}=${encodeURIComponent(EVIL)}` : `${base}?${param}=${encodeURIComponent(EVIL)}`;
      const r = await http.request(url).catch(() => null);
      if (!r || r.error) continue;
      const loc = r.headers.get("location");
      if (r.status >= 300 && r.status < 400 && loc && /evil\.testpilot\.invalid/.test(loc)) {
        redirectHit = true;
        add("open-redirect", "medium", "Open redirect sends users to any site", base, `${base}?${param}=… -> Location: ${loc}`, "Attackers use your trusted domain to redirect users to phishing pages.", "Allow redirects only to a fixed list of internal paths; reject absolute URLs to other hosts.", param);
        break outer2;
      }
    }
  }
  rd("Redirect parameters", redirectHit ? "fail" : "pass", redirectHit ? "A redirect parameter sent users off-site." : `Tried ${REDIRECT_PARAMS.length} parameters; none redirected off-site.`);

  // ---- Weak / default credentials ----
  ctx.stage("Default credentials");
  const cr = cat("credentials", "Default credentials");
  if (t.isProduction) cr("Default credentials", "skip", "Skipped on production (never guesses passwords against a live site).");
  else {
    const logins = endpoints.filter((e) => e.method === "POST" && /(login|signin|sign-in|session|auth)(\/|$)/i.test(e.path)).slice(0, 1);
    if (!logins.length) cr("Default credentials", "skip", "No login endpoint found to test.");
    else {
      const e = logins[0];
      const send = (u: string, p: string) => http.request(e.path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: u.includes("@") ? u : `${u}@testpilot.test`, username: u, user: u, password: p }) }).catch(() => null);
      const bad = await send(`nobody-${ctx.seed}`, `wrong-${ctx.seed}`);
      const badSig = bad && !bad.error ? { ok: bad.status < 400, cookie: hasSession(setCookies(bad)) } : null;
      let weak = false;
      if (badSig && !badSig.cookie) {
        for (const [u, p] of WEAK_CREDS) {
          const r = await send(u, p);
          if (!r || r.error) continue;
          const gotSession = hasSession(setCookies(r));
          if (gotSession || (r.status < 400 && !badSig.ok && r.status !== bad!.status)) {
            weak = true;
            add("default-credentials", "critical", "A default/weak login works", `POST ${e.pattern}`, `Login "${u}" with a common password succeeded where a random login failed -> HTTP ${r.status}`, "Anyone can sign in with a well-known default account and take over the app.", "Remove default/seeded accounts, require a strong password at first login, and lock accounts after repeated failures.", u);
            break;
          }
        }
      }
      cr("Default credentials", weak ? "fail" : badSig ? "pass" : "skip", weak ? "A common login succeeded." : badSig ? `Tried ${WEAK_CREDS.length} common logins; none worked.` : "Login endpoint did not respond to the baseline attempt.");
    }
  }

  // ---- Grade ----
  const weight: Record<Severity, number> = { critical: 40, high: 15, medium: 7, low: 2 };
  let lost = 0;
  for (const f of findings) lost += weight[f.severity];
  const pct = Math.max(0, 100 - lost);
  const grade = pct >= 90 ? "A" : pct >= 80 ? "B" : pct >= 70 ? "C" : pct >= 60 ? "D" : pct >= 40 ? "E" : "F";
  const fails = findings.length;
  ctx.summary(`Security strength: grade ${grade}. ${fails === 0 ? "No weaknesses found in the attack-style probes." : `${fails} weakness${fails === 1 ? "" : "es"} found across ${cats.length} categories.`}${t.unverifiedOk ? " (Mode B: ran against an unverified host.)" : ""}`);
  ctx.report({ grade, pct, unverified: !!t.unverifiedOk, categories: cats });
  return findings;
}

export const securityModule: ScanModule = {
  id: "security",
  name: "Security strength",
  description: "Attack-style probes against a verified host: exposed secrets and .git/.env, security headers and cookie flags, HTTPS/HSTS, path traversal, open redirect and default-credential checks, with an A–F hardening grade.",
  needsTarget: true,
  defaultOn: false,
  run: runSecurity,
};
