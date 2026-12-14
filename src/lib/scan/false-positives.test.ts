import { describe, expect, it } from "vitest";
import { ctxFrom } from "./phase2.test";
import { runStructure, platformStem } from "./structure/module";
import { CHECKLIST, evaluate } from "./features/checklist";
import { matchLine, contextSeverity, TEST_PATH } from "./secrets/scanner";

/** False positives found by a real fix report (server-rendered pages, Expo platform files, field readers, test placeholders). */

const item = (id: string) => CHECKLIST.find((c) => c.id === id)!;
const check = (id: string, files: Record<string, string>) =>
  evaluate(item(id), "saas", true, Object.keys(files), (f) => files[f] ?? null);

describe("features: server-rendered pages count", () => {
  const server = {
    "server.js": [
      "app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *'));",
      "app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(xml));",
      "app.get('/terms', (req, res) => res.type('html').send(LegalPages.terms('')));",
      "app.get('/privacy', (req, res) => res.type('html').send(LegalPages.privacy('')));",
      "app.get('*', (req, res) => { if (MISSING.test(req.path)) return res.status(404).type('html').send(LegalPages.notFound('')); });",
    ].join("\n"),
    "lib/legal_pages.js": `<title>\${t}</title><meta name="description" content="\${d}"><meta property="og:title" content="x">`,
  };

  it("terms and privacy served by Express routes", () => expect(check("terms-privacy", server).status).toBe("present"));
  it("robots.txt / sitemap.xml routes and meta tags", () => expect(check("seo-meta", server).status).toBe("present"));
  it("a 404 handler that sends an HTML page", () => expect(check("not-found-page", server).status).toBe("present"));
  it("Flask routes count too", () => expect(check("terms-privacy", { "app.py": "@app.route('/terms')\n@app.get(\"/privacy\")" }).status).toBe("present"));
  it("a profile screen in a single-file app", () =>
    expect(check("settings", { "dash.html": `<PW title="My Profile">…apiPost('/auth/change-password', body)` }).status).toBe("present"));

  it("still reports what is really missing", () => {
    const none = { "server.js": "app.get('/api/terms-of-trade', h); res.status(404).json({ error: 'nope' });" };
    expect(check("terms-privacy", none).status).toBe("missing");
    expect(check("not-found-page", none).status).toBe("missing");
    expect(check("settings", { "a.js": "const profile = 1;" }).status).toBe("missing");
  });
});

describe("structure: platform-specific files (Expo / React Native)", () => {
  it("treats x.web.tsx and x.tsx as one module", () => {
    expect(platformStem("src/components/animated-icon.web.tsx")).toBe("src/components/animated-icon");
    expect(platformStem("src/components/animated-icon.tsx")).toBe("src/components/animated-icon");
    expect(platformStem("src/x.ios.ts")).toBe("src/x");
  });

  it("an export used through the base import is not unused in the .web variant", async () => {
    const out = await runStructure(
      ctxFrom({
        "src/screens/home.tsx": "import { Splash } from '../components/splash';\nexport default function Home() { return Splash(); }",
        "src/components/splash.tsx": "export function Splash() { return null; }",
        "src/components/splash.web.tsx": "export function Splash() { return null; }\nexport function Stale() { return 1; }",
      }),
    );
    const unused = out.find((f) => f.ruleId === "unused-exports");
    expect(unused?.evidence ?? "").not.toMatch(/splash\.web\.tsx: Splash/);
    expect(unused?.evidence ?? "").toMatch(/splash\.web\.tsx: Stale/);
  });
});

describe("structure: hand-written body validation", () => {
  const route = (body: string) => `router.post('/x', async (req, res) => {\n  ${body}\n  await db.insert(v);\n});`;
  const rules = async (files: Record<string, string>) => (await runStructure(ctxFrom(files))).filter((f) => f.ruleId === "missing-input-validation");

  it("field readers count as validation", async () => {
    for (const body of [
      "const v = readPolicy(req.body || {}, null);",
      "const n = normaliseOvertimeSettings(req.body, before);",
      "const d = common.readDecision(req.body);",
      "const v = readShift({ ...publicShift(cur), ...(req.body || {}) });",
    ]) {
      expect(await rules({ "routes/a.js": route(body) }), body).toHaveLength(0);
    }
  });

  it("a raw spread is still flagged, but only Low behind an app-wide body guard", async () => {
    const raw = route("const v = { ...req.body, id };");
    expect((await rules({ "routes/a.js": raw }))[0]?.severity).toBe("medium");
    const guarded = await rules({ "routes/a.js": raw, "server.js": "require('./lib/validate').guardBodies(app, ['/api/a']);" });
    expect(guarded[0]?.severity).toBe("low");
  });
});

describe("secrets: placeholders in test files", () => {
  const line = `process.env.LIVEKIT_API_SECRET = "Zk3pQ9vX2mL7rT4wB8nH6cJ1";`;

  it("a generic match in a test file is Low", () => {
    const m = matchLine(line).find((x) => x.rule.id === "generic-api-key")!;
    expect(m).toBeDefined();
    expect(contextSeverity(m, "test/meets.test.js")).toBe("low");
    expect(contextSeverity(m, "server.js")).toBe("medium");
  });

  it("provider-specific keys keep their severity in tests", () => {
    const stripe = matchLine(`const k = "sk_live_${"a1B2c3D4e5F6g7H8i9J0k1L2"}";`)[0];
    expect(stripe).toBeDefined();
    expect(contextSeverity(stripe, "test/pay.test.js")).toBe(stripe.severity);
  });

  it("recognises common test paths", () => {
    for (const p of ["test/a.js", "src/__tests__/a.ts", "a.spec.tsx", "tests/test_api.py", "fixtures/x.json"]) expect(TEST_PATH.test(p), p).toBe(true);
    for (const p of ["src/testimonials.tsx", "lib/latest.js", "contest/page.tsx"]) expect(TEST_PATH.test(p), p).toBe(false);
  });
});
