import crypto from "node:crypto";
import { cookies } from "next/headers";
import { audit, db } from "@/lib/db";
import { open, seal } from "@/lib/vault";
import { authEnabled, SESSION_COOKIE, verifySession, type Role, type Session } from "./session";
import { burnPasswordCheck, checkPassword, hashPassword } from "./team";

export interface UserRow {
  id: number;
  github_id: number | null;
  login: string;
  name: string | null;
  role: Role;
  totp_enc: string | null;
  totp_enabled: number;
  last_login_at: string | null;
  created_at: string;
  pass_hash: string | null;
}

const plain = (r: unknown) => (r ? ({ ...(r as object) } as UserRow) : null);

export function listUsers(): UserRow[] {
  return (db().prepare("SELECT * FROM users ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'dev' THEN 1 ELSE 2 END, login").all() as unknown[]).map((r) => plain(r)!);
}

export const userById = (id: number) => plain(db().prepare("SELECT * FROM users WHERE id = ?").get(id));
const userByLogin = (login: string) => plain(db().prepare("SELECT * FROM users WHERE lower(login) = lower(?)").get(login));

/**
 * After GitHub OAuth: the first person to sign in becomes the owner; anyone
 * else must have been added by an owner first (invite by GitHub login).
 */
export function signInGithub(gh: { id: number; login: string; name: string | null }): UserRow | null {
  const d = db();
  const byId = plain(d.prepare("SELECT * FROM users WHERE github_id = ?").get(gh.id));
  let u = byId ?? userByLogin(gh.login);
  if (!u) {
    const count = (d.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n;
    if (count > 0) {
      audit("auth.denied", { login: gh.login });
      return null;
    }
    d.prepare("INSERT INTO users (github_id, login, name, role) VALUES (?, ?, ?, 'owner')").run(gh.id, gh.login, gh.name);
    u = userByLogin(gh.login)!;
    audit("user.first_owner", { login: gh.login });
  } else if (u.github_id && u.github_id !== gh.id) {
    // A renamed GitHub account now uses an invited login: refuse rather than hand over the seat.
    audit("auth.denied", { login: gh.login, reason: "github id mismatch" });
    return null;
  }
  d.prepare("UPDATE users SET github_id = ?, login = ?, name = ?, last_login_at = datetime('now') WHERE id = ?").run(gh.id, gh.login, gh.name, u.id);
  audit("auth.login", { login: gh.login, role: u.role });
  return userById(u.id);
}

export function inviteUser(login: string, role: Role) {
  if (userByLogin(login)) throw new Error("That GitHub login is already a member.");
  db().prepare("INSERT INTO users (login, role) VALUES (?, ?)").run(login.trim(), role);
  audit("user.invite", { login, role });
}

export function setRole(id: number, role: Role) {
  const owners = (db().prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get() as { n: number }).n;
  const u = userById(id);
  if (!u) throw new Error("Unknown user");
  if (u.role === "owner" && role !== "owner" && owners <= 1) throw new Error("Keep at least one owner.");
  db().prepare("UPDATE users SET role = ? WHERE id = ?").run(role, id);
  audit("user.role", { login: u.login, role });
}

export function removeUser(id: number) {
  const u = userById(id);
  if (!u) return;
  const owners = (db().prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner'").get() as { n: number }).n;
  if (u.role === "owner" && owners <= 1) throw new Error("Keep at least one owner.");
  db().prepare("DELETE FROM users WHERE id = ?").run(id);
  audit("user.remove", { login: u.login });
}

export function totpSecretFor(u: UserRow): string | null {
  return u.totp_enc ? open<string>(u.totp_enc) : null;
}

export function storePendingTotp(id: number, secret: string) {
  db().prepare("UPDATE users SET totp_enc = ?, totp_enabled = 0 WHERE id = ?").run(seal(secret), id);
}

export function enableTotp(id: number) {
  db().prepare("UPDATE users SET totp_enabled = 1 WHERE id = ?").run(id);
  audit("user.2fa_enabled", { id });
}

/** The signed-in session in a server component or route; null in local single-user mode. */
export async function currentSession(): Promise<Session | null> {
  if (!authEnabled()) return null;
  return verifySession((await cookies()).get(SESSION_COOKIE)?.value);
}

// ---------- join codes and password accounts ----------

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
export const JOIN_CODE_DAYS = 7;
const codeHash = (c: string) => crypto.createHash("sha256").update(normalizeCode(c)).digest("hex");
export const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^TP/, "");

function newCode(): string {
  const b = crypto.randomBytes(10);
  let s = "";
  for (const x of b) s += ALPHABET[x % 32];
  return `TP-${s.slice(0, 5)}-${s.slice(5, 10)}`;
}

export interface JoinCode {
  id: number;
  code: string;
  role: "dev" | "viewer";
  created_by: string | null;
  created_at: string;
  expires_at: string;
  used_by: string | null;
  used_at: string | null;
  revoked_at: string | null;
  state: "open" | "used" | "expired" | "revoked";
}

/** Make `n` single-use join codes (sealed in the DB so owners can copy them again). */
export function createJoinCodes(n: number, role: "dev" | "viewer", by: string | null): string[] {
  const codes: string[] = [];
  const ins = db().prepare(`INSERT INTO join_codes (code_hash, code_enc, role, created_by, expires_at) VALUES (?, ?, ?, ?, datetime('now', ?))`);
  for (let i = 0; i < Math.min(Math.max(n, 1), 20); i++) {
    const c = newCode();
    ins.run(codeHash(c), seal(c), role, by, `+${JOIN_CODE_DAYS} days`);
    codes.push(c);
  }
  audit("team.codes_created", { n: codes.length, role, by });
  return codes;
}

export function listJoinCodes(): JoinCode[] {
  const rows = db().prepare("SELECT *, expires_at < datetime('now') AS expired FROM join_codes ORDER BY id DESC LIMIT 100").all() as unknown as (Omit<JoinCode, "code" | "state"> & { code_enc: string; expired: number })[];
  return rows.map((r) => ({
    id: r.id,
    code: open<string>(r.code_enc),
    role: r.role,
    created_by: r.created_by,
    created_at: r.created_at,
    expires_at: r.expires_at,
    used_by: r.used_by,
    used_at: r.used_at,
    revoked_at: r.revoked_at,
    state: r.revoked_at ? "revoked" : r.used_at ? "used" : r.expired ? "expired" : "open",
  }));
}

export function revokeJoinCode(id: number, by: string | null) {
  db().prepare("UPDATE join_codes SET revoked_at = datetime('now') WHERE id = ? AND used_at IS NULL").run(id);
  audit("team.code_revoked", { id, by });
}

export const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,38}$/;

/** First owner of a join-code team (from the PC TestPilot runs on). */
export function createOwner(login: string, name: string | null, password: string): UserRow {
  const d = db();
  if (userByLogin(login)) throw new Error("That username is taken.");
  d.prepare("INSERT INTO users (login, name, role, pass_hash, last_login_at) VALUES (?, ?, 'owner', ?, datetime('now'))").run(login, name, hashPassword(password));
  audit("user.first_owner", { login, via: "codes" });
  return userByLogin(login)!;
}

/** Redeem a join code: creates the account with the code's role. The code is then used up. */
export function redeemJoinCode(code: string, login: string, name: string | null, password: string): UserRow {
  const d = db();
  const row = d.prepare("SELECT id, role FROM join_codes WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > datetime('now')").get(codeHash(code)) as
    | { id: number; role: Role }
    | undefined;
  if (!row) throw new Error("That join code is not valid. It may be used, expired or revoked.");
  if (userByLogin(login)) throw new Error("That username is taken. Pick another.");
  d.exec("BEGIN");
  try {
    const claimed = d.prepare("UPDATE join_codes SET used_by = ?, used_at = datetime('now') WHERE id = ? AND used_at IS NULL").run(login, row.id);
    if (claimed.changes !== 1) throw new Error("That join code was just used.");
    d.prepare("INSERT INTO users (login, name, role, pass_hash, last_login_at) VALUES (?, ?, ?, ?, datetime('now'))").run(login, name, row.role, hashPassword(password));
    d.exec("COMMIT");
  } catch (e) {
    d.exec("ROLLBACK");
    throw e;
  }
  audit("user.joined", { login, role: row.role, codeId: row.id });
  return userByLogin(login)!;
}

/** Username + password sign-in for join-code accounts. */
export function signInPassword(login: string, password: string): UserRow | null {
  const u = userByLogin(login);
  if (!u?.pass_hash) {
    burnPasswordCheck(password);
    audit("auth.denied", { login, via: "password" });
    return null;
  }
  if (!checkPassword(password, u.pass_hash)) {
    audit("auth.denied", { login, via: "password" });
    return null;
  }
  db().prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(u.id);
  audit("auth.login", { login: u.login, role: u.role, via: "password" });
  return userById(u.id);
}
