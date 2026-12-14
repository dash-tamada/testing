import { describe, expect, it } from "vitest";
import { parsePackageLock, parsePnpmLock, parseRequirements, parseYarnLock, fromManifestRanges, parseTomlLock } from "./dependencies/lockfiles";
import { cmpVersion } from "./dependencies/registry";
import { findCycles, parseFile } from "./structure/graph";
import { runStructure } from "./structure/module";
import { runDependencies } from "./dependencies/module";
import { templatePrompt, groupFindings } from "@/lib/prompts";
import type { ModuleContext } from "./types";

export function ctxFrom(files: Record<string, string>): ModuleContext {
  return {
    root: "/nonexistent",
    files: Object.keys(files),
    read: (p) => files[p] ?? null,
    stage: () => {},
    online: false,
    claude: { enabled: false, apiReady: false, budget: { remaining: 0, used: 0 } },
    summary: () => {},
    target: null,
    artifacts: { dir: "", url: (n) => n },
    seed: 1,
    report: () => {},
  };
}

describe("lockfile parsers", () => {
  const manifest = { dependencies: { lodash: "^4.17.0" }, devDependencies: { vitest: "^1.0.0" } };

  it("reads package-lock v3 with direct/dev flags", () => {
    const lock = JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "node_modules/lodash": { version: "4.17.20" },
        "node_modules/vitest": { version: "1.2.0", dev: true },
        "node_modules/vitest/node_modules/tinyspy": { version: "2.0.0", dev: true },
      },
    });
    const pkgs = parsePackageLock(lock, manifest);
    expect(pkgs.find((p) => p.name === "lodash")).toMatchObject({ version: "4.17.20", direct: true, dev: false });
    expect(pkgs.find((p) => p.name === "vitest")).toMatchObject({ direct: true, dev: true });
    expect(pkgs.find((p) => p.name === "tinyspy")).toMatchObject({ direct: false });
  });

  it("reads yarn v1 and pnpm locks", () => {
    const yarn = `# yarn lockfile v1\n\nlodash@^4.17.0:\n  version "4.17.21"\n  resolved "x"\n\n"@scope/pkg@^1.0.0", "@scope/pkg@^1.1.0":\n  version "1.2.3"\n`;
    expect(parseYarnLock(yarn, manifest).map((p) => `${p.name}@${p.version}`)).toEqual(["lodash@4.17.21", "@scope/pkg@1.2.3"]);
    const pnpm = `lockfileVersion: '9.0'\n\npackages:\n\n  lodash@4.17.21:\n    resolution: {}\n\n  '@scope/pkg@1.2.3':\n    resolution: {}\n`;
    expect(parsePnpmLock(pnpm, manifest).map((p) => `${p.name}@${p.version}`)).toEqual(["lodash@4.17.21", "@scope/pkg@1.2.3"]);
  });

  it("falls back to manifest ranges and marks them", () => {
    expect(fromManifestRanges({ dependencies: { a: "^1.2.3", b: "workspace:*", c: "~2.1" } })).toEqual([
      { ecosystem: "npm", name: "a", version: "1.2.3", direct: true, dev: false, fromRange: true },
      { ecosystem: "npm", name: "c", version: "2.1.0", direct: true, dev: false, fromRange: true },
    ]);
  });

  it("separates pinned and unpinned Python requirements", () => {
    const r = parseRequirements("requests==2.19.0\nFlask\npyyaml>=5  # comment\n-r other.txt\n");
    expect(r.pkgs.map((p) => `${p.name}@${p.version}`)).toEqual(["requests@2.19.0"]);
    expect(r.unpinned).toEqual(["flask", "pyyaml"]);
  });

  it("reads poetry.lock", () => {
    const lock = `[[package]]\nname = "Django"\nversion = "4.2.0"\n\n[[package]]\nname = "pytest"\nversion = "8.0.0"\ncategory = "dev"\n`;
    expect(parseTomlLock("\n" + lock, new Set(["django"]))).toEqual([
      { ecosystem: "PyPI", name: "django", version: "4.2.0", direct: true, dev: false },
      { ecosystem: "PyPI", name: "pytest", version: "8.0.0", direct: false, dev: true },
    ]);
  });

  it("compares versions numerically", () => {
    expect(cmpVersion("4.17.21", "4.17.3")).toBeGreaterThan(0);
    expect(["1.10.0", "1.2.0", "1.9.1"].sort(cmpVersion)).toEqual(["1.2.0", "1.9.1", "1.10.0"]);
  });
});

describe("dependencies module (offline)", () => {
  it("flags undeclared imports but not builtins, aliases or declared packages", async () => {
    const out = await runDependencies(
      ctxFrom({
        "package.json": JSON.stringify({ dependencies: { react: "19.0.0" } }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
        "src/a.ts": `import fs from "node:fs";\nimport path from "path";\nimport React from "react";\nimport { x } from "@/lib/x";\nimport dayjs from "dayjs";\nimport type { Foo } from "foo-types";\n`,
      }),
    );
    expect(out.filter((f) => f.ruleId === "dep-undeclared").map((f) => f.meta.pkg)).toEqual(["dayjs"]);
    expect(out.some((f) => f.ruleId === "lockfile-missing")).toBe(true);
  });
});

describe("structure analysis", () => {
  it("parses functions, imports and exports", () => {
    const info = parseFile(
      "a.ts",
      `import { b } from "./b";\nimport type { T } from "./t";\nexport const helper = () => {\n  return 1;\n};\nexport function main() { return b(); }\nexport default main;\n`,
    );
    expect(info.imports.map((i) => [i.spec, i.typeOnly])).toEqual([["./b", false], ["./t", true]]);
    expect(info.exports.map((e) => e.name)).toEqual(["helper", "main", "default"]);
    expect(info.functions.find((f) => f.name === "helper")?.length).toBe(3);
  });

  it("finds import cycles", () => {
    const edges = new Map([
      ["a", new Set(["b"])],
      ["b", new Set(["c"])],
      ["c", new Set(["a"])],
      ["d", new Set(["a"])],
    ]);
    expect(findCycles(edges)).toEqual([["a", "b", "c"]]);
  });

  it("flags unvalidated, unauthenticated write routes but not validated or public ones", async () => {
    const out = await runStructure(
      ctxFrom({
        "app/api/items/route.ts": `export async function POST(req: Request) {\n  const body = await req.json();\n  return Response.json(body);\n}\n`,
        "app/api/safe/route.ts": `import { z } from "zod";\nimport { auth } from "@/auth";\nconst S = z.object({ a: z.string() });\nexport async function POST(req: Request) {\n  try {\n    const session = await auth();\n    const body = S.parse(await req.json());\n    return Response.json(body);\n  } catch { return new Response("bad", { status: 400 }); }\n}\n`,
        "app/api/webhooks/stripe/route.ts": `export async function POST(req: Request) {\n  const body = await req.text();\n  return new Response(body);\n}\n`,
      }),
    );
    const hits = (rule: string) => out.filter((f) => f.ruleId === rule).map((f) => f.file);
    expect(hits("missing-input-validation")).toEqual(["app/api/items/route.ts"]);
    expect(hits("route-missing-auth")).toEqual(["app/api/items/route.ts"]);
  });

  it("trusts an Express app-level auth gate for routes registered after it", async () => {
    const route = "module.exports = (app) => {\n  app.post('/api/hr/punch', async (req, res) => { res.json(req.body); });\n};\n";
    const gated = await runStructure(
      ctxFrom({
        "server.js": "const app = express();\napp.use(express.json());\napp.use(AuthGate.gate);\nrequire('./hr.js')(app);\n",
        "hr.js": route,
      }),
    );
    expect(gated.filter((f) => f.ruleId === "route-missing-auth")).toEqual([]);
    const sessionOnly = await runStructure(
      ctxFrom({ "server.js": "const app = express();\napp.use(session({ secret: 'x' }));\napp.use(cookieSession);\nrequire('./hr.js')(app);\n", "hr.js": route }),
    );
    expect(sessionOnly.filter((f) => f.ruleId === "route-missing-auth").map((f) => f.file)).toEqual(["hr.js"]);
  });

  it("finds SQL built from strings in JS and Python", async () => {
    const out = await runStructure(
      ctxFrom({
        "db.ts": "export const q = (id: string) => pool.query(`SELECT * FROM users WHERE id = '${id}'`);\nexport const ok = (id: string) => pool.query('SELECT * FROM users WHERE id = $1', [id]);\n",
        "jobs.py": `def f(cur, email):\n    cur.execute(f"SELECT * FROM users WHERE email = '{email}'")\n`,
      }),
    );
    expect(out.filter((f) => f.ruleId === "raw-sql-concat").map((f) => [f.file, f.line])).toEqual([
      ["db.ts", 1],
      ["jobs.py", 2],
    ]);
  });
});

describe("generic fix prompts", () => {
  it("groups vulnerable packages into one prompt with upgrade steps", () => {
    const mk = (pkg: string, fixed: string) => ({
      module: "dependencies" as const,
      ruleId: "dep-vulnerable",
      severity: "high" as const,
      title: `${pkg}@1.0.0: 1 known vulnerability`,
      file: "package-lock.json",
      line: null,
      commit: null,
      inHistoryOnly: false,
      evidence: "CVE-X (high)",
      fingerprint: pkg,
      meta: { pkg, fixed, why: "vulnerable", fix: `Upgrade ${pkg} to ${fixed} or later.` },
    });
    const [g] = groupFindings([mk("lodash", "4.17.21"), mk("axios", "1.6.0")]);
    const text = templatePrompt(g, { repo: "r", branch: "main", stack: "Next.js", root: null });
    expect(text).toContain("## Fix: [High] Upgrade vulnerable dependencies (2)");
    expect(text).toContain("Upgrade lodash to 4.17.21 or later.");
    expect(text).toContain("Upgrade axios to 1.6.0 or later.");
    expect(text).toContain("### Done when");
  });
});

describe("OSV fixed version", () => {
  it("picks the lowest fix above the installed version", async () => {
    const { __test } = await import("./dependencies/registry");
    const vuln = {
      id: "X",
      affected: [{ package: { name: "axios", ecosystem: "npm" }, ranges: [{ events: [{ introduced: "0" }, { fixed: "0.30.2" }] as Record<string, string>[] }, { events: [{ introduced: "1.0.0" }, { fixed: "1.12.0" }] as Record<string, string>[] }] }],
    };
    expect(__test.fixedVersion(vuln, "axios", "1.5.0")).toBe("1.12.0");
    expect(__test.fixedVersion(vuln, "axios", "0.21.0")).toBe("0.30.2");
  });
});
