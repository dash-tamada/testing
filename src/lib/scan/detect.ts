import fs from "node:fs";
import path from "node:path";

/** Light stack detection for the "Stack:" line in fix prompts. */
export function detectStack(root: string): string {
  const parts: string[] = [];
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies } as Record<string, string>;
      const v = (n: string) => (deps[n] ? String(deps[n]).replace(/^[^\d]*/, "").split(".")[0] : "");
      if (deps.next) parts.push(`Next.js ${v("next")}`.trim());
      else if (deps.react) parts.push(`React ${v("react")}`.trim());
      if (deps.express) parts.push("Express");
      if (deps["@supabase/supabase-js"]) parts.push("Supabase");
      if (deps.firebase || deps["firebase-admin"]) parts.push("Firebase");
      if (deps.prisma || deps["@prisma/client"]) parts.push("Prisma");
      if (deps["drizzle-orm"]) parts.push("Drizzle");
      if (deps.typescript) parts.push("TypeScript");
    } catch {
      /* malformed package.json */
    }
  }
  const py = ["requirements.txt", "pyproject.toml"].map((f) => path.join(root, f)).find((p) => fs.existsSync(p));
  if (py) {
    const t = fs.readFileSync(py, "utf8").toLowerCase();
    if (t.includes("fastapi")) parts.push("FastAPI");
    if (t.includes("django")) parts.push("Django");
    if (t.includes("flask")) parts.push("Flask");
    if (!parts.length) parts.push("Python");
  }
  if (fs.existsSync(path.join(root, "supabase")) && !parts.includes("Supabase")) parts.push("Supabase");
  return parts.length ? parts.join(", ") : "unknown";
}

export interface DetectedSetup {
  framework: string;
  packageManager: string;
  install: string;
  start: string;
  port: number | null;
  db: string;
  envVars: string[];
  routes: { pages: string[]; api: string[] };
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "out", ".venv", "venv", "__pycache__", "coverage"]);

function walk(root: string, max = 4000): string[] {
  const out: string[] = [];
  const stack = [""];
  while (stack.length && out.length < max) {
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) stack.push(p);
      } else out.push(p);
    }
  }
  return out;
}

/** Route from a Next.js app/ or pages/ file path, or null. */
export function nextRoute(file: string): { kind: "page" | "api"; route: string } | null {
  const app = /^(?:src\/)?app\/(.*?)\/?(page|route)\.(t|j)sx?$/.exec(file) ?? /^(?:src\/)?app\/()(page|route)\.(t|j)sx?$/.exec(file);
  if (app) {
    const segs = app[1]
      .split("/")
      .filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"))
      .map((s) => s.replace(/^\[\[?\.\.\.(\w+)\]?\]$/, "*$1").replace(/^\[(\w+)\]$/, ":$1"));
    return { kind: app[2] === "route" ? "api" : "page", route: "/" + segs.join("/") };
  }
  const pages = /^(?:src\/)?pages\/(.*)\.(t|j)sx?$/.exec(file);
  if (pages && !/(^|\/)_(app|document|error)$/.test(pages[1])) {
    const r = "/" + pages[1].replace(/(^|\/)index$/, "").replace(/\[(\w+)\]/g, ":$1");
    return { kind: r.startsWith("/api") ? "api" : "page", route: r === "/" ? "/" : r.replace(/\/$/, "") };
  }
  return null;
}

/** Auto-detect how to run the repo (ARD repo page): shown for the owner to confirm or edit. Env var names only, never values. */
export function detectSetup(root: string): DetectedSetup {
  const files = walk(root);
  const has = (f: string) => files.includes(f);
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(root, f), "utf8");
    } catch {
      return "";
    }
  };
  const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : has("package-lock.json") || has("package.json") ? "npm" : has("poetry.lock") ? "poetry" : has("uv.lock") ? "uv" : has("requirements.txt") ? "pip" : "unknown";
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
  try {
    pkg = JSON.parse(read("package.json") || "{}");
  } catch {
    /* malformed */
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const pyReq = (read("requirements.txt") + read("pyproject.toml")).toLowerCase();
  const framework = deps.next ? "Next.js" : deps.nuxt ? "Nuxt" : deps["@sveltejs/kit"] ? "SvelteKit" : deps["@remix-run/node"] ? "Remix" : deps.vite ? "Vite" : deps.express ? "Express" : deps.fastify ? "Fastify" : pyReq.includes("fastapi") ? "FastAPI" : pyReq.includes("django") ? "Django" : pyReq.includes("flask") ? "Flask" : detectStack(root);
  const run = (s: string) => (pm === "npm" ? `npm run ${s}` : pm === "yarn" ? `yarn ${s}` : pm === "pnpm" ? `pnpm ${s}` : pm === "bun" ? `bun run ${s}` : s);
  const scripts = pkg.scripts ?? {};
  const install = ({ npm: "npm ci", yarn: "yarn install --frozen-lockfile", pnpm: "pnpm install --frozen-lockfile", bun: "bun install", poetry: "poetry install", uv: "uv sync", pip: "pip install -r requirements.txt" } as Record<string, string>)[pm] ?? "";
  const start =
    scripts.dev ? run("dev")
    : scripts.start ? run("start")
    : framework === "FastAPI" ? "uvicorn main:app --port 8000"
    : framework === "Django" ? "python manage.py runserver"
    : framework === "Flask" ? "flask run"
    : "";
  const portMatch = /(?:-p|--port)[ =](\d{2,5})/.exec(scripts.dev ?? scripts.start ?? "");
  const port = portMatch ? Number(portMatch[1]) : framework === "Next.js" || framework === "Nuxt" || framework === "Remix" ? 3000 : framework === "Vite" || framework === "SvelteKit" ? 5173 : ["FastAPI", "Django"].includes(framework) ? 8000 : framework === "Flask" ? 5000 : null;
  const db =
    deps["@supabase/supabase-js"] || has("supabase/config.toml") ? "Supabase (Postgres)"
    : deps["@prisma/client"] || deps.prisma ? `Prisma (${/provider\s*=\s*"(\w+)"/.exec(read(files.find((f) => f.endsWith("schema.prisma")) ?? ""))?.[1] ?? "unknown"})`
    : deps["drizzle-orm"] ? "Drizzle"
    : deps.mongoose || deps.mongodb ? "MongoDB"
    : deps.pg || deps.postgres || pyReq.includes("psycopg") ? "Postgres"
    : deps.mysql2 ? "MySQL"
    : deps["better-sqlite3"] || pyReq.includes("sqlite") ? "SQLite"
    : deps.firebase || deps["firebase-admin"] ? "Firestore"
    : "none detected";
  const env = new Set<string>();
  for (const f of files.filter((f) => /(^|\/)\.env\.(example|sample|template)$/.test(f))) for (const m of read(f).matchAll(/^\s*([A-Z][A-Z0-9_]+)\s*=/gm)) env.add(m[1]);
  for (const f of files.filter((f) => /\.(ts|tsx|js|mjs|py)$/.test(f)).slice(0, 1500)) {
    const t = read(f);
    for (const m of t.matchAll(/process\.env\.([A-Z][A-Z0-9_]+)|import\.meta\.env\.([A-Z][A-Z0-9_]+)|os\.(?:environ\.get|getenv)\(\s*["']([A-Z][A-Z0-9_]+)/g)) env.add(m[1] ?? m[2] ?? m[3]);
  }
  for (const n of ["NODE_ENV", "PORT", "CI"]) env.delete(n);
  const pages: string[] = [];
  const api: string[] = [];
  for (const f of files) {
    const r = nextRoute(f);
    if (r) (r.kind === "api" ? api : pages).push(r.route);
  }
  return { framework, packageManager: pm, install, start, port, db, envVars: [...env].sort().slice(0, 80), routes: { pages: [...new Set(pages)].sort(), api: [...new Set(api)].sort() } };
}
