import { codesEnabled, teamConfig } from "./team";
/**
 * Signed session cookie, verifiable in middleware (Web Crypto only, no DB).
 * Payload: user id, login, role, whether 2FA was passed, expiry. Sessions last
 * 12 hours; a role change takes effect at the next sign-in (owners can force
 * that by bumping TESTPILOT_SESSION_SECRET).
 */

export type Role = "owner" | "dev" | "viewer";
export interface Session {
  uid: number;
  login: string;
  role: Role;
  /** True once an owner has passed TOTP (always true for dev/viewer). */
  mfa: boolean;
  exp: number;
}

export const SESSION_COOKIE = "tp_session";
export const SESSION_HOURS = 12;

/** GitHub OAuth sign-in is configured in the environment. */
export function oauthEnabled(): boolean {
  return Boolean(process.env.GITHUB_OAUTH_CLIENT_ID && process.env.GITHUB_OAUTH_CLIENT_SECRET && process.env.TESTPILOT_SESSION_SECRET);
}

/** Sign-in is on with GitHub OAuth or with join codes; otherwise TestPilot runs in local single-user mode. */
export function authEnabled(): boolean {
  return oauthEnabled() || codesEnabled();
}

const enc = new TextEncoder();
const b64url = (buf: ArrayBuffer | Uint8Array) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (s: string) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

async function key(): Promise<CryptoKey> {
  const secret = process.env.TESTPILOT_SESSION_SECRET || teamConfig()?.secret;
  if (!secret || secret.length < 32) throw new Error("TESTPILOT_SESSION_SECRET must be at least 32 characters");
  return crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signSession(s: Omit<Session, "exp">, hours = SESSION_HOURS): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify({ ...s, exp: Math.floor(Date.now() / 1000) + hours * 3600 })));
  const sig = await crypto.subtle.sign("HMAC", await key(), enc.encode(payload));
  return `${payload}.${b64url(sig)}`;
}

export async function verifySession(token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await key(), fromB64url(sig), enc.encode(payload));
    if (!ok) return null;
    const s = JSON.parse(new TextDecoder().decode(fromB64url(payload))) as Session;
    if (!s.exp || s.exp < Date.now() / 1000) return null;
    if (!["owner", "dev", "viewer"].includes(s.role)) return null;
    return s;
  } catch {
    return null;
  }
}

/**
 * What each role may do through the API. Viewers read only. Devs run scans,
 * copy prompts and change finding status. Owners also manage targets, test
 * logins, automation, notifications, share links and users.
 */
const OWNER_ONLY = [/^\/api\/team/, /^\/api\/whatsapp/, /^\/api\/targets/, /^\/api\/settings/, /^\/api\/users/, /^\/api\/share/, /^\/api\/repos\/\d+\/automation/, /^\/api\/repos$/, /^\/api\/github\/(install|repos|account)/, /^\/api\/repos\/\d+\/gate/, /^\/api\/prompts\/\d+\/pr/];
export function allowed(role: Role, method: string, path: string): boolean {
  if (role === "owner") return true;
  const read = method === "GET" || method === "HEAD";
  // Exports and the CLAUDE.md download are audit-logged reads; viewers may download them.
  if (read) return !/^\/api\/(settings|users|team|whatsapp|targets\/credentials)/.test(path);
  if (role === "viewer") return false;
  return !OWNER_ONLY.some((r) => r.test(path));
}
