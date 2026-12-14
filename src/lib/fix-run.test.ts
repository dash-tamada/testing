import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BLOCKED_CHANGE, redactTree, restoreFile, splitReport } from "./fix-run";

// Fake values assembled at runtime so this file contains no secret-shaped literals.
const r = (n: number) => "aB3dE5gH7jK9mN1pQ2sT4vW6yZ8".repeat(10).slice(0, n);
const stripeLive = "sk_" + "live_" + r(30);
const anthropic = "sk-" + "ant-api03-" + r(90);

describe("fix with Claude: secrets", () => {
  it("hides secrets from Claude and puts them back exactly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-redact-"));
    const original = `const stripe = new Stripe("${stripeLive}");\nconst other = "${stripeLive}";\n`;
    fs.writeFileSync(path.join(dir, "pay.js"), original);
    fs.writeFileSync(path.join(dir, "clean.js"), "export const x = 1;\n");
    const red = redactTree(dir);
    const hidden = fs.readFileSync(path.join(dir, "pay.js"), "utf8");
    expect(hidden).not.toContain(stripeLive);
    expect(hidden).toContain("TESTPILOT_REDACTED_1");
    expect(red.files.has("clean.js")).toBe(false);

    // Claude edits around the token: the real value comes back.
    const edited = hidden.replace("const other", "// checked\nconst other");
    const restored = restoreFile("pay.js", edited, original, red);
    expect(restored).toBe(original.replace("const other", "// checked\nconst other"));
    // Untouched file: restoring gives the original byte for byte.
    expect(restoreFile("pay.js", hidden, original, red)).toBe(original);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("refuses a hidden secret moved into another file", () => {
    const red = { files: new Map([["pay.js", new Map([["TESTPILOT_REDACTED_1", stripeLive]])]]) };
    expect(() => restoreFile("config.js", `export const k = "TESTPILOT_REDACTED_1";\n`, "", red)).toThrow(/moved a hidden secret/);
  });

  it("refuses a change that adds a new credential", () => {
    const red = { files: new Map() };
    expect(() => restoreFile("ai.js", `const key = "${anthropic}";\n`, "const key = process.env.ANTHROPIC_API_KEY;\n", red)).toThrow(/adds what looks like/);
    expect(restoreFile("ai.js", "const key = process.env.ANTHROPIC_API_KEY;\n", `const key = "${anthropic}";\n`, red)).toContain("process.env");
  });
});

describe("fix with Claude: housekeeping", () => {
  it("never commits CI workflows, env files, node_modules or .claude", () => {
    for (const p of [".github/workflows/ci.yml", ".env", ".env.local", "app/.env.production", "node_modules/x/index.js", ".claude/settings.json"]) expect(BLOCKED_CHANGE.test(p)).toBe(true);
    for (const p of ["src/env.ts", "package-lock.json", "dash/patches/query-string+7.1.3.patch", ".github/CODEOWNERS"]) expect(BLOCKED_CHANGE.test(p)).toBe(false);
  });

  it("splits Claude's report into summary and manual steps", () => {
    expect(splitReport("Changed x.\nRan tests.\nMANUAL: none")).toEqual({ summary: "Changed x.\nRan tests.", manual: "" });
    expect(splitReport("Did y.\nMANUAL: Rotate the key in Supabase.")).toEqual({ summary: "Did y.", manual: "Rotate the key in Supabase." });
    expect(splitReport("No marker here")).toEqual({ summary: "No marker here", manual: "" });
  });
});
