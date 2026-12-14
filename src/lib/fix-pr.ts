import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { audit, db, type FindingRow, type FixPromptRow, type RepoRow } from "@/lib/db";
import { gh, githubConfigured, scopedToken } from "@/lib/github";
import { scrubSecrets } from "@/lib/prompts";
import { apiReady } from "@/lib/claude";

/**
 * "Open fix PR" (ARD fix-prompt generator, step 5): TestPilot runs Claude on the
 * prompt and the affected files, commits the result to a new branch and opens a
 * draft PR for review. Never commits to the default branch (ARD non-goal), only
 * for repos where fix PRs are switched on, and never with secret values: files
 * are scrubbed before Claude sees them, and a result that still carries a
 * masked value is refused rather than committed.
 */

const Edit = z.object({
  summary: z.string().describe("2-5 sentences for the PR description: what changed and why"),
  files: z
    .array(z.object({ path: z.string().describe("Repo-relative path"), content: z.string().describe("The complete new file content") }))
    .describe("Every file you change or add, with its full new content. Leave out files you do not change."),
  manual: z.string().describe("Steps a human must still do (rotate a key, run a migration), or an empty string"),
});

const SYSTEM = `You are a careful senior engineer making the smallest correct change for one fix prompt. You get the prompt and the current content of the files it names. Return the full new content of each file you change. Keep the existing style, imports and structure; change nothing unrelated. Values shown masked (like sk-...a91F) are secrets that were removed from your view: never write them back, never invent credentials; read secrets from environment variables instead. Never edit CI workflows, lockfiles or .env files.`;

const BLOCKED_PATH = /(^|\/)(\.github\/workflows\/|\.env($|\.)|package-lock\.json$|yarn\.lock$|pnpm-lock\.yaml$)|\.\./;
const MAX_FILES = 8;
const MAX_FILE_CHARS = 40_000;

export function fixPrAvailability(repo: RepoRow): { ok: boolean; reason?: string } {
  if (repo.source !== "github") return { ok: false, reason: "Fix PRs need a GitHub repo (local folders use the prompt)." };
  if (!repo.fix_prs) return { ok: false, reason: "Turn on fix PRs in the repo's automation settings first." };
  if (!githubConfigured()) return { ok: false, reason: "GitHub App is not configured." };
  if (!apiReady()) return { ok: false, reason: "Opening a fix PR writes code changes, which needs the Claude Messages API — set ANTHROPIC_API_KEY or sign in with `ant auth login`. (The Claude Code CLI login powers prompts, reviews and test flows, but not PR code generation.)" };
  return { ok: true };
}

export function branchName(prompt: Pick<FixPromptRow, "id" | "title">): string {
  return `testpilot/fix-${prompt.id}-${prompt.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}`;
}

/** Masked strings that scrubbing introduced: if any shows up in Claude's output, the edit would overwrite a real value. */
export function maskedIntroduced(original: string, scrubbed: string): string[] {
  const masks = scrubbed.match(/[A-Za-z0-9_-]{3}\.\.\.[A-Za-z0-9_-]{4}/g) ?? [];
  return [...new Set(masks.filter((m) => !original.includes(m)))];
}

export async function openFixPr(promptId: number): Promise<{ url: string }> {
  const prompt = db().prepare("SELECT * FROM fix_prompts WHERE id = ?").get(promptId) as FixPromptRow | undefined;
  if (!prompt) throw new Error("Unknown prompt");
  if (prompt.pr_url) return { url: prompt.pr_url };
  const scan = db().prepare("SELECT repo_id FROM scans WHERE id = ?").get(prompt.scan_id) as { repo_id: number };
  const repo = { ...(db().prepare("SELECT * FROM repositories WHERE id = ?").get(scan.repo_id) as object) } as RepoRow;
  const avail = fixPrAvailability(repo);
  if (!avail.ok) throw new Error(avail.reason);

  const ids = JSON.parse(prompt.finding_ids) as number[];
  const findings = ids.length
    ? (db().prepare(`SELECT * FROM findings WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids) as unknown as FindingRow[])
    : [];
  const paths = [...new Set(findings.map((f) => f.file).filter((p): p is string => !!p && !/^(GET|POST|PUT|PATCH|DELETE) |^\/|^load test|^flow:/.test(p)))].slice(0, MAX_FILES);
  if (!paths.length) throw new Error("This prompt has no repo files to edit (live findings): paste the prompt into Claude Code instead.");

  const token = await scopedToken(repo.installation_id!, repo.github_repo_id!, { contents: "write", pull_requests: "write" });
  const auth = `token ${token}`;
  const base = repo.default_branch || "main";
  const head = await gh<{ object: { sha: string } }>(`/repos/${repo.full_name}/git/ref/heads/${encodeURIComponent(base)}`, auth);
  const baseCommit = await gh<{ tree: { sha: string } }>(`/repos/${repo.full_name}/git/commits/${head.object.sha}`, auth);

  const masks: string[] = [];
  const blocks: string[] = [];
  for (const p of paths) {
    const f = await gh<{ content?: string; encoding?: string; size: number }>(`/repos/${repo.full_name}/contents/${p.split("/").map(encodeURIComponent).join("/")}?ref=${head.object.sha}`, auth).catch(() => null);
    if (!f?.content || f.size > MAX_FILE_CHARS) continue;
    const original = Buffer.from(f.content, "base64").toString("utf8");
    const scrubbed = scrubSecrets(original);
    masks.push(...maskedIntroduced(original, scrubbed));
    blocks.push(`<file path="${p}">\n${scrubbed}\n</file>`);
  }
  if (!blocks.length) throw new Error("None of the affected files could be read from GitHub.");

  const client = new Anthropic();
  const res = await client.beta.messages.parse({
    model: process.env.TESTPILOT_CLAUDE_MODEL || "claude-sonnet-5-5",
    max_tokens: 32_000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "high", format: betaZodOutputFormat(Edit) },
    system: SYSTEM,
    messages: [{ role: "user", content: `<fix_prompt>\n${prompt.prompt_text}\n</fix_prompt>\n\n<files>\n${blocks.join("\n")}\n</files>` }],
  });
  if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens" || !res.parsed_output) throw new Error(`Claude did not produce an edit (${res.stop_reason}).`);
  const edit = res.parsed_output;
  const files = edit.files.filter((f) => !BLOCKED_PATH.test(f.path)).slice(0, MAX_FILES * 2);
  if (!files.length) throw new Error("Claude proposed no file changes.");
  for (const f of files) {
    const leaked = masks.find((m) => f.content.includes(m));
    if (leaked) throw new Error(`Refused: the edit to ${f.path} still contains a masked secret, so committing it would overwrite real code. Use the prompt in Claude Code instead.`);
  }

  const tree = await gh<{ sha: string }>(`/repos/${repo.full_name}/git/trees`, auth, {
    method: "POST",
    body: JSON.stringify({ base_tree: baseCommit.tree.sha, tree: files.map((f) => ({ path: f.path, mode: "100644", type: "blob", content: f.content })) }),
  });
  const commit = await gh<{ sha: string }>(`/repos/${repo.full_name}/git/commits`, auth, {
    method: "POST",
    body: JSON.stringify({ message: `TestPilot fix: ${prompt.title}\n\n${edit.summary}`, tree: tree.sha, parents: [head.object.sha] }),
  });
  const branch = branchName(prompt);
  await gh(`/repos/${repo.full_name}/git/refs`, auth, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }) });
  const pr = await gh<{ html_url: string }>(`/repos/${repo.full_name}/pulls`, auth, {
    method: "POST",
    body: JSON.stringify({
      title: `TestPilot: ${prompt.title}`,
      head: branch,
      base,
      draft: true,
      body: [
        `**[${prompt.severity}] ${prompt.title}**`,
        "",
        scrubSecrets(edit.summary),
        edit.manual ? `\n**Also do manually:** ${scrubSecrets(edit.manual)}` : "",
        "",
        "Generated by Claude through TestPilot from the fix prompt below. Review and test before merging; TestPilot never merges.",
        "",
        "<details><summary>Fix prompt</summary>\n\n" + prompt.prompt_text + "\n\n</details>",
      ].join("\n"),
    }),
  });
  db().prepare("UPDATE fix_prompts SET pr_url = ? WHERE id = ?").run(pr.html_url, promptId);
  audit("fix_pr.open", { promptId, repo: repo.full_name, branch, files: files.map((f) => f.path) });
  return { url: pr.html_url };
}
