import { afterEach, describe, expect, it, vi } from "vitest";
import { parsePackageLock } from "./lockfiles";
import { moduleFormat, satisfiesSimple } from "./registry";
import { overrideWarnings } from "./module";
import { groupFindings, templatePrompt } from "@/lib/prompts";

const lock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    "": { dependencies: { "expo-router": "^57.0.0" } },
    "node_modules/expo-router": { version: "57.0.32", dependencies: { "query-string": "^7.1.3" } },
    "node_modules/query-string": { version: "7.1.3", dependencies: { "decode-uri-component": "^0.2.2", "split-on-first": "^1.0.0" } },
    "node_modules/query-string/node_modules/decode-uri-component": { version: "0.2.2" },
    "node_modules/split-on-first": { version: "1.1.0" },
  },
});

describe("dependency compatibility", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("links each copy to the package that requires it, using node resolution", () => {
    const pkgs = parsePackageLock(lock, { dependencies: { "expo-router": "^57.0.0" } });
    const by = (n: string) => pkgs.find((p) => p.name === n)!;
    expect(by("decode-uri-component").requiredBy).toEqual([{ name: "query-string", version: "7.1.3", range: "^0.2.2" }]);
    expect(by("split-on-first").requiredBy).toEqual([{ name: "query-string", version: "7.1.3", range: "^1.0.0" }]);
    expect(by("expo-router").requiredBy).toBeUndefined();
  });

  it("tells ESM-only, dual and CommonJS packages apart", () => {
    expect(moduleFormat({ type: "module", exports: { types: "./index.d.ts", default: "./index.js" } })).toBe("esm-only");
    expect(moduleFormat({ type: "module", exports: { import: "./i.js", require: "./i.cjs" } })).toBe("dual");
    expect(moduleFormat({ main: "index.js" })).toBe("cjs");
    expect(moduleFormat({ exports: { ".": { import: "./i.mjs" } } })).toBe("esm-only");
  });

  it("checks simple ranges", () => {
    expect(satisfiesSimple("0.5.1", "^0.2.2")).toBe(false);
    expect(satisfiesSimple("0.2.9", "^0.2.2")).toBe(true);
    expect(satisfiesSimple("1.9.0", "^1.2.0")).toBe(true);
    expect(satisfiesSimple("1.3.0", "~1.2.0")).toBe(false);
    expect(satisfiesSimple("2.0.0", "1.x || 2.x")).toBeNull();
  });

  it("warns when the fix is ESM-only but the package requiring it is CommonJS", async () => {
    const docs: Record<string, object> = {
      "decode-uri-component/0.5.1": { type: "module", exports: { default: "./index.js" } },
      "query-string/7.1.3": { main: "index.js" },
    };
    vi.stubGlobal("fetch", async (url: string) => {
      const key = url.replace("https://registry.npmjs.org/", "");
      return docs[key] ? new Response(JSON.stringify(docs[key])) : new Response("", { status: 404 });
    });
    const pkg = parsePackageLock(lock, { dependencies: { "expo-router": "^57.0.0" } }).find((p) => p.name === "decode-uri-component")!;
    const w = await overrideWarnings(pkg, "0.5.1");
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/^Careful: decode-uri-component 0\.5\.1 is ESM-only.*query-string@7\.1\.3.*CommonJS/);

    const [group] = groupFindings([{ module: "dependencies", ruleId: "dep-vulnerable", severity: "high", title: "decode-uri-component@0.2.2: 2 known vulnerabilities", file: "dash/package-lock.json", line: null, evidence: "CVE-x", fingerprint: "fp", meta: { pkg: "decode-uri-component", fix: "upgrade", warning: w[0], why: "x" } } as never]);
    const prompt = templatePrompt(group, { repo: "o/r", branch: "main", stack: "Expo", root: null });
    expect(prompt).toContain("is ESM-only");
  });

  it("only flags the range when the fix still loads with require()", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ main: "index.js" })));
    const pkg = parsePackageLock(lock, { dependencies: { "expo-router": "^57.0.0" } }).find((p) => p.name === "decode-uri-component")!;
    const w = await overrideWarnings(pkg, "0.4.9");
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/asks for decode-uri-component \^0\.2\.2, which does not include 0\.4\.9/);
  });
});
