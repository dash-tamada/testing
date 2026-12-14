import crypto from "node:crypto";
import path from "node:path";
import { fingerprint } from "@/lib/mask";
import type { Severity } from "@/lib/db";
import type { ModuleContext, RawFinding, ScanModule } from "@/lib/scan/types";
import { claudeReview } from "./review";
import { findCycles, JS_TS, makeResolver, parseFile, type FileInfo } from "./graph";

const MAX_FILE_LINES = 500;
const MAX_FN_LINES = 80;
const DUP_WINDOW = 10; // normalized lines
const MAX_FILE_BYTES = 400_000;

const PY = /\.py$/;
const TEST_FILE = /(^|\/)(__tests__|tests?|e2e|spec|cypress|playwright)\/|\.(test|spec)\.[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.py$/;
const GENERATED = /(^|\/)(generated|__generated__|migrations|\.storybook)\/|\.d\.ts$|\.min\.js$|(^|\/)(next-env\.d\.ts|.*\.config\.[cm]?[jt]s)$/;

function f(ruleId: string, severity: Severity, title: string, file: string | null, line: number | null, evidence: string, key: string, meta: Record<string, string>): RawFinding {
  return {
    module: "structure",
    ruleId,
    severity,
    title,
    file,
    line,
    commit: null,
    inHistoryOnly: false,
    evidence: evidence.trim().slice(0, 300),
    fingerprint: fingerprint("structure", ruleId, file, key),
    meta,
  };
}

const lineAt = (text: string, idx: number) => text.slice(0, idx).split("\n").length;

/** Route handler files and the HTTP methods they export or register. */
function routeKind(file: string, text: string): { mutating: boolean; framework: string } | null {
  if (/(^|\/)app\/.*\/route\.[jt]s$/.test(file)) {
    const mutating = /export\s+(async\s+)?(function|const)\s+(POST|PUT|PATCH|DELETE)\b/.test(text);
    return { mutating, framework: "Next.js route handler" };
  }
  if (/(^|\/)pages\/api\//.test(file)) return { mutating: /req\.method|POST|PUT|PATCH|DELETE/.test(text), framework: "Next.js API route" };
  if (/\b(app|router|server)\.(post|put|patch|delete)\s*\(/.test(text)) return { mutating: true, framework: "Express route" };
  if (/@(app|router)\.(post|put|patch|delete)\(/.test(text)) return { mutating: true, framework: "FastAPI route" };
  if (/@(app|bp|blueprint)\.route\([^)]*methods\s*=\s*\[[^\]]*(POST|PUT|PATCH|DELETE)/i.test(text)) return { mutating: true, framework: "Flask route" };
  return null;
}

/** "src/x.web.tsx", "src/x.tsx", "src/x.ios.ts" → "src/x": files a bundler treats as one module. */
export function platformStem(file: string): string {
  return file.replace(/(\.(?:web|native|ios|android))?\.[cm]?[jt]sx?$/, "");
}

const READS_BODY =/\b(req|request)\.(json|formData|body|form|get_json)\b|await\s+request\.json\(\)|request\.data\b/;
const VALIDATES = /\b(z\.|zod|yup|joi|Joi\.|valibot|superstruct|ajv|class-validator|\.safeParse\(|\.parse\(\s*(body|data|json|input|await)|BaseModel|pydantic|marshmallow|Schema\(|validate\(|@Body\(|t\.Object\()/;
/**
 * Hand-written field readers: the body goes into a function that picks and checks fields,
 * e.g. readPolicy(req.body || {}), normaliseSettings(req.body), common.readDecision(req.body),
 * readShift({ ...current, ...(req.body || {}) }).
 */
const FIELD_READER = /\b(?:read|normali[sz]e|sanitiz|clean|coerce|validat|parse|check)\w*\(\s*(?:\{[^}]*)?\(?\s*(?:req|request)\.body\b/i;
/** An app-level body guard (e.g. app.use(validateBody), guardBodies(app, [...])): shape checks only, not per-field validation. */
const GLOBAL_BODY_GUARD = /\b(?:app|router|api|server)\.use\(\s*(?:["'`][^"'`]*["'`]\s*,\s*)?[\w$.]*(?:validat|sanitiz|bodyGuard|guardBod)[\w$.]*\s*[,()]|\bguardBod(?:y|ies)\(\s*(?:app|router)\b/i;
const AUTH = /\b(auth\(|getServerSession|getSession|currentUser|getUser\(|supabase\.auth|verifyToken|jwt\.verify|jwtVerify|requireAuth|withAuth|isAuthenticated|clerk|ensureAuth|authenticate|session\b|Depends\(\s*get_current|login_required|permission_classes|Authorization|x-api-key|verifySignature|constructEvent|webhooks\.verify|validateRequest|checkAuth|requireUser|cookies\(\))/i;
/**
 * An Express app-level auth gate: app.use(requireAuth), app.use("/api", authGate.gate), router.use(passport.authenticate(...)).
 * Routes registered after it are guarded even though their own file never checks the caller.
 * (express-session / cookie-session only load a session, so "session" alone is not counted.)
 */
const GLOBAL_AUTH = /\b(?:app|router|api|server)\.use\(\s*(?:["'`][^"'`]*["'`]\s*,\s*)?[\w$.]*(?:auth|gate|guard|jwt|passport|protect|requireUser|ensureLoggedIn|verifyToken)[\w$.]*\s*[,()]/i;
const PUBLIC_ROUTE = /(webhook|auth|login|logout|signin|signup|sign-in|sign-up|register|callback|public|health|status|og|cron|verify|reset|forgot|unsubscribe|sitemap|robots)/i;
const RAW_SQL_JS = /(\.query|\.execute|\.raw|\$queryRawUnsafe|\$executeRawUnsafe|\.unsafe|sql\.raw|db\.run|db\.all|db\.get|prepare)\s*\(\s*(`[^`]*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b[^`]*\$\{|(["'])(?:(?!\4).)*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b(?:(?!\4).)*\4\s*\+)/i;
const RAW_SQL_PY = /\.(execute|executemany|raw)\s*\(\s*(f(["'])(?:(?!\3).)*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b(?:(?!\3).)*\{|(["'])(?:(?!\5).)*\b(SELECT|INSERT|UPDATE|DELETE|WHERE)\b(?:(?!\5).)*\5\s*(%|\+|\.format))/i;
const PLACEHOLDER = /(throw new Error\(\s*["'`]not implemented|raise NotImplementedError|\/\/\s*TODO:?\s*implement|#\s*TODO:?\s*implement|lorem ipsum|mock(ed)?[_ ]?(data|users|response)|dummy[_ ]?data|fake[_ ]?data|placeholder data|onClick=\{\(\)\s*=>\s*\{\s*\}\}|onSubmit=\{\(\)\s*=>\s*\{\s*\}\}|href=["']#["'])/i;
const SPECIAL_EXPORTS = new Set([
  "default", "GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "metadata", "generateMetadata", "generateStaticParams",
  "viewport", "generateViewport", "dynamic", "revalidate", "runtime", "preferredRegion", "maxDuration", "fetchCache", "dynamicParams",
  "config", "middleware", "getServerSideProps", "getStaticProps", "getStaticPaths", "loader", "action", "meta", "links", "headers", "handler",
]);

export async function runStructure(ctx: ModuleContext): Promise<RawFinding[]> {
  const out: RawFinding[] = [];
  const source = ctx.files.filter((p) => (JS_TS.test(p) || PY.test(p)) && !GENERATED.test(p));
  const prod = source.filter((p) => !TEST_FILE.test(p));
  const hasGlobalAuth = prod.some((p) => JS_TS.test(p) && GLOBAL_AUTH.test(ctx.read(p) ?? ""));
  const hasBodyGuard = prod.some((p) => JS_TS.test(p) && GLOBAL_BODY_GUARD.test(ctx.read(p) ?? ""));

  // ---------- per-file checks ----------
  ctx.stage(`Parsing ${source.length} source files`);
  const infos = new Map<string, FileInfo>();
  const todo: { file: string; count: number; first: string; line: number }[] = [];
  for (const file of prod) {
    const text = ctx.read(file);
    if (!text || text.length > MAX_FILE_BYTES) continue;
    const firstLong = text.split("\n").find((l) => l.length > 1000);
    if (firstLong) continue; // minified / bundled output

    const lines = text.split("\n").length;
    if (lines > MAX_FILE_LINES) {
      out.push(
        f("file-too-long", lines > 1000 ? "medium" : "low", `${path.posix.basename(file)} is ${lines} lines long`, file, null, `${lines} lines (limit ${MAX_FILE_LINES})`, "len", {
          why: "Very long files mix several responsibilities, which makes them hard to review and easy for AI edits to break.",
          fix: `Split ${file} into smaller modules by responsibility (data access, business logic, UI pieces), keeping the public exports the same.`,
        }),
      );
    }

    if (JS_TS.test(file)) {
      let info: FileInfo;
      try {
        info = parseFile(file, text);
      } catch {
        continue;
      }
      infos.set(file, info);
      for (const fn of info.functions) {
        if (fn.length > MAX_FN_LINES) {
          out.push(
            f("function-too-long", fn.length > 200 ? "medium" : "low", `${fn.name} is ${fn.length} lines long`, file, fn.line, `${fn.name}: ${fn.length} lines (limit ${MAX_FN_LINES})`, fn.name, {
              why: "Long functions hide several steps in one place, so they are hard to test and to change safely.",
              fix: `Break ${fn.name} into smaller named helpers (one job each), keeping its signature and behaviour unchanged.`,
            }),
          );
        }
      }
    } else {
      // Python: def length by indentation.
      const ls = text.split("\n");
      ls.forEach((l, i) => {
        const m = /^(\s*)(async\s+)?def\s+(\w+)/.exec(l);
        if (!m) return;
        const indent = m[1].length;
        let end = i + 1;
        while (end < ls.length && (ls[end].trim() === "" || ls[end].search(/\S/) > indent)) end++;
        const length = end - i;
        if (length > MAX_FN_LINES) {
          out.push(
            f("function-too-long", length > 200 ? "medium" : "low", `${m[3]} is ${length} lines long`, file, i + 1, `def ${m[3]}: ${length} lines (limit ${MAX_FN_LINES})`, m[3], {
              why: "Long functions hide several steps in one place, so they are hard to test and to change safely.",
              fix: `Break ${m[3]} into smaller named helpers, keeping its signature and behaviour unchanged.`,
            }),
          );
        }
      });
      const bare = /^\s*except\s*:/m.exec(text);
      if (bare) {
        out.push(
          f("bare-except", "low", "Bare except swallows every error", file, lineAt(text, bare.index), bare[0], "bare", {
            why: "A bare except also catches KeyboardInterrupt and real bugs, hiding failures.",
            fix: "Catch the specific exception types you expect and log the rest.",
          }),
        );
      }
    }

    // TODO / FIXME left behind
    const todos = [...text.matchAll(/(\/\/|#|\/\*|\*)\s*(TODO|FIXME|HACK|XXX)\b[:\s]*(.*)/g)];
    if (todos.length) todo.push({ file, count: todos.length, first: todos[0][0].trim(), line: lineAt(text, todos[0].index!) });

    // Placeholder / half-built code in production paths (common AI leftovers)
    // Skip regex literals and long prose strings (rule definitions, prompts) that merely mention these words.
    const ph = [...text.matchAll(new RegExp(PLACEHOLDER.source, "gi"))].find((m) => {
      const l = text.split("\n")[lineAt(text, m.index) - 1];
      return l.length < 200 && !/=\s*\/.+\/[gimsuy]*[;,]?\s*$/.test(l);
    });
    if (ph) {
      out.push(
        f("placeholder-code", "medium", "Placeholder or mock code in a production path", file, lineAt(text, ph.index), text.split("\n")[lineAt(text, ph.index) - 1], "ph", {
          why: "Unfinished stubs, mock data or empty handlers ship to users as features that silently do nothing.",
          fix: "Implement the real behaviour (or remove the UI that exposes it), and move mock data into test fixtures.",
        }),
      );
    }

    // Raw SQL string building
    const sql = (PY.test(file) ? RAW_SQL_PY : RAW_SQL_JS).exec(text);
    if (sql) {
      out.push(
        f("raw-sql-concat", "high", "SQL built from strings (injection risk)", file, lineAt(text, sql.index), text.split("\n")[lineAt(text, sql.index) - 1], "sql", {
          why: "Values interpolated into SQL text let an attacker change the query (SQL injection).",
          fix: "Use parameterised queries ($1 / ? placeholders, or the ORM's query builder) and pass values separately.",
        }),
      );
    }

    // Route handlers: validation, auth, error handling
    const route = routeKind(file, text);
    if (route?.mutating) {
      if (READS_BODY.test(text) && !VALIDATES.test(text) && !FIELD_READER.test(text)) {
        const guarded = hasBodyGuard && route.framework === "Express route";
        out.push(
          f("missing-input-validation", guarded ? "low" : "medium", "Route reads the request body without validating it", file, lineAt(text, READS_BODY.exec(text)!.index), text.split("\n")[lineAt(text, READS_BODY.exec(text)!.index) - 1], "validation", {
            framework: route.framework,
            why: guarded
              ? "An app-wide guard checks the body's shape, but this route still uses its fields unchecked: wrong types can crash the handler and extra fields can overwrite data (mass assignment)."
              : "Unvalidated input reaches business logic and the database: wrong types crash handlers and unexpected fields can overwrite data (mass assignment).",
            fix: PY.test(file) ? "Declare a pydantic model for the body and use it as the handler parameter." : "Define a zod schema for the body and parse it at the top of the handler (schema.safeParse(await req.json())), returning 400 on failure.",
          }),
        );
      }
      const gated = hasGlobalAuth && route.framework === "Express route";
      if (!AUTH.test(text) && !PUBLIC_ROUTE.test(file) && !gated) {
        out.push(
          f("route-missing-auth", "high", "Write endpoint with no visible auth check", file, null, `${route.framework} accepts POST/PUT/PATCH/DELETE and never checks who the caller is`, "auth", {
            framework: route.framework,
            why: "Anyone who finds the URL can call this endpoint. Static check: confirm with the API module's auth matrix once a staging URL is added.",
            fix: "Verify the session or token at the top of the handler (return 401 if missing) and check the caller owns the resource they are changing (403 otherwise). If the endpoint is meant to be public, add rate limiting and mark it ignored here.",
          }),
        );
      }
      if (JS_TS.test(file) && /\bawait\b/.test(text) && !/\btry\s*\{|\.catch\(/.test(text)) {
        out.push(
          f("route-no-error-handling", "low", "Route has no error handling", file, null, `${route.framework} awaits calls but has no try/catch`, "errors", {
            why: "An unhandled rejection returns a bare 500 (or crashes an Express process) and the error is not logged with context.",
            fix: "Wrap the handler body in try/catch, log the error with a request id, and return a generic error response.",
          }),
        );
      }
    }
  }

  if (todo.length) {
    const total = todo.reduce((s, t) => s + t.count, 0);
    out.push(
      f("todo-left", total > 20 ? "medium" : "low", `${total} TODO/FIXME comments in ${todo.length} files`, todo[0].file, todo[0].line, todo.slice(0, 6).map((t) => `${t.file} (${t.count}): ${t.first}`).join(" | "), "todo", {
        why: "TODO and FIXME markers left by AI-assisted coding often mark unfinished features or known bugs.",
        fix: "Resolve each TODO or turn it into a tracked issue and delete the comment. Files: " + todo.slice(0, 15).map((t) => t.file).join(", "),
      }),
    );
  }

  // ---------- import graph: cycles and unused exports ----------
  ctx.stage("Building import graph");
  const resolve = makeResolver(ctx);
  const edges = new Map<string, Set<string>>();
  const used = new Map<string, Set<string>>(); // file -> names imported by others
  for (const info of infos.values()) {
    const set = new Set<string>();
    for (const imp of info.imports) {
      const target = resolve(info.file, imp.spec);
      if (!target) continue;
      if (!imp.typeOnly) set.add(target);
      const u = used.get(target) ?? new Set<string>();
      imp.names.forEach((n) => u.add(n));
      used.set(target, u);
    }
    edges.set(info.file, set);
  }
  // Test files count as users of exports too.
  for (const file of source.filter((s) => TEST_FILE.test(s) && JS_TS.test(s))) {
    const text = ctx.read(file);
    if (!text) continue;
    try {
      for (const imp of parseFile(file, text).imports) {
        const target = resolve(file, imp.spec);
        if (target) imp.names.forEach((n) => (used.get(target) ?? used.set(target, new Set()).get(target)!).add(n));
      }
    } catch {
      /* ignore */
    }
  }
  for (const cycle of findCycles(edges).slice(0, 20)) {
    out.push(
      f("circular-import", cycle.length > 3 ? "medium" : "low", `Circular import between ${cycle.length} files`, cycle[0], null, cycle.join(" → ") + ` → ${cycle[0]}`, cycle.join("|"), {
        why: "Circular imports cause undefined values at load time and make modules impossible to understand in isolation.",
        fix: `Break the cycle (${cycle.join(", ")}): move the shared code into a new module both can import, or pass the dependency in as a parameter.`,
      }),
    );
  }
  // React Native / Expo pick x.web.tsx, x.ios.tsx… at build time for an import of "./x", and the
  // resolver only ever lands on one of them: names used from any variant count for all of them.
  const usedByStem = new Map<string, Set<string>>();
  for (const [file, names] of used) {
    const s = platformStem(file);
    const acc = usedByStem.get(s) ?? usedByStem.set(s, new Set()).get(s)!;
    names.forEach((n) => acc.add(n));
  }
  const unused: string[] = [];
  for (const info of infos.values()) {
    if (/(^|\/)(app|pages|routes)\//.test(info.file) || /(^|\/)(index|main|server|middleware|instrumentation)\.[jt]sx?$/.test(info.file)) continue;
    const u = usedByStem.get(platformStem(info.file));
    if (u?.has("*")) continue;
    for (const e of info.exports) {
      if (SPECIAL_EXPORTS.has(e.name) && e.name !== "default") continue;
      if (!u?.has(e.name)) unused.push(`${info.file}: ${e.name}`);
    }
  }
  if (unused.length) {
    const files = new Set(unused.map((u) => u.split(":")[0]));
    out.push(
      f("unused-exports", unused.length > 30 ? "medium" : "low", `${unused.length} exports are never imported`, [...files][0], null, unused.slice(0, 10).join(" | "), "unused", {
        why: "Dead code from earlier AI iterations still has to be read, type-checked and maintained, and it hides which helpers are real.",
        fix: "Delete exports that are truly unused (check for dynamic imports and external consumers first). Candidates: " + unused.slice(0, 40).join("; "),
      }),
    );
  }

  // ---------- duplication ----------
  ctx.stage("Looking for duplicated code");
  out.push(...duplication(ctx, prod));

  // ---------- repo-level hygiene ----------
  const hasTests = source.some((s) => TEST_FILE.test(s));
  const pkgText = ctx.read("package.json") ?? "";
  const testScript = /"test"\s*:\s*"(?!echo \\"Error: no test specified)/.test(pkgText);
  if (prod.length >= 5 && !hasTests && !testScript) {
    out.push(
      f("no-tests", "medium", "No automated tests", null, null, `${prod.length} source files and no test files or test script`, "tests", {
        why: "Without tests, every AI edit can break existing behaviour unnoticed.",
        fix: "Add a test runner (Vitest for JS/TS, pytest for Python) with tests for the core flows (auth, the main create/edit/delete actions, payments) and a `test` script.",
      }),
    );
  }

  const readme = ctx.files.find((p) => /^readme(\.md|\.mdx|\.txt|\.rst)?$/i.test(p));
  if (!readme) {
    out.push(
      f("readme-missing", "low", "No README", null, null, "No README at the repo root", "readme", {
        why: "New developers (and Claude) have no setup or run instructions.",
        fix: "Add a README with: what the app does, prerequisites, setup (env vars), how to run, test and deploy.",
      }),
    );
  } else {
    const r = (ctx.read(readme) ?? "").toLowerCase();
    const missing = [["setup/install", /install|setup|getting started/], ["how to run", /npm run|pnpm|yarn|uvicorn|python|docker|run\b/], ["environment variables", /env|environment/]]
      .filter(([, re]) => !(re as RegExp).test(r))
      .map(([n]) => n as string);
    if (missing.length >= 2 || r.length < 200) {
      out.push(
        f("readme-incomplete", "low", "README is missing setup instructions", readme, null, `Missing: ${missing.join(", ") || "detail (very short)"}`, "readme", {
          why: "Incomplete setup docs make onboarding and reproducing bugs slow.",
          fix: `Add sections to ${readme} for ${missing.join(", ") || "setup, running and environment variables"}.`,
        }),
      );
    }
  }

  const envNames = new Set<string>();
  for (const file of prod) {
    for (const m of (ctx.read(file) ?? "").matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[["']([A-Z][A-Z0-9_]+)["']\]|os\.(?:environ(?:\.get)?\(?\[?|getenv\()\s*["']([A-Z][A-Z0-9_]+)/g)) {
      envNames.add(m[1] ?? m[2] ?? m[3]);
    }
  }
  ["NODE_ENV", "PORT", "VERCEL", "VERCEL_ENV", "VERCEL_URL", "CI", "NEXT_RUNTIME"].forEach((n) => envNames.delete(n));
  if (envNames.size) {
    const example = ctx.files.find((p) => /(^|\/)\.env\.(example|sample|template)$/.test(p));
    const listed = example ? ctx.read(example) ?? "" : "";
    const undocumented = [...envNames].filter((n) => !new RegExp(`^\\s*(export\\s+)?${n}\\s*=`, "m").test(listed)).sort();
    if (undocumented.length) {
      out.push(
        f("env-undocumented", "low", example ? `${undocumented.length} env variables missing from ${example}` : "No .env.example for the env variables the code reads", example ?? null, null, undocumented.slice(0, 20).join(", "), "env", {
          why: "Without a documented list of env variables, deploys fail at runtime and secrets get shared ad hoc.",
          fix: `Add these names (empty values) to ${example ?? ".env.example"}: ${undocumented.join(", ")}`,
        }),
      );
    }
  }

  try {
    out.push(...(await claudeReview(ctx)));
  } catch (err) {
    console.warn(`[testpilot] Claude review skipped: ${err instanceof Error ? err.message : err}`);
  }

  return out;
}

/** jscpd-style: hash every window of normalized lines and report blocks seen in two places. */
function duplication(ctx: ModuleContext, files: string[]): RawFinding[] {
  const seen = new Map<string, { file: string; line: number }>();
  const pairs = new Map<string, { a: string; aLine: number; b: string; bLine: number; windows: number }>();
  for (const file of files) {
    const text = ctx.read(file);
    if (!text || text.length > MAX_FILE_BYTES) continue;
    const norm: { t: string; line: number }[] = [];
    text.split("\n").forEach((l, i) => {
      const t = l.trim();
      if (t.length < 4 || /^(\/\/|#|\*|\/\*|import |from |export \{|\}|\{|\);?|\]|<\/)/.test(t)) return;
      norm.push({ t: t.replace(/\s+/g, " "), line: i + 1 });
    });
    const localSeen = new Set<string>();
    for (let i = 0; i + DUP_WINDOW <= norm.length; i++) {
      const h = crypto.createHash("sha1").update(norm.slice(i, i + DUP_WINDOW).map((n) => n.t).join("\n")).digest("hex");
      if (localSeen.has(h)) continue;
      localSeen.add(h);
      const prev = seen.get(h);
      if (!prev) {
        seen.set(h, { file, line: norm[i].line });
        continue;
      }
      if (prev.file === file && Math.abs(prev.line - norm[i].line) < DUP_WINDOW) continue;
      const key = `${prev.file}|${file}`;
      const p = pairs.get(key);
      if (p) p.windows++;
      else pairs.set(key, { a: prev.file, aLine: prev.line, b: file, bLine: norm[i].line, windows: 1 });
    }
  }
  return [...pairs.values()]
    .sort((x, y) => y.windows - x.windows)
    .slice(0, 25)
    .map((p) => {
      const lines = p.windows + DUP_WINDOW - 1;
      return f(
        "duplicate-code",
        lines >= 40 ? "medium" : "low",
        p.a === p.b ? `~${lines} duplicated lines inside ${path.posix.basename(p.a)}` : `~${lines} lines duplicated between two files`,
        p.b,
        p.bLine,
        `${p.a}:${p.aLine} ≈ ${p.b}:${p.bLine}`,
        `${p.a}|${p.b}`,
        {
          why: "Copy-pasted helpers drift apart: a bug fixed in one copy stays in the other.",
          fix: `Extract the shared block (${p.a} line ${p.aLine} and ${p.b} line ${p.bLine}) into one helper and call it from both places.`,
        },
      );
    });
}

export const structureModule: ScanModule = {
  id: "structure",
  name: "Code structure",
  description: "Long files and functions, circular imports, duplication, dead exports, missing validation/auth on routes, raw SQL, AI leftovers, tests and docs",
  run: runStructure,
};
