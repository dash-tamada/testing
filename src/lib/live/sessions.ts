import type { Credential } from "@/lib/targets";
import type { LiveTarget } from "@/lib/scan/types";
import { findLoginUrl, launch, LOGIN_PATHS, targetContext, tryLogin } from "@/lib/live/browser";

/**
 * Logged-in HTTP sessions for API and load tests. Header logins are used as they
 * are; form logins sign in once in a real browser and keep the target's cookies.
 * Session values live only in memory for this scan and never go into findings.
 */
export interface LiveSession {
  label: string;
  role: Credential["role"];
  kind: "header" | "cookie";
  headers: Record<string, string>;
  /** For tamper tests: how to rebuild headers with a changed secret. */
  tamper(): Record<string, string>[];
}

const b64url = (s: string) => Buffer.from(s).toString("base64url");

/** Variants of a JWT that a correct server must reject: bad signature, alg "none", expired. */
export function jwtVariants(token: string): string[] {
  const parts = token.split(".");
  if (parts.length !== 3) return [];
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return [];
  }
  const sig = parts[2];
  const flipped = sig.slice(0, -2) + (sig.slice(-2) === "AA" ? "BB" : "AA");
  return [
    `${parts[0]}.${parts[1]}.${flipped}`,
    `${b64url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${parts[1]}.`,
    `${parts[0]}.${b64url(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) - 3600 }))}.${sig}`,
  ];
}

function headerSession(c: Extract<Credential, { kind: "header" }>): LiveSession {
  return {
    label: c.label,
    role: c.role,
    kind: "header",
    headers: { [c.name]: c.value },
    tamper() {
      const m = /^(Bearer\s+)?(.+)$/i.exec(c.value)!;
      const jwts = jwtVariants(m[2]).map((v) => ({ [c.name]: `${m[1] ?? ""}${v}` }));
      return jwts.length ? jwts : [{ [c.name]: c.value.slice(0, -2) + (c.value.endsWith("x") ? "yz" : "xz") }];
    },
  };
}

const SESSIONISH = /sess|auth|token|sid|jwt|login|user/i;

function cookieSession(label: string, role: Credential["role"], cookies: { name: string; value: string }[]): LiveSession {
  const header = (list: { name: string; value: string }[]) => ({ Cookie: list.map((c) => `${c.name}=${c.value}`).join("; ") });
  return {
    label,
    role,
    kind: "cookie",
    headers: header(cookies),
    tamper() {
      return cookies
        .filter((c) => SESSIONISH.test(c.name))
        .map((c) => header(cookies.map((x) => (x === c ? { name: x.name, value: x.value.slice(0, -1) + (x.value.endsWith("x") ? "y" : "x") } : x))));
    },
  };
}

/** Sessions for every usable test login. Form logins that fail are left out (E2E reports them). */
export async function openSessions(t: LiveTarget, opts: { roles?: Credential["role"][] } = {}): Promise<LiveSession[]> {
  const creds = t.credentials.filter((c) => !opts.roles || opts.roles.includes(c.role));
  const out: LiveSession[] = creds.flatMap((c) => (c.kind === "header" ? [headerSession(c)] : []));
  const forms = creds.filter((c): c is Extract<Credential, { kind: "form" }> => c.kind === "form");
  if (!forms.length) return out.sort((a, b) => creds.findIndex((c) => c.label === a.label) - creds.findIndex((c) => c.label === b.label));
  const browser = await launch(t);
  try {
    const probe = await targetContext(browser, t);
    const loginUrl = (await findLoginUrl(probe, t, []).catch(() => null)) ?? new URL(LOGIN_PATHS[0], t.origin).href;
    await probe.close();
    for (const c of forms) {
      const ctx = await targetContext(browser, t);
      try {
        const page = await ctx.newPage();
        const r = await tryLogin(page, loginUrl, c);
        if (!r.ok) continue;
        const cookies = (await ctx.cookies(t.origin)).map(({ name, value }) => ({ name, value }));
        if (cookies.length) out.push(cookieSession(c.label, c.role, cookies));
      } catch {
        /* login page broke: E2E reports it */
      } finally {
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  // Keep the order the logins were added in (the first two users are the IDOR pair).
  return out.sort((a, b) => creds.findIndex((c) => c.label === a.label) - creds.findIndex((c) => c.label === b.label));
}
