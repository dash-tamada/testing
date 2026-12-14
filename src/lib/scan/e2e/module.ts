import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { fingerprint } from "@/lib/mask";
import { scrubSecrets } from "@/lib/prompts";
import { maskPII } from "@/lib/live/http";
import { makeFaker, valueFor, type FieldType } from "@/lib/live/dummy";
import { crawl, findLoginUrl, launch, launchEngine, MOBILE, targetContext, tryLogin, type CrawledPage, type Engine } from "@/lib/live/browser";
import { outline, planFlows, runFlow, type PageOutline } from "@/lib/scan/e2e/plans";
import type { Severity } from "@/lib/db";
import { scrubCreds, type Credential } from "@/lib/targets";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";

const MAX_PAGES = 20;
const MAX_FORMS = 6;

export async function runE2e(ctx: ModuleContext): Promise<RawFinding[]> {
  const t = ctx.target!;
  const findings: RawFinding[] = [];
  const add = (ruleId: string, severity: Severity, title: string, where: string, evidence: string, why: string, fix: string, key = "") =>
    findings.push({
      module: "e2e",
      ruleId,
      severity,
      title,
      file: where,
      line: null,
      commit: null,
      inHistoryOnly: false,
      evidence: scrubCreds(maskPII(scrubSecrets(evidence)), t.credentials).slice(0, 400),
      fingerprint: fingerprint("e2e", ruleId, where, key),
      meta: { why, fix },
    });

  const notes: string[] = [];
  const browser = await launch(t);
  try {
    // ---- 1. Anonymous crawl, traced ----
    ctx.stage("Crawling pages");
    // The crawl is captured in a trace; videos are kept for login and user flows.
    const anon = await targetContext(browser, t, { viewport: { width: 1280, height: 720 } });
    await anon.tracing.start({ screenshots: true, snapshots: true });
    const outlines: PageOutline[] = [];
    const pages = await crawl(anon, t, {
      max: MAX_PAGES,
      stage: ctx.stage,
      onPage: async (p, page) => {
        if (outlines.length < 10 && p.status < 400) outlines.push({ path: p.path, ...(await outline(page).catch(() => ({ title: "", headings: [], actions: [], fields: [] }))) });
      },
    });
    pageFindings(pages, add);
    notes.push(`Crawled ${pages.length} page${pages.length === 1 ? "" : "s"}.`);

    // ---- 2. Forms with dummy data (staging only) ----
    if (t.isProduction) notes.push("Form submissions skipped: target is marked as production.");
    else {
      ctx.stage("Submitting forms with dummy data");
      const tested = await formTests(anon, pages, ctx, add);
      notes.push(`Submitted ${tested} form${tested === 1 ? "" : "s"} with dummy data.`);
    }
    await anon.tracing.stop({ path: path.join(ctx.artifacts.dir, "trace-anonymous.zip") });
    await anon.close();

    // ---- 3. Login with each form test login ----
    const formCreds = t.credentials.filter((c): c is Extract<Credential, { kind: "form" }> => c.kind === "form");
    let loggedIn: Extract<Credential, { kind: "form" }> | undefined;
    if (formCreds.length) {
      const probe = await targetContext(browser, t);
      const loginUrl = await findLoginUrl(probe, t, pages);
      await probe.close();
      if (!loginUrl) {
        add("login-page-missing", "medium", "No login page found", "/login", `No page with a password field among ${pages.length} crawled pages or common login paths`, "Test logins were set but there is nowhere to use them.", "Link the sign-in page from the home page, or check the target URL.");
      } else {
        for (const cred of formCreds) {
          ctx.stage(`Logging in as ${cred.label}`);
          const lc = await targetContext(browser, t, { recordVideo: { dir: path.join(ctx.artifacts.dir, "video"), size: { width: 1280, height: 720 } } });
          // No Playwright trace here: traces record typed values, request bodies and cookies,
          // which would put the test password and session on disk. The video shows password fields masked.
          const page = await lc.newPage();
          const r = await tryLogin(page, loginUrl, cred).catch((e) => ({ ok: false, detail: String(e).split("\n")[0], landedOn: loginUrl }));
          const loginPath = new URL(loginUrl).pathname;
          if (cred.role === "disabled") {
            if (r.ok) add("disabled-user-login", "high", "A disabled account can still log in", loginPath, `Test login "${cred.label}" (disabled) signed in and ${r.detail.toLowerCase()}`, "Blocking a user does not actually stop them.", "Check the account's disabled/banned flag during sign-in and on every session refresh.", cred.label);
          } else if (!r.ok) {
            add("login-fails", "high", "Login with a test account fails", loginPath, `Test login "${cred.label}": ${r.detail}`, "Users cannot get in, or the login flow is broken.", "Reproduce with the test account; check the auth handler and error messages.", cred.label);
          } else {
            loggedIn ??= cred;
            await page.screenshot({ path: path.join(ctx.artifacts.dir, `after-login-${cred.role}.jpg`), type: "jpeg", quality: 60 });
            ctx.stage("Crawling pages after login");
            const authed = await crawl(lc, t, { max: 10, start: [r.landedOn], skip: new Set(pages.map((x) => x.path)), stage: ctx.stage });
            pageFindings(authed, add, "logged in");
            notes.push(`Logged in as ${cred.label} and crawled ${authed.length} more page${authed.length === 1 ? "" : "s"}.`);
          }
          await page.close();
          await lc.close();
        }
      }
    } else notes.push("No form test login: login flow not tested.");

    // ---- 4. Claude-written user flows (optional) ----
    const flows = await planFlows(ctx, outlines, !!loggedIn).catch((e) => {
      notes.push(`Claude flows skipped: ${String(e).split("\n")[0].slice(0, 100)}`);
      return [];
    });
    if (flows.length) {
      let passed = 0;
      for (const flow of flows) {
        ctx.stage(`Flow: ${flow.name}`);
        const fc = await targetContext(browser, t, { recordVideo: { dir: path.join(ctx.artifacts.dir, "video") } });
        const page = await fc.newPage();
        await page.goto(t.url, { timeout: 20_000 }).catch(() => undefined);
        const fail = await runFlow(page, t.origin, flow, loggedIn, ctx.seed);
        if (fail) {
          await page.screenshot({ path: path.join(ctx.artifacts.dir, `flow-${slugify(flow.name)}.jpg`), type: "jpeg", quality: 60 }).catch(() => undefined);
          add("flow-failed", "medium", `User flow failed: ${flow.name}`, `flow: ${flow.name}`, `Step ${fail.step}: ${fail.detail}`, "A main user journey breaks partway.", "Run the flow by hand on staging and fix the step that fails.", flow.name);
        } else passed++;
        await page.close();
        await fc.close();
      }
      notes.push(`Claude flows: ${passed}/${flows.length} passed.`);
    }

    // ---- 5. Other browsers and a mobile viewport: errors that only happen there ----
    const seen = new Map(pages.map((p) => [p.path, new Set([...p.pageErrors, ...p.failedRequests, `status:${p.status}`])]));
    const variants: { name: string; engine: Engine; mobile: boolean }[] = [
      { name: "mobile Chromium (Pixel 7)", engine: "chromium", mobile: true },
      ...(t.browsers.includes("firefox") ? [{ name: "Firefox", engine: "firefox" as Engine, mobile: false }] : []),
      ...(t.browsers.includes("webkit") ? [{ name: "WebKit (Safari)", engine: "webkit" as Engine, mobile: false }, { name: "mobile WebKit (iPhone 14)", engine: "webkit" as Engine, mobile: true }] : []),
    ];
    const ran: string[] = [];
    for (const v of variants) {
      ctx.stage(`Crawling in ${v.name}`);
      let b = browser;
      try {
        if (v.engine !== "chromium") b = await launchEngine(v.engine, t);
        const vc = await targetContext(b, t, v.mobile ? { ...MOBILE[v.engine as "chromium" | "webkit"] } : { viewport: { width: 1280, height: 720 } });
        const vp = await crawl(vc, t, { max: 8, stage: ctx.stage });
        await vc.close();
        ran.push(v.name);
        for (const p of vp) {
          const known = seen.get(p.path) ?? new Set<string>();
          const fresh = [...p.pageErrors, ...p.failedRequests].filter((x) => !known.has(x));
          const newStatus = p.status >= 500 && !known.has(`status:${p.status}`);
          if (fresh.length || newStatus) {
            add("browser-only-error", "medium", `Page breaks only in ${v.name}`, p.path, `${v.name}: ${newStatus ? `HTTP ${p.status}` : fresh.slice(0, 2).join(" | ")} (not seen in desktop Chromium)`,
              v.mobile ? "Mobile visitors hit an error that desktop testing does not show." : "Users of this browser hit an error that Chromium does not show.",
              v.mobile ? "Reproduce with the browser's device emulation; check code that depends on viewport size, touch events or user-agent sniffing." : "Reproduce in that browser; check for non-standard APIs, date parsing and CSS features it lacks, and add a polyfill or fallback.", v.name);
          }
        }
      } catch (e) {
        notes.push(`${v.name} skipped: ${String(e instanceof Error ? e.message : e).split("\n")[0].slice(0, 120)}.`);
      } finally {
        if (b !== browser) await b.close().catch(() => undefined);
      }
    }
    if (ran.length) notes.push(`Also crawled in ${ran.join(", ")}.`);
  } finally {
    await browser.close();
  }
  const videos = fs.existsSync(path.join(ctx.artifacts.dir, "video")) ? fs.readdirSync(path.join(ctx.artifacts.dir, "video")).length : 0;
  ctx.summary(`${notes.join(" ")} ${videos} video${videos === 1 ? "" : "s"} saved; the anonymous crawl also has a Playwright trace (npx playwright show-trace). Logged-in sessions are not traced, so test passwords and cookies never reach disk.`);
  return findings;
}

type Add = (ruleId: string, severity: Severity, title: string, where: string, evidence: string, why: string, fix: string, key?: string) => void;

function pageFindings(pages: CrawledPage[], add: Add, label = "") {
  const sfx = label ? ` (${label})` : "";
  for (const p of pages) {
    if (p.status >= 500) add("page-5xx", "high", `Page returns a server error${sfx}`, p.path, `GET ${p.path} -> HTTP ${p.status}${p.from ? `, linked from ${new URL(p.from).pathname}` : ""}`, "Users hit an error page.", "Check the server logs for this route and handle the failing case.");
    else if (p.status === 404 && p.from) add("broken-link", "medium", "Broken internal link", p.path, `${new URL(p.from).pathname} links to ${p.path}, which returns 404`, "Users following the link reach a dead end.", "Fix or remove the link, or add the missing page.");
    if (p.pageErrors.length) add("js-error", "medium", `Uncaught JavaScript error${sfx}`, p.path, p.pageErrors.slice(0, 2).join(" | "), "Part of the page may not work after the error.", "Reproduce in the browser console and fix the thrown error; add an error boundary.");
    if (p.consoleErrors.length && !p.pageErrors.length) add("console-error", "low", `Console errors on page${sfx}`, p.path, `${p.consoleErrors.length} console error(s): ${p.consoleErrors[0]}`, "Errors in the console often mean a broken feature or failed request.", "Open the page with devtools and fix each logged error.");
    if (p.failedRequests.length) add("failed-request", "medium", `Requests from the page fail${sfx}`, p.path, [...new Set(p.failedRequests)].slice(0, 4).join(", "), "Data or assets the page needs are missing or erroring.", "Fix the failing endpoints or remove references to missing assets.");
  }
}

const SKIP_FORM = /search|newsletter|card|payment|checkout|delete|remove/i;

async function formTests(context: BrowserContext, pages: CrawledPage[], ctx: ModuleContext, add: Add): Promise<number> {
  const f = makeFaker(ctx.seed);
  let tested = 0;
  for (const p of pages.filter((x) => x.forms > 0 && x.status < 400 && !x.hasPasswordField)) {
    if (tested >= MAX_FORMS) break;
    const page = await context.newPage();
    try {
      await page.goto(p.url, { waitUntil: "load", timeout: 20_000 });
      const count = await page.locator("form").count();
      for (let i = 0; i < count && tested < MAX_FORMS; i++) {
        if (i > 0) await page.goto(p.url, { waitUntil: "load", timeout: 20_000 });
        const form = page.locator("form").nth(i);
        const desc = await form.evaluate((el) => `${el.getAttribute("action") ?? ""} ${el.id} ${el.className} ${el.getAttribute("role") ?? ""} ${el.textContent?.slice(0, 200)}`);
        if (SKIP_FORM.test(desc) || (await form.locator("input[autocomplete^=cc-]").count())) continue;
        ctx.stage(`Filling form ${i + 1} on ${p.path} with dummy data and submitting`);
        await fillForm(page, form, f);
        const label = `${p.path} form ${i + 1}`;
        const { requests, errors, navigated } = await submitAndWatch(page, form, ctx.target!.origin);
        tested++;
        const bad = requests.filter((r) => r.status >= 500);
        if (bad.length) add("form-submit-fails", "high", "Form submission fails with a server error", p.path, `${label}: ${bad.map((r) => `${r.method} ${r.path} -> ${r.status}`).join(", ")}`, "Users cannot save what they typed.", "Reproduce with the same input on staging and fix the handler (return 400 for invalid input).", String(i));
        else if (errors.length) add("form-js-error", "medium", "Form throws a JavaScript error on submit", p.path, `${label}: ${errors[0]}`, "The submit handler crashes in the browser.", "Fix the thrown error in the submit handler.", String(i));
        else if (!requests.length && !navigated) add("form-does-nothing", "medium", "Form does nothing when submitted (half-built feature)", p.path, `${label}: no request was sent and the page did not change after submitting valid dummy data`, "The form looks finished but its submit handler is missing or a stub.", "Wire the form to a server action or API route that saves the data, and show success or error feedback.", String(i));
      }
    } catch {
      /* page-level errors are reported by the crawl */
    } finally {
      await page.close();
    }
  }
  return tested;
}

async function fillForm(page: Page, form: ReturnType<Page["locator"]>, f: ReturnType<typeof makeFaker>) {
  const inputs = form.locator("input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=checkbox]):not([type=radio]):not([type=file]), textarea");
  const n = await inputs.count();
  for (let i = 0; i < n; i++) {
    const el = inputs.nth(i);
    if (!(await el.isVisible().catch(() => false)) || !(await el.isEditable().catch(() => false))) continue;
    const meta = await el.evaluate((e) => ({ type: (e as HTMLInputElement).type, name: (e as HTMLInputElement).name || e.id || (e as HTMLInputElement).placeholder || "" }));
    const type: FieldType = meta.type === "email" ? "email" : meta.type === "tel" ? "phone" : meta.type === "number" ? "int" : meta.type === "url" ? "url" : meta.type === "date" ? "date" : "string";
    let v = String(valueFor({ name: meta.name, type }, f));
    if (meta.type === "date") v = v.slice(0, 10);
    await el.fill(v).catch(() => undefined);
  }
  for (const sel of await form.locator("select").all()) {
    const opts = await sel.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value).filter(Boolean));
    if (opts.length) await sel.selectOption(opts[0]).catch(() => undefined);
  }
  for (const cb of await form.locator("input[type=checkbox][required]").all()) await cb.check().catch(() => undefined);
}

async function submitAndWatch(page: Page, form: ReturnType<Page["locator"]>, origin: string) {
  const requests: { method: string; path: string; status: number }[] = [];
  const errors: string[] = [];
  const onRes = (r: import("playwright").Response) => {
    const u = new URL(r.url());
    const m = r.request().method();
    if (u.origin === origin && (m !== "GET" || r.request().isNavigationRequest()) && r.request().resourceType() !== "image") requests.push({ method: m, path: u.pathname, status: r.status() });
  };
  const onErr = (e: Error) => errors.push(e.message.slice(0, 160));
  page.on("response", onRes);
  page.on("pageerror", onErr);
  const before = page.url();
  const submit = form.locator("button[type=submit], input[type=submit], button:not([type])").first();
  if (await submit.count()) await submit.click({ timeout: 5_000 }).catch(() => undefined);
  else await form.evaluate((f) => (f as HTMLFormElement).requestSubmit()).catch(() => undefined);
  await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => undefined);
  await page.waitForTimeout(800);
  page.off("response", onRes);
  page.off("pageerror", onErr);
  return { requests, errors, navigated: page.url() !== before };
}

function slugify(s: string) {
  return s.replace(/[^a-z0-9]+/gi, "-").toLowerCase().slice(0, 40);
}

export const e2eModule: ScanModule = {
  id: "e2e",
  name: "E2E (Playwright)",
  description: "Crawls the running app in a real browser: server errors, broken links, JavaScript errors, failed requests, forms filled with dummy data, test-login flows, and Claude-written user flows. Saves video and traces",
  needsTarget: true,
  run: runE2e,
};
