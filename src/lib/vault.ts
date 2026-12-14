import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Test logins are encrypted at rest with AES-256-GCM. The key comes from
 * TESTPILOT_VAULT_KEY (base64, 32 bytes) or a key file created on first use next
 * to the database. Values are decrypted only inside the scan runner.
 */
let cached: Buffer | null = null;

function key(): Buffer {
  if (cached) return cached;
  const env = process.env.TESTPILOT_VAULT_KEY;
  if (env) {
    const k = Buffer.from(env, "base64");
    if (k.length !== 32) throw new Error("TESTPILOT_VAULT_KEY must be 32 bytes, base64-encoded");
    return (cached = k);
  }
  const dbPath = process.env.TESTPILOT_DB_PATH || "data/testpilot.db";
  // In-memory DB (tests): an in-memory key, nothing written to disk.
  if (dbPath === ":memory:") return (cached = crypto.randomBytes(32));
  const file = path.join(path.dirname(path.resolve(dbPath)), "vault.key");
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, crypto.randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  }
  return (cached = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64"));
}

export function seal(value: unknown): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(value), "utf8"), c.final()]);
  return ["v1", iv.toString("base64"), c.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

export function open<T>(sealed: string): T {
  const [v, iv, tag, ct] = sealed.split(":");
  if (v !== "v1") throw new Error("Unknown vault format");
  const d = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
  d.setAuthTag(Buffer.from(tag, "base64"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8")) as T;
}
