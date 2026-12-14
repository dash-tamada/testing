import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Team sign-in without GitHub OAuth: an owner turns it on in Settings and
 * invites people with join codes. The config (on/off, session secret, LAN
 * access) lives in data/team.json next to the database, readable by the
 * middleware (Node runtime) without touching the DB.
 */
export interface TeamConfig {
  enabled: boolean;
  /** Signs session cookies when TESTPILOT_SESSION_SECRET is not set. */
  secret: string;
  /** Listen on all network interfaces (takes effect at the next start). */
  lan: boolean;
}

export const teamFile = () => path.join(path.dirname(path.resolve(process.env.TESTPILOT_DB_PATH ?? "./data/testpilot.db")), "team.json");

let cache: { mtime: number; cfg: TeamConfig | null } | null = null;

export function teamConfig(): TeamConfig | null {
  const f = teamFile();
  let mtime = -1;
  try {
    mtime = fs.statSync(f).mtimeMs;
  } catch {
    mtime = -1;
  }
  if (cache && cache.mtime === mtime) return cache.cfg;
  let cfg: TeamConfig | null = null;
  if (mtime >= 0) {
    try {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (typeof j.secret === "string" && j.secret.length >= 32) cfg = { enabled: !!j.enabled, secret: j.secret, lan: !!j.lan };
    } catch {
      cfg = null;
    }
  }
  cache = { mtime, cfg };
  return cfg;
}

export function writeTeamConfig(patch: Partial<TeamConfig>): TeamConfig {
  const cur = teamConfig() ?? { enabled: false, secret: crypto.randomBytes(48).toString("base64url"), lan: false };
  const next = { ...cur, ...patch };
  const f = teamFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(next, null, 2), { mode: 0o600 });
  cache = null;
  return next;
}

/** Team sign-in with join codes is on. */
export const codesEnabled = () => !!teamConfig()?.enabled;

/** This PC's LAN addresses, for the link teammates open. */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) out.push(a.address);
  }
  return out;
}

// ---------- passwords (scrypt) ----------

export function hashPassword(pw: string): string {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `s1:${salt.toString("base64")}:${h.toString("base64")}`;
}

export function checkPassword(pw: string, stored: string | null): boolean {
  if (!stored) return false;
  const [v, salt, h] = stored.split(":");
  if (v !== "s1" || !salt || !h) return false;
  const want = Buffer.from(h, "base64");
  const got = crypto.scryptSync(pw, Buffer.from(salt, "base64"), want.length, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}

/** A dummy check so a wrong username takes as long as a wrong password. */
export function burnPasswordCheck(pw: string) {
  crypto.scryptSync(pw, "testpilot-dummy-salt", 32, { N: 16384, r: 8, p: 1 });
}

// ---------- simple per-key attempt limiter ----------

const hits = new Map<string, { n: number; until: number }>();
/** True if `key` is over `max` attempts in the window; counts this attempt. */
export function limited(key: string, max = 10, windowMs = 15 * 60_000): boolean {
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.until < now) {
    hits.set(key, { n: 1, until: now + windowMs });
    return false;
  }
  h.n++;
  return h.n > max;
}
