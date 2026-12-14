import { NextResponse, type NextRequest } from "next/server";
import { allowed, authEnabled, SESSION_COOKIE, verifySession } from "@/lib/auth/session";

/**
 * 1. Blocks cross-site writes to the API (a web page you visit could otherwise
 *    POST to 127.0.0.1). The GitHub webhook is exempt; it is HMAC-verified instead.
 * 2. When GitHub sign-in is configured: requires a session, 2FA for owners, and
 *    the role's permission for API calls. Without it, TestPilot runs in local
 *    single-user mode (bound to 127.0.0.1).
 */
// The pre-push hook is not a browser: it authenticates with its per-repo gate token instead.
const GATE_HOOK = /^\/api\/push-gate(\/\d+)?$/;
const PUBLIC = [/^\/login(\/|$)/, /^\/api\/auth\//, /^\/share\//, /^\/api\/github\/webhook$/, GATE_HOOK];
const MFA_PATHS = [/^\/login\/2fa/, /^\/api\/auth\/(2fa|logout)/];

/**
 * Redirect to a path on the host the browser used. Next resolves redirect URLs
 * against its own hostname (localhost), and sign-in cookies are per host, so
 * send a relative refresh instead. `to` is always one of our fixed paths.
 */
function stayOnHost(to: string) {
  return new NextResponse(`<!doctype html><meta http-equiv="refresh" content="0;url=${to}"><a href="${to}">Continue</a>`, {
    status: 401,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", Refresh: `0;url=${to}` },
  });
}

export async function middleware(req: NextRequest) {
  const path = req.nextUrl.pathname;
  const isApi = path.startsWith("/api/");
  const write = !(req.method === "GET" || req.method === "HEAD");
  if (isApi && write && path !== "/api/github/webhook" && !GATE_HOOK.test(path)) {
    const origin = req.headers.get("origin");
    if (!origin || new URL(origin).host !== req.headers.get("host")) {
      return NextResponse.json({ error: "cross-origin request blocked" }, { status: 403 });
    }
  }
  if (!authEnabled() || PUBLIC.some((r) => r.test(path)) && !path.startsWith("/login/2fa")) return NextResponse.next();

  const s = await verifySession(req.cookies.get(SESSION_COOKIE)?.value);
  const deny = (status: number, error: string, to = "/login") =>
    isApi ? NextResponse.json({ error }, { status }) : stayOnHost(to);
  if (!s) return deny(401, "Sign in required");
  if (!s.mfa && !MFA_PATHS.some((r) => r.test(path))) return deny(401, "Two-factor code required", "/login/2fa");
  if (isApi && !allowed(s.role, req.method, path)) return NextResponse.json({ error: `Your role (${s.role}) cannot do this` }, { status: 403 });
  const headers = new Headers(req.headers);
  headers.set("x-testpilot-user", s.login);
  return NextResponse.next({ request: { headers } });
}

// Node runtime: the middleware reads data/team.json (join-code sign-in) from disk.
export const config = { matcher: ["/((?!_next/|favicon.ico).*)"], runtime: "nodejs" };
