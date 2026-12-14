import crypto from "node:crypto";
import fs from "node:fs";

/**
 * Minimal GitHub App client. TestPilot never stores a long-lived token: it keeps
 * only the installation id and mints a short-lived (1 hour) installation token
 * per scan, scoped read-only to the repo being scanned.
 */

const API = "https://api.github.com";

export function githubConfigured(): boolean {
  return Boolean(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY_PATH);
}

export function installUrl(): string | null {
  const slug = process.env.GITHUB_APP_SLUG;
  return slug ? `https://github.com/apps/${slug}/installations/new` : null;
}

function b64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64url");
}

function appJwt(): string {
  const appId = process.env.GITHUB_APP_ID;
  const keyPath = process.env.GITHUB_APP_PRIVATE_KEY_PATH;
  if (!appId || !keyPath) throw new Error("GitHub App is not configured (see .env.example)");
  const key = fs.readFileSync(keyPath, "utf8");
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }));
  const sig = crypto.createSign("RSA-SHA256").update(`${header}.${payload}`).sign(key);
  return `${header}.${payload}.${b64url(sig)}`;
}

export async function gh<T>(path: string, auth: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "testpilot",
      Authorization: auth,
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub ${init.method ?? "GET"} ${path} failed: ${res.status} ${body.slice(0, 200)}`);
  }
  return res.json() as Promise<T>;
}

export async function getInstallation(installationId: number) {
  return gh<{ id: number; account: { login: string } }>(
    `/app/installations/${installationId}`,
    `Bearer ${appJwt()}`,
  );
}

/** Short-lived token, optionally narrowed to one repo and read-only contents. */
export async function installationToken(installationId: number, repoIds?: number[]): Promise<string> {
  const body: Record<string, unknown> = { permissions: { contents: "read", metadata: "read" } };
  if (repoIds?.length) body.repository_ids = repoIds;
  const r = await gh<{ token: string }>(`/app/installations/${installationId}/access_tokens`, `Bearer ${appJwt()}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return r.token;
}

/**
 * Token for one write job, narrowed to one repo and the permissions it needs
 * (checks: write for the GitHub Check; contents + pull_requests: write for a fix PR).
 * Scans keep using the read-only token above.
 */
export async function scopedToken(installationId: number, repoId: number, permissions: Record<string, "read" | "write">): Promise<string> {
  const r = await gh<{ token: string }>(`/app/installations/${installationId}/access_tokens`, `Bearer ${appJwt()}`, {
    method: "POST",
    body: JSON.stringify({ repository_ids: [repoId], permissions: { metadata: "read", ...permissions } }),
  });
  return r.token;
}

export interface GhRepo {
  id: number;
  full_name: string;
  private: boolean;
  language: string | null;
  default_branch: string;
  pushed_at: string | null;
  owner: { login: string };
}

export async function listInstallationRepos(installationId: number): Promise<GhRepo[]> {
  const token = await installationToken(installationId);
  const repos: GhRepo[] = [];
  for (let page = 1; page <= 20; page++) {
    const r = await gh<{ repositories: GhRepo[]; total_count: number }>(
      `/installation/repositories?per_page=100&page=${page}`,
      `token ${token}`,
    );
    repos.push(...r.repositories);
    if (repos.length >= r.total_count || r.repositories.length === 0) break;
  }
  return repos;
}

export async function listBranches(installationId: number, fullName: string): Promise<string[]> {
  const token = await installationToken(installationId);
  const r = await gh<{ name: string }[]>(`/repos/${fullName}/branches?per_page=100`, `token ${token}`);
  return r.map((b) => b.name);
}

/** Constant-time check of the X-Hub-Signature-256 header. */
export function verifyWebhook(rawBody: string, signature: string | null): boolean {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
