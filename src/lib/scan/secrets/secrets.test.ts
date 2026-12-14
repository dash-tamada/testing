import { describe, expect, it } from "vitest";
import { matchLine } from "./scanner";
import { mask, maskLine } from "@/lib/mask";
import { healthScore, sameAsKey } from "@/lib/score";
import { scrubSecrets, templatePrompt } from "@/lib/prompts";

// Fake values assembled at runtime so this file contains no secret-shaped literals.
const r = (n: number) => "aB3dE5gH7jK9mN1pQ2sT4vW6yZ8".repeat(10).slice(0, n);
const anthropic = "sk-" + "ant-api03-" + r(90);
const stripeLive = "sk_" + "live_" + r(30);
const stripeTest = "sk_" + "test_" + r(30);

const ids = (line: string) => matchLine(line).map((m) => m.rule.id);

describe("secret rules", () => {
  it("finds provider keys", () => {
    expect(ids(`const k = "${anthropic}"`)).toEqual(["anthropic-api-key"]);
    expect(ids(`new Stripe("${stripeLive}")`)).toEqual(["stripe-secret-key"]);
  });

  it("downgrades Stripe test keys", () => {
    expect(matchLine(`k="${stripeTest}"`)[0].severity).toBe("medium");
  });

  it("does not double-report a provider key through the generic rule", () => {
    expect(ids(`apiKey: "${anthropic}"`)).toEqual(["anthropic-api-key"]);
  });

  it("ignores placeholders and documented examples", () => {
    expect(ids(`apiKey: "your_api_key_here_xxxxxxxxxxxx"`)).toEqual([]);
    expect(ids(`AWS_ACCESS_KEY_ID=${"AK" + "IAIOSFODNN7EXAMPLE"}`)).toEqual([]);
    expect(ids(`postgres://postgres:postgres@localhost:5432/dev`)).toEqual([]);
  });

  it("flags only service_role Supabase JWTs, not anon keys", () => {
    const jwt = (role: string) =>
      [
        Buffer.from('{"alg":"HS256"}').toString("base64url"),
        Buffer.from(JSON.stringify({ iss: "supabase", role })).toString("base64url"),
        r(43),
      ].join(".");
    expect(ids(`KEY=${jwt("service_role")}`)).toEqual(["supabase-service-role-jwt"]);
    expect(ids(`KEY=${jwt("anon")}`)).toEqual([]);
  });
});

describe("masking", () => {
  it("keeps first 3 and last 4", () => {
    expect(mask(anthropic)).toBe(`sk-...${anthropic.slice(-4)}`);
    expect(maskLine(`x = "${anthropic}"`, anthropic)).not.toContain(anthropic);
  });

  it("scrubs secrets from arbitrary text", () => {
    const out = scrubSecrets(`line one\nconst k = "${anthropic}";`);
    expect(out).not.toContain(anthropic);
    expect(out).toContain("sk-...");
  });
});

describe("health score", () => {
  const f = (severity: "critical" | "high" | "medium" | "low", status = "open") => ({ module: "secrets", severity, status });
  it("starts at 100", () => expect(healthScore([])).toBe(100));
  it("subtracts per severity", () => expect(healthScore([f("high"), f("medium"), f("low")])).toBe(88));
  it("caps at 40 while a critical is open", () => expect(healthScore([f("critical")])).toBe(40));
  it("caps the penalty per module", () => expect(healthScore(Array(20).fill(f("high")))).toBe(40));
  it("counts one rule at most 5 times", () => {
    const v = (n: number) => Array.from({ length: n }, () => ({ module: "structure", severity: "medium" as const, status: "open", ruleId: "missing-input-validation" }));
    expect(healthScore(v(5))).toBe(85);
    expect(healthScore(v(23))).toBe(85);
  });
  it("caps tidiness findings at 10 points across modules", () => {
    const t = (ruleId: string, severity: "medium" | "low") => ({ module: "structure", severity, status: "open", ruleId });
    const many = [...Array(20).fill(t("file-too-long", "medium")), ...Array(80).fill(t("function-too-long", "low")), t("duplicate-code", "medium")];
    expect(healthScore(many)).toBe(90);
    expect(healthScore([...many, t("raw-sql-concat", "medium")])).toBe(87);
  });
  it("ignores fixed and ignored findings", () => expect(healthScore([f("critical", "ignored"), f("high", "fixed")])).toBe(100));
  it("counts one leaked secret once, however many files it is in", () => {
    const leak = (file: string) => ({ module: "secrets", severity: "critical" as const, status: "open", ruleId: "supabase-service-role-jwt", file, sameAs: sameAsKey({ module: "secrets", ruleId: "supabase-service-role-jwt", evidence: "eyJ...oIGo" }) });
    const other = { module: "secrets", severity: "medium" as const, status: "open", ruleId: "generic-api-key", sameAs: sameAsKey({ module: "secrets", ruleId: "generic-api-key", evidence: "sk_...9f2a" }) };
    // 100 - 25 - 3 = 72, capped at 40 while the critical is open; one copy or two, the same.
    expect(healthScore([leak("server.js"), leak("server.v1.js"), other, ...Array(4).fill(f("high"))])).toBe(healthScore([leak("server.js"), other, ...Array(4).fill(f("high"))]));
    expect(healthScore([leak("server.js"), leak("server.v1.js"), { ...other, severity: "high" as const }])).toBe(40);
    expect(sameAsKey({ module: "structure", ruleId: "x", evidence: "y" })).toBeUndefined();
  });
});

describe("fix prompt template", () => {
  it("never contains the raw secret and follows the ARD sections", () => {
    const text = templatePrompt(
      {
        module: "secrets",
        ruleId: "anthropic-api-key",
        severity: "critical",
        title: "Anthropic API key committed",
        findings: [
          {
            module: "secrets",
            ruleId: "anthropic-api-key",
            severity: "critical",
            title: "Anthropic API key committed",
            file: "src/lib/ai.ts",
            line: 3,
            commit: null,
            inHistoryOnly: false,
            evidence: maskLine(`apiKey: "${anthropic}"`, anthropic),
            fingerprint: "x",
            meta: { provider: "Anthropic", rotate: "Delete the key in the Claude Console.", masked: mask(anthropic) },
          },
        ],
      },
      { repo: "dash-portal", branch: "main", stack: "Next.js 15", root: null },
    );
    expect(text).not.toContain(anthropic);
    for (const h of ["## Fix: [Critical]", "### What is wrong", "### What to do", "### Do not change", "### Done when", "### Also do manually"]) {
      expect(text).toContain(h);
    }
  });
});
