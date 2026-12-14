import { claudeJson } from "@/lib/claude";
import { z } from "zod";
import { fingerprint } from "@/lib/mask";
import { scrubSecrets } from "@/lib/prompts";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";
import { APP_TYPE_NAMES, AUTH_SIGNAL, CHECKLIST, detectAppType, evaluate, type AppType, type ItemResult } from "./checklist";
import { findDeadButtons, findDeadForms, findMockRoutes } from "./halfbuilt";

/**
 * ARD module 8, Missing features. Static by default; with a verified target it
 * also checks the 404 status, page meta tags, robots/sitemap and legal links on
 * the running app. Writes the checklist to the module report for the
 * Present / Partial / Missing screen; each gap becomes a finding with a build prompt.
 */

export interface FeatureReport {
  appType: AppType;
  appTypeName: string;
  typeScores: Record<AppType, number>;
  hasAuth: boolean;
  items: ItemResult[];
  halfBuilt: number;
  claude: boolean;
}

const an = (w: string) => (/^[aeiou]/i.test(w) ? `an ${w}` : `a ${w}`);
const LOWER: Record<Severity, Severity> = { critical: "high", high: "medium", medium: "low", low: "low" };
const SOURCE = /\.(m?[jt]sx?|py|vue|svelte|html|sql|md|ya?ml|sh)$/;

async function liveSignals(ctx: ModuleContext, items: Map<string, ItemResult>) {
  const http = ctx.target!.http;
  ctx.stage("Checking the running app");
  const add = (id: string, label: string) => {
    const it = items.get(id);
    if (it && !it.found.includes(label)) {
      it.found.push(label);
      it.where.push(`live: ${label}`);
    }
  };
  let soft404 = false;
  const missingPage = await http.request(`/testpilot-missing-${ctx.seed}-${Date.now() % 1e6}`).catch(() => null);
  const nf = items.get("not-found-page");
  if (missingPage && nf) {
    if (missingPage.status === 404) add("not-found-page", "unknown URLs return 404");
    else if (missingPage.status === 200) {
      nf.note = "Unknown URLs return HTTP 200 (a soft 404), so search engines index error pages.";
      soft404 = true;
    }
  }
  const home = await http.request("/").catch(() => null);
  if (home && home.status < 400) {
    const html = home.text;
    const title = /<title[^>]*>([^<]{2,})<\/title>/i.test(html);
    const desc = /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}/i.test(html) || /<meta[^>]+content=["'][^"']{10,}["'][^>]+name=["']description["']/i.test(html);
    if (title && desc) add("seo-meta", "home page has a title and meta description");
    else {
      const seo = items.get("seo-meta");
      if (seo) seo.note = `The live home page is missing ${[!title && "a <title>", !desc && "a meta description"].filter(Boolean).join(" and ")}.`;
    }
    if (/href=["'][^"']*\/(terms|tos)\b/i.test(html)) add("terms-privacy", "terms page");
    if (/href=["'][^"']*\/privacy\b/i.test(html)) add("terms-privacy", "privacy page");
    if (/(gtag\(|googletagmanager|plausible|posthog|_vercel\/insights|umami)/i.test(html)) add("analytics", "analytics script");
  }
  for (const p of ["/robots.txt", "/sitemap.xml"]) {
    const r = await http.request(p).catch(() => null);
    if (r?.status === 200 && r.text.length > 10 && !/<html/i.test(r.text)) add("seo-meta", "robots.txt or sitemap");
  }
  for (const item of CHECKLIST) {
    const it = items.get(item.id)!;
    it.found = [...new Set(it.found)];
    it.lacking = item.signals.map((s) => s.label).filter((l) => !it.found.includes(l));
    it.status = it.found.length >= item.full ? "present" : it.found.length ? "partial" : "missing";
    if (it.id === "not-found-page" && soft404 && it.status === "present") it.status = "partial";
  }
}

const Review = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      status: z.enum(["present", "partial", "missing"]),
      note: z.string().describe("One sentence: what you saw that decides it. Under 160 characters."),
    }),
  ),
});

const SYSTEM = `You check whether a web app has standard product features. You get the app type, the file tree, a heuristic checklist result for each feature, and excerpts of the files the heuristics matched. Correct the status where the evidence shows the heuristic is wrong (for example a 'reset password' string that is only a TODO, or search done client-side over a fixed list). Return only items whose status you change or where a short note adds something specific. Secret values are masked; never reconstruct them.`;

async function claudeCheck(ctx: ModuleContext, report: FeatureReport) {
  const { budget } = ctx.claude;
  if (!ctx.claude.enabled || budget.remaining < 3000) return false;
  ctx.stage("Claude feature review");
  const excerpts = [...new Set(report.items.flatMap((i) => i.where.filter((w) => !w.startsWith("live:"))))]
    .slice(0, 25)
    .map((f) => `<file path="${f}">\n${scrubSecrets((ctx.read(f) ?? "").slice(0, 2500))}\n</file>`)
    .join("\n");
  const res = await claudeJson({
    system: SYSTEM,
    schema: Review,
    maxTokens: Math.min(3000, budget.remaining),
    effort: "low",
    budget,
    user: `App type: ${report.appTypeName}. Has sign-in: ${report.hasAuth}.\n\n<file_tree>\n${ctx.files.slice(0, 400).join("\n")}\n</file_tree>\n\n<checklist>\n${JSON.stringify(report.items.map(({ id, name, status, found, lacking }) => ({ id, name, status, found, lacking })))}\n</checklist>\n\n<excerpts>\n${excerpts}\n</excerpts>`,
  });
  if (!res) return false;
  for (const r of res.items) {
    const it = report.items.find((i) => i.id === r.id);
    if (!it) continue;
    it.status = r.status;
    it.note = scrubSecrets(r.note).slice(0, 200);
  }
  return true;
}

export const featuresModule: ScanModule = {
  id: "features",
  name: "Missing features",
  description: "Checklist per app type: password reset, email verification, roles, pagination, search, empty/loading/error states, 404, audit log, export, backups, analytics, SEO, terms/privacy, settings, notifications; plus buttons with no handler, routes returning mock data, forms that never save",
  usesTarget: true,
  async run(ctx) {
    ctx.stage("Reading the codebase");
    const files = ctx.files.filter((f) => SOURCE.test(f) || /(^|\/)(robots|sitemap)\./.test(f));
    const code = files.filter((f) => /\.(m?[jt]sx?|py|vue|svelte)$/.test(f) && !/(^|\/)(node_modules|tests?|__tests__)\/|\.(test|spec)\./.test(f));
    const corpus = code.slice(0, 600).map((f) => ctx.read(f) ?? "").join("\n");
    const { type, scores } = detectAppType(corpus, ctx.files);
    const hasAuth = AUTH_SIGNAL.test(corpus);

    ctx.stage("Checking the feature list");
    const items = new Map<string, ItemResult>();
    for (const item of CHECKLIST) items.set(item.id, evaluate(item, type, hasAuth, files, ctx.read));
    if (ctx.target) await liveSignals(ctx, items).catch(() => undefined);

    ctx.stage("Looking for half-built features");
    const half = code.flatMap((f) => {
      const t = ctx.read(f);
      return t ? [...findDeadButtons(f, t), ...findDeadForms(f, t), ...findMockRoutes(f, t)] : [];
    });

    const report: FeatureReport = { appType: type, appTypeName: APP_TYPE_NAMES[type], typeScores: scores, hasAuth, items: [...items.values()], halfBuilt: half.length, claude: false };
    try {
      report.claude = await claudeCheck(ctx, report);
    } catch (e) {
      console.warn(`[testpilot] Claude feature review failed: ${e instanceof Error ? e.message : e}`);
    }
    ctx.report(report);

    const findings: RawFinding[] = [];
    for (const it of report.items) {
      if (!it.importance || it.status === "present") continue;
      const def = CHECKLIST.find((c) => c.id === it.id)!;
      const partial = it.status === "partial";
      findings.push({
        module: "features",
        ruleId: `${partial ? "partial" : "missing"}-${it.id}`,
        severity: partial ? LOWER[it.importance] : it.importance,
        title: `${partial ? "Incomplete" : "Missing"}: ${it.name}`,
        file: it.where.find((w) => !w.startsWith("live:")) ?? null,
        line: null,
        commit: null,
        inHistoryOnly: false,
        evidence: it.note ?? (partial ? `Has ${it.found.join(", ")}; lacks ${it.lacking.join(", ")}` : `No ${it.lacking.join(" or ")} found for ${an(APP_TYPE_NAMES[type])} app`),
        fingerprint: fingerprint("features", it.id, partial ? "partial" : "missing"),
        meta: { why: def.why, build: JSON.stringify(def.build), doneWhen: JSON.stringify(def.doneWhen), feature: it.name, appType: APP_TYPE_NAMES[type], found: it.found.join(", ") },
      });
    }
    const META = {
      "button-no-handler": { sev: "medium" as Severity, title: "Button does nothing", why: "Users click a button that looks finished but nothing happens.", fix: "Wire the button to its action (or remove it until the feature exists) and show feedback while it runs." },
      "form-not-saving": { sev: "high" as Severity, title: "Form does not save", why: "The form accepts input and looks submitted, but the data is never sent or stored.", fix: "Send the form data to a server route or server action that validates and saves it, then show success or the error." },
      "mock-data-route": { sev: "high" as Severity, title: "Route returns mock data", why: "This endpoint returns hard-coded sample data in production instead of real records.", fix: "Read the data from the database or upstream API (with the user's permissions applied), and move the sample data to a test fixture." },
    };
    for (const h of half) {
      const m = META[h.rule];
      findings.push({
        module: "features",
        ruleId: h.rule,
        severity: m.sev,
        title: m.title,
        file: h.file,
        line: h.line,
        commit: null,
        inHistoryOnly: false,
        evidence: scrubSecrets(h.evidence).slice(0, 240),
        fingerprint: fingerprint("features", h.rule, h.file, h.key),
        meta: { why: m.why, fix: m.fix },
      });
    }
    const gaps = report.items.filter((i) => i.importance && i.status !== "present");
    ctx.summary(
      `Looks like ${an(APP_TYPE_NAMES[type])} app${hasAuth ? " with sign-in" : " (no sign-in found)"}. ${report.items.filter((i) => i.importance && i.status === "present").length} of ${report.items.filter((i) => i.importance).length} expected features present, ${gaps.filter((g) => g.status === "partial").length} partial, ${gaps.filter((g) => g.status === "missing").length} missing. ${half.length} half-built feature${half.length === 1 ? "" : "s"}.${ctx.target ? " Checked the live app too." : ""}${report.claude ? " Claude reviewed the checklist." : ""}`,
    );
    return findings;
  },
};
