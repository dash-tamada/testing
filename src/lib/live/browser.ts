import { chromium, firefox, webkit, devices, type Browser, type BrowserContext, type BrowserContextOptions, type Page } from "playwright";
import type { Credential } from "@/lib/targets";
import type { LiveTarget } from "@/lib/scan/types";

const headed = (t?: Pick<LiveTarget, "showBrowser"> | null) => (t?.showBrowser ? { headless: false, slowMo: Number(process.env.TESTPILOT_SHOW_SLOWMO || 150) } : { headless: true });

export async function launch(t?: Pick<LiveTarget, "showBrowser"> | null): Promise<Browser> {
  return chromium.launch(headed(t));
}

export type Engine = "chromium" | "firefox" | "webkit";

/** Launch another engine; throws a readable error when its browser build is not installed. */
export async function launchEngine(engine: Engine, t?: Pick<LiveTarget, "showBrowser"> | null): Promise<Browser> {
  const type = { chromium, firefox, webkit }[engine];
  try {
    return await type.launch(headed(t));
  } catch (e) {
    const msg = String(e);
    if (/Executable doesn't exist|npx playwright install/i.test(msg)) throw new Error(`${engine} is not installed on this runner (run: npx playwright install ${engine})`);
    if (/spawn UNKNOWN/i.test(msg)) throw new Error(`${engine} is installed but Windows refused to start it (side-by-side error 14001; check Event Viewer > Application > SideBySide)`);
    throw e;
  }
}

/** Device profiles for the mobile E2E pass (ARD: desktop and mobile viewport). */
export const MOBILE = { chromium: devices["Pixel 7"], webkit: devices["iPhone 14"] } as const;

/**
 * A browser context for the target. Header test logins are attached only to
 * requests to the verified origin, never to third-party hosts the page loads.
 */
export async function targetContext(browser: Browser, t: LiveTarget, opts: BrowserContextOptions = {}, auth?: Credential): Promise<BrowserContext> {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: false, userAgent: "Mozilla/5.0 TestPilot live test", ...opts });
  if (t.watch) {
    const engine = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" }[browser.browserType().name()] ?? browser.browserType().name();
    const w = opts.viewport?.width;
    const kind = opts.isMobile ? `mobile ${engine}${w ? ` ${w}px` : ""}` : `${engine}${w ? ` ${w}px` : ""}`;
    t.watch(ctx, auth ? `${kind}, signed in as ${auth.label}` : kind);
  }
  if (auth?.kind === "header") {
    await ctx.route("**/*", (route) => {
      const u = new URL(route.request().url());
      return u.origin === t.origin ? route.continue({ headers: { ...route.request().headers(), [auth.name.toLowerCase()]: auth.value } }) : route.continue();
    });
  }
  return ctx;
}

const SKIP_LINK = /logout|log-out|signout|sign-out|delete|remove|unsubscribe|\.(pdf|zip|png|jpe?g|gif|svg|webp|mp4|csv|xlsx?)$/i;

export function sameOriginLinks(origin: string, hrefs: string[]): string[] {
  const out = new Set<string>();
  for (const h of hrefs) {
    try {
      const u = new URL(h, origin);
      if (u.origin !== origin || SKIP_LINK.test(u.pathname)) continue;
      u.hash = "";
      out.add(u.href);
    } catch {
      /* ignore */
    }
  }
  return [...out];
}

export interface CrawledPage {
  url: string;
  path: string;
  status: number;
  title: string;
  links: string[];
  /** Pages that linked here, for broken-link evidence. */
  from: string | null;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  hasPasswordField: boolean;
  forms: number;
}

/** Breadth-first crawl of same-origin pages. */
export async function crawl(
  ctx: BrowserContext,
  t: LiveTarget,
  opts: { max: number; start?: string[]; skip?: Set<string>; onPage?: (p: CrawledPage, page: Page) => Promise<void>; stage?: (s: string) => void },
): Promise<CrawledPage[]> {
  const norm = (u: string) => {
    const x = new URL(u);
    x.hash = "";
    return x.href;
  };
  const queue: { url: string; from: string | null }[] = (opts.start ?? [t.url]).map((url) => ({ url: norm(url), from: null }));
  // Pages in skip are still visited for their links but not reported again.
  const seen = new Set(queue.map((q) => q.url));
  const out: CrawledPage[] = [];
  let visits = 0;
  while (queue.length && out.length < opts.max && visits++ < opts.max * 3) {
    const { url, from } = queue.shift()!;
    const page = await ctx.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    const failedRequests: string[] = [];
    // "Failed to load resource" lines duplicate the failed-request / status checks.
    page.on("console", (m) => m.type() === "error" && !m.text().startsWith("Failed to load resource") && consoleErrors.push(m.text().slice(0, 200)));
    page.on("pageerror", (e) => pageErrors.push(e.message.slice(0, 200)));
    page.on("response", (r) => {
      const u = new URL(r.url());
      if (u.origin === t.origin && r.status() >= 400 && r.url() !== url) failedRequests.push(`${r.status()} ${u.pathname}`);
    });
    opts.stage?.(`Page ${out.length + 1}: ${new URL(url).pathname}`);
    let status = 0;
    try {
      const res = await page.goto(url, { waitUntil: "load", timeout: 20_000 });
      status = res?.status() ?? 0;
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    } catch (e) {
      pageErrors.push(`Navigation failed: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    }
    const info = await page
      .evaluate(() => ({
        title: document.title,
        hrefs: [...document.querySelectorAll("a[href]")].map((a) => (a as HTMLAnchorElement).href),
        pw: !!document.querySelector("input[type=password]"),
        forms: document.querySelectorAll("form").length,
      }))
      .catch(() => ({ title: "", hrefs: [] as string[], pw: false, forms: 0 }));
    const links = sameOriginLinks(t.origin, info.hrefs);
    const p: CrawledPage = { url, path: new URL(url).pathname, status, title: info.title, links, from, consoleErrors, pageErrors, failedRequests, hasPasswordField: info.pw, forms: info.forms };
    if (!opts.skip?.has(p.path)) {
      out.push(p);
      await opts.onPage?.(p, page);
    }
    await page.close();
    for (const l of links) {
      if (!seen.has(l)) {
        seen.add(l);
        queue.push({ url: l, from: url });
      }
    }
  }
  return out;
}

export const LOGIN_PATHS = ["/login", "/signin", "/sign-in", "/auth/login", "/auth/signin", "/account/login", "/users/sign_in"];

/**
 * Fill a login form with a test login and submit it. Success = the password field
 * is gone or the URL changed, and no error text appeared.
 */
export async function tryLogin(page: Page, loginUrl: string, cred: Extract<Credential, { kind: "form" }>): Promise<{ ok: boolean; detail: string; landedOn: string }> {
  await page.goto(loginUrl, { waitUntil: "load", timeout: 20_000 });
  const pw = page.locator("input[type=password]").first();
  if (!(await pw.count())) return { ok: false, detail: "No password field on the login page", landedOn: page.url() };
  const user = page.locator("input[type=email], input[autocomplete=username], input[name*=user i], input[name*=email i], input[type=text]").first();
  if (!(await user.count())) return { ok: false, detail: "No username/email field on the login page", landedOn: page.url() };
  await user.fill(cred.username);
  await pw.fill(cred.password);
  const before = page.url();
  const submit = page.locator("form button[type=submit], form input[type=submit], form button:not([type])").first();
  await Promise.all([
    page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined),
    (await submit.count()) ? submit.click() : pw.press("Enter"),
  ]);
  await page.waitForTimeout(500);
  const stillPw = await page.locator("input[type=password]").count();
  const errText = await page
    .locator("[role=alert], .error, .alert-danger, [data-error], .text-red-500, .text-red-600")
    .allInnerTexts()
    .then((t) => t.join(" ").trim().slice(0, 140))
    .catch(() => "");
  const moved = page.url() !== before;
  const ok = (moved || !stillPw) && !errText;
  return { ok, detail: ok ? `Landed on ${new URL(page.url()).pathname}` : errText || "Still on the login form after submitting", landedOn: page.url() };
}

/** Find the login page: a crawled page with a password field, else common paths. */
export async function findLoginUrl(ctx: BrowserContext, t: LiveTarget, crawled: CrawledPage[]): Promise<string | null> {
  const hit = crawled.find((p) => p.hasPasswordField && p.status < 400);
  if (hit) return hit.url;
  const page = await ctx.newPage();
  try {
    for (const p of LOGIN_PATHS) {
      const res = await page.goto(new URL(p, t.origin).href, { timeout: 10_000 }).catch(() => null);
      if (res && res.status() < 400 && (await page.locator("input[type=password]").count())) return page.url();
    }
    return null;
  } finally {
    await page.close();
  }
}

export function slug(path: string): string {
  return (path.replace(/^\/|\/$/g, "").replace(/[^a-z0-9]+/gi, "-") || "home").slice(0, 60);
}
