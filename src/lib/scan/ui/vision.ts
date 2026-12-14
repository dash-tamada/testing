import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { fingerprint } from "@/lib/mask";
import type { ModuleContext, RawFinding } from "@/lib/scan/types";

/** ARD module 7: Claude vision review of hierarchy, alignment, consistency and states. */

const CATEGORIES = ["hierarchy", "alignment", "consistency", "empty-state", "loading-state", "error-state", "mobile-layout", "readability"] as const;

const Review = z.object({
  pages: z.array(
    z.object({
      path: z.string(),
      score: z.number().int().min(0).max(10).describe("Overall visual quality, 10 = polished"),
      issues: z
        .array(
          z.object({
            category: z.enum(CATEGORIES),
            severity: z.enum(["medium", "low"]),
            title: z.string().describe("Under 80 characters"),
            detail: z.string().describe("Where on the page and what is wrong, under 200 characters"),
            fix: z.string().describe("Concrete CSS/layout fix in 1-2 sentences"),
          }),
        )
        .max(4),
    }),
  ),
});

const SYSTEM = `You are a senior product designer reviewing screenshots of a web app at desktop (1440px) and mobile (375px) widths. Automated checks already cover contrast, alt text, tap-target size and horizontal scrolling, so do not repeat those. Judge visual hierarchy, alignment and spacing, consistency between pages, and whether empty, loading and error states look designed. Report only what you can see in the screenshots.`;

const MAX_PAGES = 3;

export async function visionReview(ctx: ModuleContext, shots: { path: string; width: number; file: string }[]): Promise<{ findings: RawFinding[]; summary: string } | null> {
  const { budget } = ctx.claude;
  if (!ctx.claude.apiReady || budget.remaining < 3000) return null;
  const paths = [...new Set(shots.map((s) => s.path))].slice(0, MAX_PAGES);
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const p of paths) {
    for (const w of [1440, 375]) {
      const s = shots.find((x) => x.path === p && x.width === w);
      const file = s && path.join(ctx.artifacts.dir, s.file);
      if (!file || !fs.existsSync(file) || fs.statSync(file).size > 4_500_000) continue;
      content.push({ type: "text", text: `Page ${p} at ${w}px:` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: fs.readFileSync(file).toString("base64") } });
    }
  }
  if (!content.length) return null;
  ctx.stage("Claude vision review");
  const client = new Anthropic();
  const res = await client.beta.messages.parse({
    model: process.env.TESTPILOT_CLAUDE_MODEL || "claude-sonnet-5-5",
    max_tokens: Math.min(4000, budget.remaining),
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(Review) },
    system: SYSTEM,
    messages: [{ role: "user", content }],
  });
  budget.used += res.usage.input_tokens + res.usage.output_tokens;
  budget.remaining -= res.usage.output_tokens;
  if (res.stop_reason === "refusal" || !res.parsed_output) return null;
  const findings: RawFinding[] = [];
  for (const pg of res.parsed_output.pages) {
    for (const i of pg.issues) {
      findings.push({
        module: "ui",
        ruleId: `vision-${i.category}`,
        severity: i.severity,
        title: i.title.slice(0, 120),
        file: pg.path,
        line: null,
        commit: null,
        inHistoryOnly: false,
        evidence: i.detail.slice(0, 300),
        fingerprint: fingerprint("ui", "vision", i.category, pg.path),
        meta: { why: i.detail, fix: i.fix, source: "Claude vision review" },
      });
    }
  }
  const summary = `Claude design scores: ${res.parsed_output.pages.map((p) => `${p.path} ${p.score}/10`).join(", ")}.`;
  return { findings, summary };
}
