import fs from "node:fs";
import path from "node:path";
import { matchLine, type RawFinding } from "@/lib/scan/secrets/scanner";
import { claudeConfigured, claudeText, type ClaudeBudget } from "@/lib/claude";
import { mask } from "@/lib/mask";
import { SEVERITY_ORDER } from "@/lib/score";
import type { Severity } from "@/lib/db";

/**
 * Fix-prompt generator. Related findings are grouped (one prompt per rule) so
 * Claude fixes the pattern once. A template prompt is always built; when Claude
 * is configured it rewrites the template with code context, within a token budget.
 * Every outbound and inbound string passes through scrubSecrets().
 */

export interface PromptGroup {
  module: string;
  ruleId: string;
  severity: Severity;
  title: string;
  findings: RawFinding[];
}

export interface GeneratedPrompt {
  module: string;
  ruleId: string;
  severity: Severity;
  title: string;
  text: string;
  source: "claude" | "template";
  fingerprints: string[];
}

export interface RepoContext {
  repo: string;
  branch: string;
  stack: string;
  root: string | null;
}

/** Mask anything that matches a secret rule. Used on every snippet and on Claude's output. */
export function scrubSecrets(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      let out = line;
      for (const m of matchLine(line)) out = out.split(m.secret).join(mask(m.secret));
      return out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "<private key removed>");
    })
    .join("\n");
}

export function groupFindings(findings: RawFinding[]): PromptGroup[] {
  const groups = new Map<string, PromptGroup>();
  for (const f of findings) {
    const key = `${f.module}:${f.ruleId}:${f.inHistoryOnly ? "h" : "t"}`;
    const g = groups.get(key) ?? { module: f.module, ruleId: f.ruleId, severity: f.severity, title: f.title, findings: [] };
    g.findings.push(f);
    if (SEVERITY_ORDER.indexOf(f.severity) < SEVERITY_ORDER.indexOf(g.severity)) g.severity = f.severity;
    groups.set(key, g);
  }
  return [...groups.values()].sort(
    (a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || b.findings.length - a.findings.length,
  );
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function location(f: RawFinding) {
  if (f.inHistoryOnly) return `${f.file} (removed from code; still in commit ${f.commit?.slice(0, 8)})`;
  return f.line ? `${f.file} line ${f.line}` : `${f.file}`;
}

/** Titles used when several findings of one rule are fixed by one prompt. */
const GROUP_TITLES: Record<string, string> = {
  "dep-vulnerable": "Upgrade vulnerable dependencies",
  "dep-deprecated": "Replace deprecated packages",
  "dep-abandoned": "Review unmaintained packages",
  "dep-license": "Review dependency licenses",
  "dep-undeclared": "Declare imported packages in package.json",
  "lockfile-missing": "Commit lockfiles",
  "function-too-long": "Split long functions",
  "file-too-long": "Split long files",
  "circular-import": "Break circular imports",
  "duplicate-code": "Remove duplicated code",
  "missing-input-validation": "Validate request bodies on write routes",
  "route-missing-auth": "Add auth checks to write endpoints",
  "route-no-error-handling": "Add error handling to routes",
  "raw-sql-concat": "Replace string-built SQL with parameterised queries",
  "placeholder-code": "Finish or remove placeholder code",
};

const DONE_WHEN: Record<string, (g: PromptGroup) => string[]> = {
  secrets: () => [],
  dependencies: (g) => [
    g.findings[0].ruleId === "dep-vulnerable"
      ? "- The lockfile resolves every listed package to its fixed version or later (run: npm audit / pip-audit, or testpilot rescan --module dependencies)"
      : "- testpilot rescan --module dependencies no longer reports these packages",
    "- A clean install works, the app builds, and existing tests pass",
  ],
  structure: () => [
    "- testpilot rescan --module structure no longer reports these locations",
    "- Behaviour is unchanged: the app builds, existing tests pass, and the main flows still work",
  ],
  api: () => [
    "- Deployed to staging, testpilot rescan --module api no longer reports these endpoints",
    "- Normal requests from the app still succeed with the same response shapes",
  ],
  e2e: () => [
    "- Deployed to staging, testpilot rescan --module e2e passes these pages and flows",
    "- No new console errors appear on the affected pages",
  ],
  ui: () => [
    "- testpilot rescan --module ui no longer reports these pages at 375, 768 and 1440 px",
    "- The pages look the same as before at desktop width apart from the fix",
  ],
  features: () => [
    "- testpilot rescan --module features no longer reports these locations",
    "- The rest of the app behaves as before",
  ],
  load: () => [
    "- testpilot rescan --module load reaches the next stage without errors and with p95 under 1 s",
    "- Single-user response times are no worse than before",
  ],
};

const DO_NOT_CHANGE: Record<string, string> = {
  secrets: "UI components, public API shapes, existing table and column names.",
  dependencies: "Application code beyond what an upgrade's breaking changes require; unrelated package versions.",
  structure: "Public exports, API routes and response shapes, database schema, and visible UI.",
  api: "Response shapes for valid requests, URL paths, and the database schema.",
  e2e: "URLs, the visible design, and flows that already pass.",
  ui: "Content, copy, URLs and behaviour; change only layout and styling needed for the fix.",
  features: "Existing routes, response shapes, database tables and visible design; add to them rather than reworking them.",
  load: "Response shapes and URLs; keep caching and pooling changes behind config where possible.",
};

export function templatePrompt(g: PromptGroup, ctx: RepoContext): string {
  const first = g.findings[0];
  const many = g.findings.length > 1;
  if (first.module === "features" && first.meta.build) return buildPrompt(g, ctx);
  if (first.module !== "secrets") return genericPrompt(g, ctx);
  const historyOnly = g.findings.every((f) => f.inHistoryOnly);
  const heading = many ? `${g.title} (${g.findings.length} places)` : g.title;
  const evidence = g.findings
    .slice(0, 15)
    .map((f) => `- ${location(f)}: \`${f.evidence.replace(/`/g, "'")}\``)
    .join("\n");
  const more = g.findings.length > 15 ? `\n- …and ${g.findings.length - 15} more` : "";

  const isKey = Boolean(first.meta.rotate);
  const steps: string[] = [];
  if (historyOnly) {
    steps.push("The value is no longer in the code, but it stays readable in git history, so rotating it (below) is the real fix.");
    steps.push("Confirm nothing in the code still depends on the old value, and that it is read from an environment variable.");
    steps.push("Optional: purge it from history with `git filter-repo` and force-push, then ask collaborators to re-clone.");
  } else if (isKey) {
    steps.push("Remove the hard-coded value and read it from a server-only environment variable instead.");
    steps.push("Make sure the variable is never imported into client components or exposed with a NEXT_PUBLIC_/VITE_ prefix.");
    steps.push("Add the variable name (empty) to .env.example and make sure .env* is in .gitignore.");
  } else if (first.meta.fix) {
    steps.push(first.meta.fix);
  }
  if (many && !historyOnly) steps.push("Apply the same fix at every location listed above; prefer one shared helper over repeated code.");

  const manual = [...new Set(g.findings.map((f) => f.meta.rotate).filter(Boolean))];
  const rescan = `testpilot rescan --module secrets`;

  return [
    `## Fix: [${cap(g.severity)}] ${heading}`,
    `Repo: ${ctx.repo}  ·  Branch: ${ctx.branch}  ·  Stack: ${ctx.stack}`,
    ``,
    `### What is wrong`,
    describe(g),
    `Evidence (secret values are masked):`,
    evidence + more,
    ``,
    `### What to do`,
    steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    ``,
    `### Do not change`,
    DO_NOT_CHANGE.secrets,
    ``,
    `### Done when`,
    `- No secret pattern is found in the repo or the production build output (run: ${rescan})`,
    historyOnly ? `- The old value has been rotated and no longer works` : `- The app still starts and the feature that used this value works with the env variable set`,
    ...(manual.length ? [``, `### Also do manually`, ...manual.map((m) => `- ${m}`)] : []),
  ].join("\n");
}

/** Missing-feature gaps: a build prompt (ARD screen "Missing features": a build prompt for each gap). */
function buildPrompt(g: PromptGroup, ctx: RepoContext): string {
  const f = g.findings[0];
  const steps = JSON.parse(f.meta.build) as string[];
  const done = JSON.parse(f.meta.doneWhen) as string[];
  const partial = f.ruleId.startsWith("partial-");
  return [
    `## Build: [${cap(g.severity)}] ${f.meta.feature}`,
    `Repo: ${ctx.repo}  ·  Branch: ${ctx.branch}  ·  Stack: ${ctx.stack}  ·  App type: ${f.meta.appType}`,
    ``,
    `### What is ${partial ? "incomplete" : "missing"}`,
    f.meta.why,
    `Evidence: ${f.evidence}${f.file ? ` (see ${f.file})` : ""}`,
    ...(partial && f.meta.found ? [`Already there: ${f.meta.found}. Build on it rather than starting over.`] : []),
    ``,
    `### What to build`,
    steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    `${steps.length + 1}. Follow the patterns already in this codebase (same folder layout, data access, validation and styling), and add tests for the new behaviour.`,
    ``,
    `### Do not change`,
    DO_NOT_CHANGE.features,
    ``,
    `### Done when`,
    ...done.map((d) => `- ${d}`),
    `- testpilot rescan --module features shows ${f.meta.feature} as Present`,
  ].join("\n");
}

/** Dependencies and structure findings: the remedy comes from each finding's meta. */
function genericPrompt(g: PromptGroup, ctx: RepoContext): string {
  const first = g.findings[0];
  const many = g.findings.length > 1;
  const heading = many ? `${GROUP_TITLES[g.ruleId] ?? g.title} (${g.findings.length})` : g.title;
  const evidence = g.findings
    .slice(0, 20)
    .map((f) => `- ${many ? `${f.title} — ` : ""}${f.file ? location(f) : "repo"}: ${f.evidence.replace(/`/g, "'")}`)
    .join("\n");
  const more = g.findings.length > 20 ? `\n- …and ${g.findings.length - 20} more` : "";
  const whys = [...new Set(g.findings.map((f) => f.meta.why).filter(Boolean))];
  const why = many && g.ruleId === "dep-vulnerable" ? "These dependencies have published security advisories. Severity is lowered one level for dev-only packages." : whys.slice(0, 2).join(" ");
  const steps = [...new Set(g.findings.map((f) => f.meta.fix).filter(Boolean))].slice(0, 20);
  if (g.ruleId === "dep-vulnerable") {
    for (const w of new Set(g.findings.map((f) => f.meta.warning).filter(Boolean))) steps.push(w);
    steps.push("Reinstall to refresh the lockfile, then run the build and tests. If a major-version upgrade is needed, read its changelog and adapt only the affected calls.");
  }
  if (many && first.module === "structure" && g.ruleId !== "duplicate-code") steps.push("Fix one location, check it builds, then apply the same pattern to the rest.");

  return [
    `## Fix: [${cap(g.severity)}] ${heading}`,
    `Repo: ${ctx.repo}  ·  Branch: ${ctx.branch}  ·  Stack: ${ctx.stack}`,
    ``,
    `### What is wrong`,
    why || first.title,
    `Evidence:`,
    evidence + more,
    ``,
    `### What to do`,
    steps.map((s, i) => `${i + 1}. ${s}`).join("\n"),
    ``,
    `### Do not change`,
    DO_NOT_CHANGE[first.module] ?? DO_NOT_CHANGE.structure,
    ``,
    `### Done when`,
    ...(DONE_WHEN[first.module]?.(g) ?? []),
  ].join("\n");
}

function describe(g: PromptGroup): string {
  const f = g.findings[0];
  switch (f.ruleId) {
    case "secret-in-public-env":
      return "A secret is stored in a public-prefixed env variable, so the bundler inlines it into JavaScript that every visitor downloads.";
    case "service-role-in-client":
      return "The Supabase service_role key bypasses every RLS policy, and it is referenced from client-side code, so it can ship in the browser bundle.";
    case "supabase-rls-disabled":
      return "These tables have no row level security, so anyone holding the public anon key can read and modify every row.";
    case "env-file-committed":
      return "An environment file with real configuration is tracked in git, so everyone with repo access (and every fork) has its values.";
    case "firebase-rules-open":
      return "The security rules let any unauthenticated client read and write the data.";
    case "stack-trace-in-response":
      return "Error responses include stack traces, which reveal file paths, library versions and internal logic to attackers.";
    case "secret-in-log":
      return "Secret values are written to logs, where they are stored and visible to anyone with log access.";
    case "cors-wildcard-credentials":
      return "CORS allows any origin while credentials are enabled, letting other sites make authenticated requests on behalf of your users.";
    default:
      return f.inHistoryOnly
        ? `A ${f.meta.provider} credential was committed in the past. It was removed from the code but remains in git history, where anyone with repo access can read it.`
        : `A ${f.meta.provider} credential is hard-coded in the source, so anyone with repo access (and any leaked copy of the code) can use it.`;
  }
}

function snippet(root: string, f: RawFinding, radius = 6): string | null {
  if (!f.file || !f.line || f.inHistoryOnly) return null;
  try {
    const lines = fs.readFileSync(path.join(root, f.file), "utf8").split(/\r?\n/);
    const start = Math.max(0, f.line - 1 - radius);
    const body = lines
      .slice(start, f.line + radius)
      .map((l, i) => `${String(start + i + 1).padStart(4)} | ${l}`)
      .join("\n");
    return scrubSecrets(body);
  } catch {
    return null;
  }
}

const SYSTEM = `You write fix prompts for Claude Code. A QA and security scanner found problems in a repository (leaked secrets, vulnerable dependencies, or code-structure issues). You receive a draft prompt and the surrounding code. Rewrite the draft into one self-contained prompt that a coding agent can follow in one pass.

Keep exactly these sections in this order: "## Fix: [Severity] title", the Repo/Branch/Stack line, "### What is wrong", "### What to do", "### Do not change", "### Done when", and "### Also do manually" when the draft has it. Keep every "Careful:" compatibility warning from the draft, word for word in meaning; never replace it with a plain override. Make "What to do" concrete for this codebase: name the files, the functions, and where the env variable should be read, based on the code shown. Keep it short: numbered steps, no preamble, no closing remarks. Secret values in the input are masked (like sk-...a91F); never try to reconstruct or guess them, and never write any credential value. Output only the prompt in Markdown.`;

export { claudeConfigured, type ClaudeBudget } from "@/lib/claude";

async function claudeRewrite(draft: string, code: string, budget: ClaudeBudget): Promise<string | null> {
  if (budget.remaining < 800) return null;
  const text = await claudeText({
    system: SYSTEM,
    user: `<draft_prompt>\n${draft}\n</draft_prompt>\n\n<code_context>\n${code || "(no code context available)"}\n</code_context>`,
    maxTokens: Math.min(4000, budget.remaining),
    budget,
  });
  if (!text) return null;
  return /^## (Fix|Build):/.test(text.trim()) ? scrubSecrets(text.trim()) : null;
}

export async function generatePrompts(
  findings: RawFinding[],
  ctx: RepoContext,
  budget: ClaudeBudget,
  onProgress?: (done: number, total: number) => void,
  opts: { claude?: boolean } = {},
): Promise<GeneratedPrompt[]> {
  const groups = groupFindings(findings);
  const useClaude = opts.claude !== false && claudeConfigured();
  const out: GeneratedPrompt[] = [];
  for (const [i, g] of groups.entries()) {
    const draft = scrubSecrets(templatePrompt(g, ctx));
    let text = draft;
    let source: "claude" | "template" = "template";
    if (useClaude && ctx.root && (g.severity === "critical" || g.severity === "high")) {
      const code = g.findings
        .slice(0, 5)
        .map((f) => {
          const s = snippet(ctx.root!, f);
          return s ? `--- ${f.file}\n${s}` : "";
        })
        .filter(Boolean)
        .join("\n\n");
      try {
        const rewritten = await claudeRewrite(draft, code, budget);
        if (rewritten) {
          text = rewritten;
          source = "claude";
        }
      } catch (err) {
        console.warn(`[testpilot] Claude prompt failed for ${g.ruleId}: ${err instanceof Error ? err.message : err}`);
      }
    }
    out.push({ module: g.module, ruleId: g.ruleId, severity: g.severity, title: g.findings.length > 1 && g.module !== "secrets" ? (GROUP_TITLES[g.ruleId] ?? g.title) : g.title, text, source, fingerprints: g.findings.map((f) => f.fingerprint) });
    onProgress?.(i + 1, groups.length);
  }
  return out;
}

/** "Download as CLAUDE.md task list": every open prompt, worst first, as checkboxes. */
export function claudeMdTaskList(repo: string, prompts: { severity: string; title: string; prompt_text: string }[]): string {
  return [
    `# TestPilot fix list: ${repo}`,
    ``,
    `Work through these in order. After each one, run the "Done when" checks before moving on.`,
    ``,
    ...prompts.map((p, i) => `- [ ] ${i + 1}. [${cap(p.severity)}] ${p.title}`),
    ``,
    ...prompts.flatMap((p) => [`---`, ``, p.prompt_text, ``]),
  ].join("\n");
}
