import crypto from "node:crypto";
import dns from "node:dns/promises";
import { audit, db, type CredentialRow, type TargetRow } from "@/lib/db";
import { open, seal } from "@/lib/vault";

export const VERIFY_PATH = "/.well-known/testpilot-verification.txt";

export type Credential =
  | { id: number; label: string; role: CredentialRow["role"]; kind: "form"; username: string; password: string }
  | { id: number; label: string; role: CredentialRow["role"]; kind: "header"; name: string; value: string };

/** http(s) only, no userinfo, no query or fragment. Returns the normalised URL (no trailing slash). */
export function normalizeTargetUrl(input: string): string {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new Error("Not a valid URL");
  }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("Only http and https URLs can be tested");
  if (u.username || u.password) throw new Error("Put logins in Test logins, not in the URL");
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** Your own machine: always counts as verified. */
export function isLocalHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.endsWith(".localhost");
}

export function getTarget(repoId: number): TargetRow | null {
  const r = db().prepare("SELECT * FROM targets WHERE repo_id = ?").get(repoId);
  return r ? ({ ...(r as object) } as TargetRow) : null;
}

export interface TargetOptions {
  isProduction: boolean;
  allowLoad: boolean;
  loadProfile?: string;
  loadPeak?: number;
  volumeRows?: number;
  browsers?: string[];
}

export function saveTarget(repoId: number, url: string, opts: TargetOptions): TargetRow {
  const norm = normalizeTargetUrl(url);
  const existing = getTarget(repoId);
  if (existing && existing.url === norm) {
    db().prepare("UPDATE targets SET is_production = ?, allow_load = ? WHERE id = ?").run(opts.isProduction ? 1 : 0, opts.allowLoad ? 1 : 0, existing.id);
  } else if (existing) {
    // A new host must be verified again; old test logins were for the old host.
    db().prepare("DELETE FROM test_credentials WHERE target_id = ?").run(existing.id);
    db()
      .prepare("UPDATE targets SET url = ?, token = ?, verified_at = NULL, verify_method = NULL, is_production = ?, allow_load = ? WHERE id = ?")
      .run(norm, newToken(), opts.isProduction ? 1 : 0, opts.allowLoad ? 1 : 0, existing.id);
  } else {
    db()
      .prepare("INSERT INTO targets (repo_id, url, token, is_production, allow_load) VALUES (?, ?, ?, ?, ?)")
      .run(repoId, norm, newToken(), opts.isProduction ? 1 : 0, opts.allowLoad ? 1 : 0);
  }
  db()
    .prepare("UPDATE targets SET load_profile = ?, load_peak = ?, volume_rows = ?, browsers = ? WHERE repo_id = ?")
    .run(opts.loadProfile ?? "stress", opts.loadPeak ?? 20, opts.volumeRows ?? 0, (opts.browsers ?? ["chromium"]).join(","), repoId);
  audit("target.save", { repoId, url: norm, ...opts });
  return getTarget(repoId)!;
}

function newToken() {
  return `tp-${crypto.randomBytes(16).toString("hex")}`;
}

/**
 * Ownership check (ARD: DNS TXT or file token). Localhost passes. Otherwise either
 *   - GET {origin}/.well-known/testpilot-verification.txt contains the token, or
 *   - a TXT record "testpilot-verification=<token>" on the host or on _testpilot.<host>.
 */
export async function verifyOwnership(t: Pick<TargetRow, "url" | "token">): Promise<{ ok: boolean; method?: string; detail: string }> {
  const u = new URL(t.url);
  if (isLocalHost(u.hostname)) return { ok: true, method: "localhost", detail: "Local address on this machine" };
  const tried: string[] = [];
  try {
    const res = await fetch(`${u.origin}${VERIFY_PATH}`, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const body = res.ok ? (await res.text()).slice(0, 1000) : "";
    if (body.includes(t.token)) return { ok: true, method: "file", detail: `Token found at ${VERIFY_PATH}` };
    tried.push(`${VERIFY_PATH}: HTTP ${res.status}${res.ok ? ", token not in file" : ""}`);
  } catch (e) {
    tried.push(`${VERIFY_PATH}: ${e instanceof Error ? e.message : e}`);
  }
  for (const host of [u.hostname, `_testpilot.${u.hostname}`]) {
    try {
      const recs = (await dns.resolveTxt(host)).map((r) => r.join(""));
      if (recs.includes(`testpilot-verification=${t.token}`)) return { ok: true, method: "dns", detail: `TXT record on ${host}` };
      tried.push(`TXT ${host}: no matching record`);
    } catch {
      tried.push(`TXT ${host}: no records`);
    }
  }
  return { ok: false, detail: tried.join("; ") };
}

export async function verifyAndStore(repoId: number) {
  const t = getTarget(repoId);
  if (!t) throw new Error("No target URL set");
  const r = await verifyOwnership(t);
  db()
    .prepare("UPDATE targets SET verified_at = CASE WHEN ? THEN datetime('now') ELSE NULL END, verify_method = ? WHERE id = ?")
    .run(r.ok ? 1 : 0, r.method ?? null, t.id);
  audit("target.verify", { repoId, url: t.url, ok: r.ok, method: r.method });
  return r;
}

function hintFor(c: { kind: "form"; username: string } | { kind: "header"; name: string; value: string }) {
  if (c.kind === "form") {
    const [name, domain] = c.username.split("@");
    return `${domain ? `${name.slice(0, 2)}…@${domain}` : `${c.username.slice(0, 2)}…`} / ••••`;
  }
  return `${c.name}: ${c.value.length > 10 ? `${c.value.slice(0, 3)}…${c.value.slice(-2)}` : "••••"}`;
}

export function addCredential(
  targetId: number,
  input: { label: string; role: CredentialRow["role"] } & ({ kind: "form"; username: string; password: string } | { kind: "header"; name: string; value: string }),
) {
  const secret = input.kind === "form" ? { username: input.username, password: input.password } : { name: input.name, value: input.value };
  db()
    .prepare("INSERT INTO test_credentials (target_id, label, role, kind, secret_enc, hint) VALUES (?, ?, ?, ?, ?, ?)")
    .run(targetId, input.label, input.role, input.kind, seal(secret), hintFor(input));
  audit("credential.add", { targetId, label: input.label, role: input.role, kind: input.kind });
}

export function listCredentials(targetId: number): Omit<CredentialRow, "secret_enc">[] {
  return (db().prepare("SELECT id, target_id, label, role, kind, hint FROM test_credentials WHERE target_id = ? ORDER BY id").all(targetId) as object[]).map(
    (r) => ({ ...r }) as Omit<CredentialRow, "secret_enc">,
  );
}

export function deleteCredential(id: number) {
  db().prepare("DELETE FROM test_credentials WHERE id = ?").run(id);
  audit("credential.delete", { id });
}

/** Decrypt for the runner only. Never pass the result to findings, logs or Claude. */
export function decryptCredentials(targetId: number): Credential[] {
  const rows = db().prepare("SELECT * FROM test_credentials WHERE target_id = ? ORDER BY id").all(targetId) as unknown as CredentialRow[];
  return rows.map((r) => ({ id: r.id, label: r.label, role: r.role, kind: r.kind, ...open<Record<string, string>>(r.secret_enc) }) as Credential);
}

/** Belt and braces: never let a test-login value reach the DB through an error string. */
export function scrubCreds(text: string, creds: Credential[] = []): string {
  let out = text;
  for (const c of creds) {
    for (const v of c.kind === "form" ? [c.password] : [c.value]) if (v && v.length >= 4) out = out.split(v).join("••••");
  }
  return out;
}
