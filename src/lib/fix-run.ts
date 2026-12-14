import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { audit, db, type FixPromptRow, type FixRunRow, type RepoRow } from "@/lib/db";
import { claudeCliPath } from "@/lib/claude";
import { gh, githubConfigured, scopedToken } from "@/lib/github";
import { githubAccount, githubUserToken } from "@/lib/github-user";
import { scrubSecrets } from "@/lib/prompts";
import { listFiles, matchLine } from "@/lib/scan/secrets/scanner";
import { branchName } from "@/lib/fix-pr";

/**
 * "Fix with Claude": run Claude Code on a fresh, shallow clone of the repo with the fix
 * prompt, then commit what it changed to a new branch, push it and open a pull request.
 *
 * - Never pushes to the default branch (ARD non-goal); a person reviews and merges the PR.
 * - Claude never sees secret values: every secret the scanner recognises is replaced with a
 *   TESTPILOT_REDACTED_n token before Claude starts, and put back before committing. A change
 *   that still contains a token, or adds a secret the file did not have, is refused.
 * - The clone has no history (depth 1) and is deleted afterwards.
 * - Claude may read and edit files and run install/test commands; no web tools, no MCP,
 *   no git commit/push (TestPilot does those itself, with the token in the environment only).
 */

const exec = promisify(execFile);
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_LOG = 200;

/** Paths a fix must never touch, whatever Claude did. */
export const BLOCKED_CHANGE = /(^|\/)(\.github\/workflows\/|\.env($|\.)|node_modules\/|\.git\/)|(^|\/)\.claude\//;

export const ALLOWED_TOOLS = [
  "Read", "Edit", "MultiEdit", "Write", "Glob", "Grep", "LS", "TodoWrite",
  "Bash(npm install:*)", "Bash(npm i:*)", "Bash(npm ci:*)", "Bash(npm uninstall:*)", "Bash(npm update:*)", "Bash(npm ls:*)", "Bash(npm audit:*)", "Bash(npm view:*)",
  "Bash(npm test:*)", "Bash(npm run:*)", "Bash(npx tsc:*)", "Bash(npx vitest:*)", "Bash(npx jest:*)", "Bash(npx eslint:*)", "Bash(npx patch-package:*)", "Bash(npx expo install:*)",
  "Bash(pnpm install:*)", "Bash(pnpm test:*)", "Bash(pnpm run:*)", "Bash(yarn install:*)", "Bash(yarn test:*)", "Bash(yarn run:*)",
  "Bash(pip install:*)", "Bash(pytest:*)", "Bash(python -m pytest:*)", "Bash(node --test:*)",
  "Bash(git diff:*)", "Bash(git status:*)", "Bash(ls:*)", "Bash(cd:*)",
];

const SYSTEM = [
  "You are fixing one problem in this repository, described in the user's fix prompt. You are running unattended inside a temporary clone; a person will review your change as a pull request.",
  "Make the smallest correct change. Keep the existing style and structure, and change nothing unrelated.",
  "When the fix needs it, install or update packages (this refreshes the lockfile) and run the project's build and tests to check your change.",
  "Do not commit, push, create branches or edit CI workflows or .env files; TestPilot commits your working-tree changes itself.",
  "Strings like TESTPILOT_REDACTED_3 stand for secret values hidden from you. Leave them exactly as they are, or remove them if the fix is to stop using that secret. Never invent credentials; read secrets from environment variables.",
  "If the prompt's approach is unsafe for this codebase, do the safe part, or nothing, and explain why.",
  "End with a short plain-text report: first 2-5 sentences on what you changed and how you checked it, then a line starting with MANUAL: listing anything a person must still do (or MANUAL: none).",
].join("\n");

// ---------------- availability ----------------

export type FixMode = "claude-code" | null;

export function fixAvailability(repo: Pick<RepoRow, "source" | "installation_id">): { ok: boolean; reason?: string } {
  if (repo.source !== "github") return { ok: false, reason: "Fixing with Claude needs a GitHub repo. For a local folder, copy the prompt into Claude Code." };
  if (!claudeCliPath()) return { ok: false, reason: "Install Claude Code (the claude command) and sign in to fix with Claude." };
  if (!githubUserToken() && !(repo.installation_id && githubConfigured())) return { ok: false, reason: "Connect your GitHub account in Settings so TestPilot can push the fix branch." };
  return { ok: true };
}

// ---------------- runs ----------------

// Runs in progress in this server process (kept on globalThis so module reloads do not lose them).
const g = globalThis as unknown as { __tpFixRuns?: Set<number> };
const running = (g.__tpFixRuns ??= new Set<number>());

function update(id: number, fields: Partial<Pick<FixRunRow, "status" | "stage" | "branch" | "pr_url" | "error">> & { finished?: boolean }) {
  const sets: string[] = [];
  const vals: (string | number | null)[] = [];
  for (const k of ["status", "stage", "branch", "pr_url", "error"] as const) {
    if (k in fields) {
      sets.push(`${k} = ?`);
      vals.push(fields[k] ?? null);
    }
  }
  if (fields.finished) sets.push("finished_at = datetime('now')");
  if (sets.length) db().prepare(`UPDATE fix_runs SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
}

function log(id: number, line: string) {
  const row = db().prepare("SELECT log FROM fix_runs WHERE id = ?").get(id) as { log: string } | undefined;
  const lines = (row?.log ? row.log.split("\n") : []).concat(scrubSecrets(line).replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh*_***").slice(0, 300));
  db().prepare("UPDATE fix_runs SET log = ? WHERE id = ?").run(lines.slice(-MAX_LOG).join("\n"), id);
}

/** A run left "running" by a restart (not running in this process any more) is marked failed. */
function settleStale(r: FixRunRow | undefined): FixRunRow | undefined {
  if (!r || r.status !== "running" || running.has(r.id)) return r;
  update(r.id, { status: "failed", error: "TestPilot stopped before this run finished. Start it again.", finished: true });
  return { ...r, status: "failed", error: "TestPilot stopped before this run finished. Start it again." };
}

export function getFixRun(id: number): FixRunRow | undefined {
  const r = db().prepare("SELECT * FROM fix_runs WHERE id = ?").get(id) as FixRunRow | undefined;
  return settleStale(r ? { ...r } : undefined);
}

export function latestFixRun(promptId: number): FixRunRow | undefined {
  const r = db().prepare("SELECT * FROM fix_runs WHERE prompt_id = ? ORDER BY id DESC LIMIT 1").get(promptId) as FixRunRow | undefined;
  return settleStale(r ? { ...r } : undefined);
}

export function startFixRun(promptId: number, by: string): number {
  const prompt = db().prepare("SELECT * FROM fix_prompts WHERE id = ?").get(promptId) as FixPromptRow | undefined;
  if (!prompt) throw new Error("Unknown prompt");
  const { repo_id } = db().prepare("SELECT repo_id FROM scans WHERE id = ?").get(prompt.scan_id) as { repo_id: number };
  const repo = { ...(db().prepare("SELECT * FROM repositories WHERE id = ?").get(repo_id) as object) } as RepoRow;
  const avail = fixAvailability(repo);
  if (!avail.ok) throw new Error(avail.reason);
  const prev = latestFixRun(promptId);
  if (prev?.status === "running") return prev.id;
  const busy = db().prepare("SELECT id FROM fix_runs WHERE repo_id = ? AND status = 'running'").all(repo.id) as { id: number }[];
  if (busy.some((b) => getFixRun(b.id)?.status === "running")) throw new Error("Claude is already fixing something in this repo. Wait for it to finish.");

  const id = Number(db().prepare("INSERT INTO fix_runs (prompt_id, repo_id, created_by) VALUES (?, ?, ?)").run(promptId, repo.id, by).lastInsertRowid);
  audit("fix_run.start", { runId: id, promptId, repo: repo.full_name, by });
  running.add(id);
  void execute(id, prompt, repo)
    .catch((e) => {
      const msg = (e instanceof Error ? e.message : String(e)).replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh*_***");
      log(id, `Failed: ${msg}`);
      update(id, { status: "failed", error: scrubSecrets(msg).slice(0, 600), finished: true });
      audit("fix_run.failed", { runId: id, error: msg.slice(0, 200) });
    })
    .finally(() => running.delete(id));
  return id;
}

// ---------------- the work ----------------

async function pushToken(repo: RepoRow): Promise<string> {
  const t = githubUserToken();
  if (t) return t.token;
  if (repo.installation_id && repo.github_repo_id) return scopedToken(repo.installation_id, repo.github_repo_id, { contents: "write", pull_requests: "write" });
  throw new Error("GitHub is not connected.");
}

function gitEnv(token: string): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  return { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

export interface Redactions {
  /** file -> token -> secret */
  files: Map<string, Map<string, string>>;
}

/** Replace every recognised secret in the working tree with a TESTPILOT_REDACTED_n token. */
export function redactTree(dir: string): Redactions {
  const files = new Map<string, Map<string, string>>();
  const bySecret = new Map<string, string>();
  for (const rel of listFiles(dir)) {
    const abs = path.join(dir, rel);
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      continue;
    }
    if (buf.length > 1_000_000 || buf.subarray(0, 8000).includes(0)) continue;
    const text = buf.toString("utf8");
    let out = text;
    const tokens = new Map<string, string>();
    for (const line of text.split("\n")) {
      for (const m of matchLine(line)) {
        if (m.secret.length < 8) continue;
        let token = bySecret.get(m.secret);
        if (!token) {
          token = `TESTPILOT_REDACTED_${bySecret.size + 1}`;
          bySecret.set(m.secret, token);
        }
        tokens.set(token, m.secret);
        out = out.split(m.secret).join(token);
      }
    }
    if (tokens.size) {
      fs.writeFileSync(abs, out);
      files.set(rel, tokens);
    }
  }
  return { files };
}

/** Put secrets back into a changed file and refuse anything that leaks or invents one. Returns the content to commit. */
export function restoreFile(rel: string, content: string, original: string | null, red: Redactions): string {
  let out = content;
  for (const [token, secret] of red.files.get(rel) ?? []) out = out.split(token).join(secret);
  const left = /TESTPILOT_REDACTED_\d+/.exec(out);
  if (left) throw new Error(`Refused: Claude moved a hidden secret (${left[0]}) into ${rel}, so the change cannot be committed safely. Use the prompt in Claude Code instead.`);
  const had = new Set((original ?? "").split("\n").flatMap((l) => matchLine(l).map((m) => m.secret)));
  const added = out.split("\n").flatMap((l) => matchLine(l)).find((m) => !had.has(m.secret) && m.secret.length >= 12);
  if (added) throw new Error(`Refused: the change to ${rel} adds what looks like a ${added.rule.title}. Fixes must read credentials from environment variables.`);
  return out;
}

async function git(dir: string, args: string[], env?: NodeJS.ProcessEnv, timeout = 120_000) {
  const { stdout } = await exec("git", args, { cwd: dir, env: env ?? process.env, timeout, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

function describeTool(name: string, input: Record<string, unknown>): string {
  const file = (input.file_path ?? input.path ?? input.pattern) as string | undefined;
  if (name === "Bash") return `$ ${String(input.command ?? "").replace(/^cd\s+("[^"]*"|\S+)\s*&&\s*/, "").slice(0, 200)}`;
  if (name === "TodoWrite") return "Planning";
  return file ? `${name} ${String(file).replace(/\\/g, "/").replace(/^.*?testpilot-fix-[^/]+\//, "")}` : name;
}

/** Run Claude Code non-interactively in dir; resolves with its final report. */
function runClaude(id: number, dir: string, promptText: string): Promise<string> {
  const cli = claudeCliPath();
  if (!cli) return Promise.reject(new Error("Claude Code is not installed."));
  const args = [
    "-p", "--output-format", "stream-json", "--verbose",
    "--permission-mode", "acceptEdits",
    "--strict-mcp-config",
    "--append-system-prompt", SYSTEM,
    "--disallowedTools", "WebFetch", "WebSearch", "Bash(git commit:*)", "Bash(git push:*)",
    "--allowedTools", ...ALLOWED_TOOLS,
  ];
  if (process.env.TESTPILOT_FIX_MODEL) args.push("--model", process.env.TESTPILOT_FIX_MODEL);
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  for (const k of Object.keys(env)) if (/^(GH_|GITHUB_)?TOKEN$|^GH_TOKEN$|^GITHUB_TOKEN$|^GIT_CONFIG_/.test(k)) delete env[k];

  return new Promise((resolve, reject) => {
    let buf = "", err = "", result: string | null = null, failure: string | null = null;
    const child = spawn(cli, args, { cwd: dir, env, windowsHide: true });
    const timer = setTimeout(() => {
      failure = "Claude took longer than 30 minutes and was stopped.";
      try { child.kill("SIGKILL"); } catch { /* */ }
    }, RUN_TIMEOUT_MS);
    child.stdout.on("data", (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as { type: string; subtype?: string; result?: string; is_error?: boolean; message?: { content?: { type: string; name?: string; input?: Record<string, unknown>; text?: string }[] } };
          if (ev.type === "assistant") {
            for (const c of ev.message?.content ?? []) {
              if (c.type === "tool_use" && c.name) log(id, describeTool(c.name, c.input ?? {}));
            }
          } else if (ev.type === "result") {
            if (ev.is_error || ev.subtype !== "success") failure = `Claude stopped: ${ev.subtype ?? "error"}${ev.result ? ` (${ev.result.slice(0, 200)})` : ""}`;
            else result = ev.result ?? "";
          }
        } catch {
          /* not JSON: ignore */
        }
      }
    });
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure) return reject(new Error(failure));
      if (result === null) return reject(new Error(`Claude Code exited (${code}) without a result. ${err.trim().split("\n").slice(-2).join(" ").slice(0, 300)}`));
      resolve(result);
    });
    child.stdin.end(`<fix_prompt>\n${promptText}\n</fix_prompt>`);
  });
}

export function splitReport(report: string): { summary: string; manual: string } {
  const m = /^\s*MANUAL:\s*(.*)$/im.exec(report);
  const summary = (m ? report.slice(0, m.index) : report).trim().slice(0, 3000);
  const manual = m && !/^none\.?$/i.test(m[1].trim()) ? report.slice(m.index).replace(/^\s*MANUAL:\s*/i, "").trim().slice(0, 1500) : "";
  return { summary, manual };
}

async function execute(id: number, prompt: FixPromptRow, repo: RepoRow) {
  const token = await pushToken(repo);
  const auth = `Bearer ${token}`;
  const acct = await githubAccount().catch(() => null);
  const base = repo.default_branch || "main";
  await fixInClone(id, prompt, {
    label: repo.full_name,
    cloneUrl: `https://github.com/${repo.full_name}.git`,
    env: gitEnv(token),
    base,
    author: acct?.login ?? "testpilot",
    openPr: async (branch, title, body) => {
      const open = (draft: boolean) => gh<{ html_url: string }>(`/repos/${repo.full_name}/pulls`, auth, { method: "POST", body: JSON.stringify({ title, head: branch, base, draft, body }) });
      // Draft PRs are not available on every plan; fall back to a normal (unmerged) PR.
      return (await open(true).catch((e: Error) => (/draft/i.test(e.message) ? open(false) : Promise.reject(e)))).html_url;
    },
  });
  audit("fix_run.done", { runId: id, promptId: prompt.id, repo: repo.full_name });
}

export interface CloneTarget {
  label: string;
  cloneUrl: string;
  env: NodeJS.ProcessEnv;
  base: string;
  author: string;
  openPr: (branch: string, title: string, body: string) => Promise<string>;
}

/** Clone, hide secrets, let Claude Code fix, check, commit, push a new branch, open the PR. */
export async function fixInClone(id: number, prompt: Pick<FixPromptRow, "id" | "title" | "severity" | "prompt_text">, t: CloneTarget): Promise<{ branch: string; prUrl: string; files: string[] }> {
  const env = t.env;
  const base = t.base;
  const dir = fs.mkdtempSync(path.join(longTempDir(), "testpilot-fix-"));
  try {
    update(id, { stage: "Cloning the repo" });
    log(id, `Cloning ${t.label} (${base})`);
    await exec("git", ["clone", "--quiet", "--depth", "1", "--single-branch", "--branch", base, "--no-recurse-submodules", t.cloneUrl, dir], { env, timeout: 10 * 60 * 1000, maxBuffer: 64 * 1024 * 1024 });
    const baseSha = (await git(dir, ["rev-parse", "HEAD"])).trim();

    update(id, { stage: "Hiding secrets from Claude" });
    const red = redactTree(dir);
    const hidden = [...red.files.values()].reduce((n, m) => n + m.size, 0);
    log(id, hidden ? `Hid ${hidden} secret value(s) in ${red.files.size} file(s); they are put back before committing` : "No secret values found in the code");
    if (hidden) {
      // A local-only commit, so Claude's git status/diff shows just its own changes. Never pushed: the branch is cut from baseSha below.
      await git(dir, ["add", "-A", "--", ...red.files.keys()]);
      await git(dir, ["-c", "user.name=TestPilot", "-c", "user.email=testpilot@localhost", "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", "Working copy"]);
    }

    update(id, { stage: "Claude is working on the fix" });
    const report = await runClaude(id, dir, prompt.prompt_text);
    const { summary, manual } = splitReport(report);

    update(id, { stage: "Checking the change" });
    if (hidden) {
      // Back to the real base: the index returns to baseSha, the working tree keeps Claude's edits.
      await git(dir, ["reset", "-q", "--mixed", baseSha]);
    }
    const status = await git(dir, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
    const entries = status.split("\0").filter(Boolean);
    const changed: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const code = e.slice(0, 2);
      const file = e.slice(3);
      if (code[0] === "R" || code[0] === "C") i++; // next entry is the source path
      if (BLOCKED_CHANGE.test(file)) {
        log(id, `Skipped ${file} (TestPilot never commits this path)`);
        continue;
      }
      changed.push(file);
    }
    const toCommit: string[] = [];
    for (const file of changed) {
      const abs = path.join(dir, file);
      const original = await git(dir, ["show", `HEAD:${file}`]).catch(() => null);
      if (!fs.existsSync(abs)) {
        toCommit.push(file);
        continue;
      }
      const buf = fs.readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) {
        toCommit.push(file);
        continue;
      }
      const restored = restoreFile(file, buf.toString("utf8"), original, red);
      const lf = (x: string) => x.replace(/\r\n/g, "\n");
      if (original !== null && lf(restored) === lf(original)) {
        fs.writeFileSync(abs, restored); // only redaction differed
        continue;
      }
      fs.writeFileSync(abs, restored);
      toCommit.push(file);
    }
    if (!toCommit.length) throw new Error(`Claude made no change to commit.${summary ? ` Its report: ${summary.slice(0, 400)}` : ""}`);
    log(id, `Changed: ${toCommit.slice(0, 15).join(", ")}${toCommit.length > 15 ? ` and ${toCommit.length - 15} more` : ""}`);

    update(id, { stage: "Committing and pushing a new branch" });
    const branch = `${branchName(prompt)}-r${id}`.slice(0, 100);
    const who = t.author;
    await git(dir, ["checkout", "-q", "-b", branch]);
    await git(dir, ["add", "-A", "--", ...toCommit]);
    const message = `TestPilot fix: ${prompt.title}\n\n${scrubSecrets(summary)}\n\nGenerated with Claude Code through TestPilot (fix prompt #${prompt.id}).`;
    await git(dir, ["-c", `user.name=${who}`, "-c", `user.email=${who}@users.noreply.github.com`, "-c", "commit.gpgsign=false", "commit", "-q", "--no-verify", "-m", message]);
    log(id, `Pushing branch ${branch}`);
    await git(dir, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`], env, 5 * 60 * 1000);
    update(id, { branch });

    update(id, { stage: "Opening the pull request" });
    const body = [
      `**[${prompt.severity}] ${prompt.title}**`,
      "",
      scrubSecrets(summary),
      manual ? `\n**Also do manually:** ${scrubSecrets(manual)}` : "",
      "",
      `Generated by Claude Code through TestPilot from the fix prompt below, on top of ${baseSha.slice(0, 7)}. Review and test before merging; TestPilot never merges.`,
      "",
      "<details><summary>Fix prompt</summary>\n\n" + prompt.prompt_text + "\n\n</details>",
    ].join("\n");
    const prUrl = await t.openPr(branch, `TestPilot: ${prompt.title}`, body);

    db().prepare("UPDATE fix_prompts SET pr_url = ? WHERE id = ?").run(prUrl, prompt.id);
    log(id, `Opened ${prUrl}`);
    update(id, { status: "done", stage: "Pull request opened", pr_url: prUrl, finished: true });
    return { branch, prUrl, files: toCommit };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/**
 * The temp folder with its full name. Windows often hands out a short 8.3 path
 * (C:\Users\JOHNDO~1\...), and Claude Code refuses to edit files under such a path
 * without a person approving it, which an unattended run cannot get.
 */
function longTempDir(): string {
  try {
    return fs.realpathSync.native(os.tmpdir());
  } catch {
    return os.tmpdir();
  }
}
