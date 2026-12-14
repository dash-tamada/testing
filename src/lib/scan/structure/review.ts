import { claudeJson } from "@/lib/claude";
import { z } from "zod";
import { fingerprint } from "@/lib/mask";
import { scrubSecrets } from "@/lib/prompts";
import type { ModuleContext, RawFinding } from "@/lib/scan/types";

/**
 * Claude pass over the codebase (ARD module 2): summarises the architecture and
 * flags "AI patterns" that rules miss. Findings use a fixed category list so the
 * fingerprint (file + category) is stable between scans. Secrets are scrubbed
 * from every file before it is sent.
 */

const CATEGORIES = [
  "duplicated-helpers",
  "placeholder-logic",
  "mock-data-in-production",
  "inconsistent-patterns",
  "missing-error-handling",
  "security-smell",
  "dead-code",
  "architecture",
] as const;

const Review = z.object({
  summary: z.string().describe("4-8 sentences: what the app is, how it is layered, where data flows, the main structural risks"),
  findings: z
    .array(
      z.object({
        category: z.enum(CATEGORIES),
        severity: z.enum(["high", "medium", "low"]),
        file: z.string().describe("Repo-relative path of the most relevant file"),
        title: z.string().describe("Under 80 characters"),
        evidence: z.string().describe("What you saw in the code, quoting identifiers, under 200 characters"),
        fix: z.string().describe("Concrete fix in 1-3 sentences"),
      }),
    )
    .describe("At most 8, most important first. Empty if nothing beyond the obvious."),
});

const SYSTEM = `You review codebases that were mostly written by AI coding assistants. Static tools have already flagged long files, long functions, duplication by text, missing validation and missing auth, so do not repeat those. Look for what they miss: duplicated helpers that do the same job under different names, placeholder or half-finished logic, mock data on production paths, inconsistent patterns (two ways of fetching data, two auth helpers), swallowed errors, security smells, and dead code. Report only issues you can point to in the files shown. Secret values appear masked (like sk-...a91F); never try to reconstruct them.`;

const MAX_CHARS = 90_000; // ~25k input tokens

function pickFiles(ctx: ModuleContext): string[] {
  const src = ctx.files.filter((f) => /\.(m?[jt]sx?|py)$/.test(f) && !/(test|spec|\.d\.ts|config\.|migrations\/)/.test(f));
  const score = (f: string) =>
    (/(api|route|server|actions?|lib|services?|db|auth|hooks?)\b/.test(f) ? 3 : 0) + (/(page|layout)\.[jt]sx$/.test(f) ? 1 : 0) - f.split("/").length * 0.1;
  return src.sort((a, b) => score(b) - score(a));
}

export async function claudeReview(ctx: ModuleContext): Promise<RawFinding[]> {
  const { budget } = ctx.claude;
  if (!ctx.claude.enabled || budget.remaining < 3000) return [];
  ctx.stage("Claude architecture review");

  const tree = ctx.files.slice(0, 400).join("\n");
  let body = "";
  const sent: string[] = [];
  for (const file of pickFiles(ctx)) {
    const text = ctx.read(file);
    if (!text) continue;
    const chunk = `\n<file path="${file}">\n${scrubSecrets(text.slice(0, 12_000))}\n</file>\n`;
    if (body.length + chunk.length > MAX_CHARS) continue;
    body += chunk;
    sent.push(file);
  }
  if (!sent.length) return [];

  const review = await claudeJson({
    system: SYSTEM,
    user: `<file_tree>\n${tree}\n</file_tree>\n\n<manifest>\n${scrubSecrets(ctx.read("package.json") ?? ctx.read("pyproject.toml") ?? "")}\n</manifest>\n\n<files>${body}</files>`,
    schema: Review,
    maxTokens: Math.min(8000, budget.remaining),
    effort: "medium",
    budget,
  });
  if (!review) return [];
  ctx.summary(scrubSecrets(review.summary) + `\n\n(Claude reviewed ${sent.length} of ${ctx.files.length} files.)`);
  const known = new Set(ctx.files);
  return review.findings.slice(0, 8).map((r) => ({
    module: "structure",
    ruleId: `ai-review-${r.category}`,
    severity: r.severity,
    title: scrubSecrets(r.title).slice(0, 120),
    file: known.has(r.file) ? r.file : null,
    line: null,
    commit: null,
    inHistoryOnly: false,
    evidence: scrubSecrets(r.evidence).slice(0, 300),
    fingerprint: fingerprint("structure", "ai-review", r.category, r.file),
    meta: { why: scrubSecrets(r.evidence), fix: scrubSecrets(r.fix), source: "Claude review" },
  }));
}
