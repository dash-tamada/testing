import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { db, audit } from "@/lib/db";
import { seal, open } from "@/lib/vault";
import { gh, type GhRepo } from "@/lib/github";

/**
 * A personal GitHub connection, no GitHub App needed. TestPilot uses, in order:
 *  1. a token pasted in Settings (stored sealed with the vault), or
 *  2. the GitHub CLI login on this machine (`gh auth token`), unless switched off.
 * Disconnecting never signs you out of the GitHub CLI; TestPilot just stops using it.
 */

type Source = "token" | "cli";

const getS = (k: string) => (db().prepare("SELECT value FROM settings WHERE key = ?").get(k) as { value: string } | undefined)?.value ?? null;
const setS = (k: string, v: string | null) =>
  v === null ? db().prepare("DELETE FROM settings WHERE key = ?").run(k) : db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(k, v);

let ghPathCache: string | null | undefined;
/** Path to the GitHub CLI, or null. */
export function ghCliPath(): string | null {
  if (ghPathCache !== undefined) return ghPathCache;
  const win = process.platform === "win32";
  const cands = win
    ? [path.join(process.env.ProgramFiles || "C:\\Program Files", "GitHub CLI", "gh.exe"), path.join(os.homedir(), "AppData", "Local", "Programs", "GitHub CLI", "gh.exe")]
    : ["/usr/local/bin/gh", "/opt/homebrew/bin/gh", "/usr/bin/gh"];
  for (const c of cands) if (fs.existsSync(c)) return (ghPathCache = c);
  try {
    const hit = execFileSync(win ? "where" : "which", ["gh"], { encoding: "utf8", timeout: 4000 }).split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
    return (ghPathCache = hit ?? null);
  } catch {
    return (ghPathCache = null);
  }
}

let cliTok: { at: number; token: string | null } | null = null;
function ghCliToken(): string | null {
  if (cliTok && Date.now() - cliTok.at < 30_000) return cliTok.token;
  const gh = ghCliPath();
  let token: string | null = null;
  if (gh) {
    try {
      token = execFileSync(gh, ["auth", "token", "--hostname", "github.com"], { encoding: "utf8", timeout: 8000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
    } catch {
      token = null;
    }
  }
  cliTok = { at: Date.now(), token };
  return token;
}

/** The token TestPilot should use for the user's GitHub account, or null. */
export function githubUserToken(): { token: string; source: Source } | null {
  const sealed = getS("github_user_token");
  if (sealed) {
    try {
      return { token: open<string>(sealed), source: "token" };
    } catch {
      /* vault key changed: treat as not connected */
    }
  }
  if (getS("github_cli_off") === "1") return null;
  const t = ghCliToken();
  return t ? { token: t, source: "cli" } : null;
}

const auth = (t: string) => `Bearer ${t}`;

let acct: { at: number; key: string; value: GithubAccount | null } | null = null;
export interface GithubAccount { login: string; name: string | null; source: Source }

/** The connected account (cached for a minute), or null. */
export async function githubAccount(): Promise<GithubAccount | null> {
  const t = githubUserToken();
  if (!t) return null;
  const key = `${t.source}:${t.token.slice(-6)}`;
  if (acct && acct.key === key && Date.now() - acct.at < 60_000) return acct.value;
  let value: GithubAccount | null = null;
  try {
    const u = await gh<{ login: string; name: string | null }>("/user", auth(t.token));
    value = { login: u.login, name: u.name, source: t.source };
  } catch {
    value = null;
  }
  acct = { at: Date.now(), key, value };
  return value;
}

/** Repos the connected account can read, most recently pushed first (up to 500). */
export async function listUserRepos(): Promise<GhRepo[]> {
  const t = githubUserToken();
  if (!t) return [];
  const out: GhRepo[] = [];
  for (let page = 1; page <= 5; page++) {
    const batch = await gh<GhRepo[]>(`/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`, auth(t.token));
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

/** Save a pasted token after checking it works. */
export async function connectWithToken(token: string): Promise<GithubAccount> {
  const t = token.trim();
  if (!/^(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}$/.test(t)) throw new Error("That does not look like a GitHub token (ghp_…, github_pat_… or gho_…).");
  const u = await gh<{ login: string; name: string | null }>("/user", auth(t)).catch(() => {
    throw new Error("GitHub rejected this token. Check it has not expired and can read your repos.");
  });
  setS("github_user_token", seal(t));
  acct = null;
  audit("github.connect", { source: "token", login: u.login });
  return { login: u.login, name: u.name, source: "token" };
}

/** Use the GitHub CLI login again (after a disconnect). */
export function useCliLogin() {
  setS("github_cli_off", null);
  cliTok = null;
  acct = null;
}

/** Stop using GitHub: forget a pasted token and ignore the CLI login. Never signs out of gh itself. */
export function disconnectGithub() {
  setS("github_user_token", null);
  setS("github_cli_off", "1");
  cliTok = null;
  acct = null;
  audit("github.disconnect", {});
}

/**
 * Open the GitHub CLI's browser sign-in in a new terminal window on this PC.
 * The person finishes it there (one-time code in the browser); Settings polls until connected.
 */
export function startCliLogin(): { ok: boolean; detail: string } {
  const ghp = ghCliPath();
  if (!ghp) return { ok: false, detail: "GitHub CLI is not installed. Install it from https://cli.github.com, or paste a token instead." };
  setS("github_cli_off", null);
  cliTok = null;
  acct = null;
  if (process.platform !== "win32") return { ok: false, detail: "Run `gh auth login --web` in a terminal on this machine, then click Refresh." };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-gh-"));
  const script = path.join(dir, "connect-github.cmd");
  fs.writeFileSync(
    script,
    [
      "@echo off",
      "title Connect GitHub to TestPilot",
      "echo Sign in to GitHub for TestPilot. Follow the prompts; your browser will open.",
      "echo.",
      `"${ghp}" auth login --hostname github.com --git-protocol https --web`,
      "echo.",
      "echo Done. Close this window and go back to TestPilot.",
      "pause >nul",
      `(goto) 2>nul & rmdir /s /q "${dir}"`,
    ].join("\r\n"),
  );
  spawn("cmd.exe", ["/c", "start", '""', script], { detached: true, stdio: "ignore", windowsVerbatimArguments: true }).unref();
  return { ok: true, detail: "A GitHub sign-in window opened. Finish signing in there; this page updates when it is done." };
}

/** Owner/name for a remote URL on github.com, or null. */
export function githubRepoFromRemote(url: string | null): string | null {
  if (!url) return null;
  const m = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Commit status on GitHub (shown next to the commit and on PRs). Returns false if the commit is not there yet. */
export async function setCommitStatus(fullName: string, sha: string, state: "success" | "failure" | "pending", description: string, targetUrl?: string): Promise<boolean> {
  const t = githubUserToken();
  if (!t) return false;
  try {
    await gh(`/repos/${fullName}/statuses/${sha}`, auth(t.token), {
      method: "POST",
      body: JSON.stringify({ state, description: description.slice(0, 140), context: "TestPilot / push gate", ...(targetUrl && /^https?:\/\//.test(targetUrl) ? { target_url: targetUrl } : {}) }),
    });
    return true;
  } catch {
    return false;
  }
}

/** Git env that authenticates HTTPS clones as the connected account (token via env, never argv or .git/config). */
export async function userCloneEnv(): Promise<Record<string, string> | null> {
  const t = githubUserToken();
  if (!t) return null;
  const basic = Buffer.from(`x-access-token:${t.token}`).toString("base64");
  return { GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}
