import fs from "node:fs";
import path from "node:path";
import AxeBuilder from "@axe-core/playwright";
import type { Page } from "playwright";
import { fingerprint } from "@/lib/mask";
import { crawl, launch, slug, targetContext } from "@/lib/live/browser";
import { visionReview } from "@/lib/scan/ui/vision";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";

const MAX_PAGES = 8;
export const WIDTHS = [
  { w: 375, h: 812, name: "mobile" },
  { w: 768, h: 1024, name: "tablet" },
  { w: 1440, h: 900, name: "desktop" },
] as const;

interface Layout {
  overflow: { by: number; culprit: string } | null;
  smallTargets: { count: number; examples: string[] };
  overlaps: string[];
  brokenImages: string[];
  fonts: string[];
  fontSizes: number;
}

/**
 * Runs in the page. Passed as source text, not a function: the TypeScript runner
 * wraps named functions in a helper (__name) that does not exist in the browser.
 */
const MEASURE_LAYOUT = `(() => {
  const vw = document.documentElement.clientWidth;
  const desc = (e) => {
    const el = e;
    const t = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("alt") || "").replace(/\\s+/g, " ").trim().slice(0, 30);
    return \`\${el.tagName.toLowerCase()}\${el.id ? \`#\${el.id}\` : el.classList[0] ? \`.\${el.classList[0]}\` : ""}\${t ? \` "\${t}"\` : ""}\`;
  };
  let overflow = null;
  const sw = document.documentElement.scrollWidth;
  if (sw > vw + 1) {
    let culprit = "";
    let widest = 0;
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1 && r.width > widest && r.width < sw + 1) {
        widest = r.width;
        culprit = desc(el);
      }
    }
    overflow = { by: sw - vw, culprit };
  }
  const interactive = [...document.querySelectorAll("a[href],button,input:not([type=hidden]),select,textarea,[role=button]")].filter((e) => {
    const r = e.getBoundingClientRect();
    const s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  });
  // WCAG 2.2 AA target size: at least 24x24 CSS px (inline text links are exempt).
  const small = interactive.filter((e) => {
    const r = e.getBoundingClientRect();
    const inline = e.tagName === "A" && getComputedStyle(e).display === "inline";
    return !inline && (r.width < 24 || r.height < 24);
  });
  const overlaps = [];
  // Inline text links that wrap have line-spanning boxes; compare only boxed controls.
  const rects = interactive.filter((e) => getComputedStyle(e).display !== "inline").slice(0, 150).map((e) => ({ e, r: e.getBoundingClientRect() }));
  for (let i = 0; i < rects.length && overlaps.length < 5; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i];
      const b = rects[j];
      if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
      const x = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
      const y = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (x > 8 && y > 8 && x * y > 0.3 * Math.min(a.r.width * a.r.height, b.r.width * b.r.height)) {
        overlaps.push(\`\${desc(a.e)} overlaps \${desc(b.e)}\`);
        break;
      }
    }
  }
  const brokenImages = [...document.images].filter((i) => i.complete && i.naturalWidth === 0 && i.src).map((i) => i.src.split("/").pop().slice(0, 60));
  const fonts = new Set();
  const sizes = new Set();
  for (const el of document.body.querySelectorAll("p,span,a,li,h1,h2,h3,h4,h5,h6,button,label,td,th,input")) {
    if (!el.innerText?.trim()) continue;
    const s = getComputedStyle(el);
    fonts.add(s.fontFamily.split(",")[0].replace(/["']/g, "").trim());
    sizes.add(Math.round(parseFloat(s.fontSize)));
  }
  return { overflow, smallTargets: { count: small.length, examples: small.slice(0, 4).map(desc) }, overlaps, brokenImages, fonts: [...fonts], fontSizes: sizes.size };
})()`;

async function webVitals(page: Page): Promise<{ lcp: number | null; cls: number }> {
  return page.evaluate(`new Promise((resolve) => {
    let lcp = null;
    let cls = 0;
    new PerformanceObserver((l) => { const e = l.getEntries(); lcp = e.length ? e[e.length - 1].startTime : lcp; }).observe({ type: "largest-contentful-paint", buffered: true });
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) cls += e.value; }).observe({ type: "layout-shift", buffered: true });
    setTimeout(() => resolve({ lcp, cls }), 600);
  })`) as Promise<{ lcp: number | null; cls: number }>;
}

/** The focused element after a Tab press (string script: see MEASURE_LAYOUT). */
const FOCUS_PROBE = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return null;
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const label = (el.innerText || el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("href") || "").trim().replace(/\\s+/g, " ").slice(0, 30);
  return { key: el.tagName.toLowerCase() + ":" + label + ":" + Math.round(r.top + scrollY), tag: el.tagName.toLowerCase(), label, y: Math.round(r.top + scrollY), x: Math.round(r.left), visible: (cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow && cs.boxShadow !== "none") };
})()`;

/** Spacing values in use (margins, paddings, gaps) for the design-token check. */
const SPACING = `(() => {
  const vals = new Map();
  for (const el of Array.from(document.querySelectorAll("body *")).slice(0, 1500)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cs = getComputedStyle(el);
    for (const p of ["marginTop", "marginBottom", "marginLeft", "marginRight", "paddingTop", "paddingBottom", "paddingLeft", "paddingRight", "rowGap", "columnGap"]) {
      const v = Math.round(parseFloat(cs[p]));
      if (v > 0 && v < 200) vals.set(v, (vals.get(v) || 0) + 1);
    }
  }
  return Array.from(vals.entries());
})()`;

interface FocusStop { key: string; tag: string; label: string; y: number; x: number; visible: boolean }

/** Tab through the page: focus order that jumps backwards, focus that is never shown, focus traps. */
export function judgeFocus(stops: FocusStop[]): { backJumps: string[]; invisible: string[]; trapped: boolean } {
  const backJumps: string[] = [];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1];
    const b = stops[i];
    // Moving back up the page by more than a screen-third, other than wrapping to the top at the end.
    if (b.y < a.y - 250 && b.y > 120) backJumps.push(`${a.tag} "${a.label}" (y ${a.y}) -> ${b.tag} "${b.label}" (y ${b.y})`);
  }
  const invisible = [...new Set(stops.filter((s) => !s.visible).map((s) => `${s.tag} "${s.label}"`))];
  const keys = stops.map((s) => s.key);
  const trapped = stops.length >= 10 && new Set(keys.slice(-8)).size <= 2;
  return { backJumps, invisible, trapped };
}

/** Distinct spacing values off a 4px grid: many means no shared spacing tokens. */
export function offGridSpacing(vals: [number, number][]): number[] {
  return vals.filter(([v, n]) => v % 4 !== 0 && v !== 1 && v !== 2 && n >= 2).map(([v]) => v).sort((a, b) => a - b);
}

const IMPACT: Record<string, Severity> = { critical: "high", serious: "medium", moderate: "low", minor: "low" };

/** Per-page a11y score: 100 minus weighted violations (critical 15, serious 8, moderate 3, minor 1), floor 0. */
export function a11yScore(violations: { impact?: string | null; nodes: unknown[] }[]): number {
  const w: Record<string, number> = { critical: 15, serious: 8, moderate: 3, minor: 1 };
  return Math.max(0, 100 - violations.reduce((a, v) => a + (w[v.impact ?? "minor"] ?? 1) * Math.min(3, v.nodes.length), 0));
}

/** Outline failing elements and tag them with the rule id (string script). */
const ANNOTATE = `(targets) => {
  targets.forEach((t, i) => {
    let el = null;
    try { el = document.querySelector(t.sel); } catch (e) {}
    if (!el) return;
    el.style.outline = "3px solid #e11d48";
    el.style.outlineOffset = "2px";
    const r = el.getBoundingClientRect();
    const tag = document.createElement("div");
    tag.textContent = (i + 1) + " " + t.id;
    tag.style.cssText = "position:absolute;z-index:2147483647;background:#e11d48;color:#fff;font:11px/1.3 sans-serif;padding:1px 4px;border-radius:3px;pointer-events:none";
    tag.style.left = Math.max(0, r.left + scrollX) + "px";
    tag.style.top = Math.max(0, r.top + scrollY - 16) + "px";
    document.body.appendChild(tag);
  });
}`;

export async function runUi(ctx: ModuleContext): Promise<RawFinding[]> {
  const t = ctx.target!;
  const findings: RawFinding[] = [];
  const add = (ruleId: string, severity: Severity, title: string, where: string, evidence: string, why: string, fix: string, key = "") =>
    findings.push({ module: "ui", ruleId, severity, title, file: where, line: null, commit: null, inHistoryOnly: false, evidence: evidence.slice(0, 400), fingerprint: fingerprint("ui", ruleId, where, key), meta: { why, fix } });

  const browser = await launch(t);
  const shots: { path: string; width: number; file: string }[] = [];
  const axeByRule = new Map<string, { impact: string; help: string; url: string; pages: Map<string, number>; example: string }>();
  let pagesTested = 0;
  const pageA11y = new Map<string, number>();
  const annotated: { path: string; file: string; issues: number }[] = [];
  try {
    ctx.stage("Finding pages");
    const finder = await targetContext(browser, t);
    const pages = (await crawl(finder, t, { max: MAX_PAGES, stage: ctx.stage })).filter((p) => p.status > 0 && p.status < 400);
    await finder.close();

    for (const { w, h, name } of WIDTHS) {
      const bc = await targetContext(browser, t, { viewport: { width: w, height: h }, isMobile: w < 768, hasTouch: w < 768 });
      for (const p of pages) {
        ctx.stage(`${name} ${w}px: ${p.path}`);
        const page = await bc.newPage();
        try {
          await page.goto(p.url, { waitUntil: "load", timeout: 20_000 });
          await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
          const file = `${slug(p.path)}-${w}.jpg`;
          await page.screenshot({ path: path.join(ctx.artifacts.dir, file), type: "jpeg", quality: 60, fullPage: true, clip: undefined }).catch(() => undefined);
          shots.push({ path: p.path, width: w, file });
          const lay = (await page.evaluate(MEASURE_LAYOUT)) as Layout;
          if (lay.overflow && w < 1440) add("horizontal-overflow", "medium", `Page scrolls sideways at ${w}px`, p.path, `Content is ${lay.overflow.by}px wider than the ${w}px screen; widest culprit: ${lay.overflow.culprit}`, "On phones the page wobbles sideways and content is cut off.", "Find the fixed-width element and use max-width: 100%, flex-wrap, or overflow-x: auto on tables and code blocks.", String(w));
          // Tap-target size is covered by axe-core's WCAG 2.2 "target-size" rule below.
          if (lay.overlaps.length) add("overlapping-controls", "low", `Controls overlap at ${w}px`, p.path, lay.overlaps.slice(0, 3).join("; "), "Overlapping elements hide each other and steal clicks.", "Check the layout at this width; fix absolute positioning or negative margins.", String(w));
          if (w === 1440) {
            if (lay.brokenImages.length) add("broken-image", "medium", "Broken images", p.path, `Images that failed to load: ${lay.brokenImages.slice(0, 4).join(", ")}`, "Users see empty boxes or broken-image icons.", "Fix the image paths or remove the references.");
            if (lay.fonts.length > 3) add("too-many-fonts", "low", "Too many font families", p.path, `${lay.fonts.length} font families: ${lay.fonts.slice(0, 6).join(", ")}`, "Mixed fonts look inconsistent and slow the page.", "Use the design system's font tokens (usually 1-2 families).");
            if (lay.fontSizes > 10) add("inconsistent-type-scale", "low", "Inconsistent text sizes", p.path, `${lay.fontSizes} different font sizes on one page`, "Too many sizes make the hierarchy hard to read.", "Map text to a small type scale (e.g. 6-8 sizes) in the theme.");
            const v = await webVitals(page).catch(() => ({ lcp: null, cls: 0 }));
            if (v.lcp && v.lcp > 2500) add("slow-lcp", v.lcp > 4000 ? "medium" : "low", "Main content paints slowly", p.path, `Largest Contentful Paint ${Math.round(v.lcp)} ms (good is under 2500)`, "Users stare at a blank or half-loaded page.", "Optimise the hero image (size, format, priority), cut render-blocking scripts, and cache the data the page needs.");
            // Keyboard: Tab through up to 30 stops.
            const stops: FocusStop[] = [];
            await page.mouse.click(1, 1).catch(() => undefined);
            for (let k = 0; k < 30; k++) {
              await page.keyboard.press("Tab");
              const st = (await page.evaluate(FOCUS_PROBE).catch(() => null)) as FocusStop | null;
              if (st) stops.push(st);
            }
            const fj = judgeFocus(stops);
            if (fj.backJumps.length >= 1) add("focus-order", "medium", "Keyboard focus jumps around the page", p.path, `Tab order goes back up the page: ${fj.backJumps.slice(0, 2).join("; ")}`, "Keyboard and screen-reader users lose their place (WCAG 2.4.3 Focus Order).", "Remove positive tabindex values and keep the DOM order the same as the visual order.");
            if (fj.invisible.length >= 3) add("focus-not-visible", "medium", "Keyboard focus is invisible", p.path, `${fj.invisible.length} focusable elements show no outline when focused, e.g. ${fj.invisible.slice(0, 3).join(", ")}`, "Keyboard users cannot see where they are (WCAG 2.4.7 Focus Visible).", "Do not remove outlines without a replacement: add a :focus-visible style (outline or ring) to links, buttons and inputs.");
            if (fj.trapped) add("focus-trap", "high", "Keyboard focus gets stuck", p.path, `Tab keeps cycling between ${new Set(stops.slice(-8).map((x) => x.label)).size} element(s)`, "Keyboard users cannot leave this part of the page (WCAG 2.1.2 No Keyboard Trap).", "Let Tab move on past the widget, or only trap focus inside an open modal with an Escape key.");
            const off = offGridSpacing((await page.evaluate(SPACING).catch(() => [])) as [number, number][]);
            if (off.length > 5) add("inconsistent-spacing", "low", "Spacing does not follow a scale", p.path, `${off.length} spacing values off the 4px grid: ${off.slice(0, 10).join(", ")} px`, "Ad-hoc spacing makes screens look uneven and is hard to keep consistent.", "Use the theme's spacing tokens (multiples of 4px, e.g. Tailwind's spacing scale) instead of one-off values.");
            if (v.cls > 0.1) add("layout-shift", v.cls > 0.25 ? "medium" : "low", "Content jumps while loading", p.path, `Cumulative Layout Shift ${v.cls.toFixed(2)} (good is under 0.1)`, "Things move under the user's finger as the page loads.", "Reserve space for images, ads and late content (width/height or aspect-ratio).");
          }
          if (w === 1440 || w === 375) {
            const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
            pageA11y.set(p.path, Math.min(pageA11y.get(p.path) ?? 100, a11yScore(res.violations)));
            if (w === 1440 && res.violations.length) {
              // Annotated screenshot: every failing element outlined in red with its rule id.
              const targets = res.violations.flatMap((v) => v.nodes.slice(0, 8).map((n) => ({ sel: String(n.target[0] ?? ""), id: v.id })));
              await page.evaluate(ANNOTATE, targets).catch(() => undefined);
              const afile = `${slug(p.path)}-1440-annotated.jpg`;
              await page.screenshot({ path: path.join(ctx.artifacts.dir, afile), type: "jpeg", quality: 60, fullPage: true }).catch(() => undefined);
              annotated.push({ path: p.path, file: afile, issues: targets.length });
            }
            for (const v of res.violations) {
              const e = axeByRule.get(v.id) ?? { impact: v.impact ?? "minor", help: v.help, url: v.helpUrl, pages: new Map<string, number>(), example: v.nodes[0]?.target.join(" ") ?? "" };
              // Same page at two widths: count its elements once (the larger count).
              e.pages.set(p.path, Math.max(e.pages.get(p.path) ?? 0, v.nodes.length));
              axeByRule.set(v.id, e);
            }
          }
          if (w === 1440) pagesTested++;
        } catch (e) {
          add("page-unreachable", "low", "Page could not be checked", p.path, `${name}: ${String(e).split("\n")[0].slice(0, 150)}`, "The page did not load in time.", "Check that the page loads within 20 seconds.", String(w));
        } finally {
          await page.close();
        }
      }
      await bc.close();
    }
  } finally {
    await browser.close();
  }

  for (const [id, v] of axeByRule) {
    const severity = id === "color-contrast" ? "medium" : (IMPACT[v.impact] ?? "low");
    const nodes = [...v.pages.values()].reduce((a, b) => a + b, 0);
    add(`a11y-${id}`, severity, `Accessibility: ${v.help}`, [...v.pages.keys()][0], `${nodes} element(s) on ${v.pages.size} page(s) (${[...v.pages.keys()].slice(0, 4).join(", ")}), e.g. ${v.example}`, `Fails WCAG check "${id}" (axe-core, impact: ${v.impact}). ${v.url}`, `Fix every element axe lists for "${id}"; ${v.help.toLowerCase()}.`);
  }

  // Claude vision review of the main pages (optional).
  const review = await visionReview(ctx, shots).catch(() => null);
  if (review) findings.push(...review.findings);

  fs.writeFileSync(path.join(ctx.artifacts.dir, "screenshots.json"), JSON.stringify(shots.map((s) => ({ ...s, url: ctx.artifacts.url(s.file) }))));
  const a11y = Object.fromEntries(pageA11y);
  ctx.report({ a11y, annotated: annotated.map((a) => ({ ...a, url: ctx.artifacts.url(a.file) })) });
  ctx.summary(
    [`Checked ${pagesTested} page${pagesTested === 1 ? "" : "s"} at 375, 768 and 1440 px with axe-core and layout checks; ${shots.length} screenshots saved.`, review?.summary].filter(Boolean).join("\n\n"),
  );
  return findings;
}

export const uiModule: ScanModule = {
  id: "ui",
  name: "UI and a11y",
  description: "Screenshots every page at 375, 768 and 1440 px; axe-core accessibility with annotated screenshots and a per-page a11y score, keyboard focus order and visibility, sideways scrolling, tap targets, overlaps, broken images, fonts and spacing tokens, LCP/CLS, and an optional Claude vision review",
  needsTarget: true,
  run: runUi,
};
