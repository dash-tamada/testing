import crypto from "node:crypto";

/** Keep the first 3 and last 4 characters: sk-ant-api03-abc...a91F -> "sk-...a91F". */
export function mask(secret: string): string {
  if (secret.startsWith("-----BEGIN")) return "-----BEGIN ...PRIVATE KEY-----";
  if (secret.length < 12) return "****";
  return `${secret.slice(0, 3)}...${secret.slice(-4)}`;
}

/** Replace every occurrence of the secret in a line with its masked form and trim. */
export function maskLine(line: string, secret: string, max = 160): string {
  let out = line.split(secret).join(mask(secret)).trim();
  if (out.length > max) {
    const at = Math.max(0, out.indexOf(mask(secret)) - 40);
    out = (at > 0 ? "…" : "") + out.slice(at, at + max) + "…";
  }
  return out;
}

/** One-way hash used in fingerprints so the raw value is never stored. */
export function secretHash(secret: string): string {
  return crypto.createHash("sha256").update(secret).digest("hex").slice(0, 16);
}

export function fingerprint(...parts: (string | number | null | undefined)[]): string {
  return crypto.createHash("sha256").update(parts.map((p) => String(p ?? "")).join("|")).digest("hex").slice(0, 24);
}
