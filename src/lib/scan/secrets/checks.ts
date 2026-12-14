import { fingerprint } from "@/lib/mask";
import type { RawFinding } from "./scanner";
import type { Severity } from "@/lib/db";

/**
 * Structural leak checks: things that are dangerous even when no recognisable
 * key format appears (committed .env files, secrets exposed to the browser,
 * tables without RLS, open Firestore rules, stack traces in responses).
 */
export type StructureCheck = (file: string, text: string, allFiles: string[]) => RawFinding[];

function f(
  ruleId: string,
  severity: Severity,
  title: string,
  file: string,
  line: number | null,
  evidence: string,
  meta: Record<string, string> = {},
  fpExtra = "",
): RawFinding {
  return {
    module: "secrets",
    ruleId,
    severity,
    title,
    file,
    line,
    commit: null,
    inHistoryOnly: false,
    evidence: evidence.trim().slice(0, 200),
    fingerprint: fingerprint("secrets", ruleId, file, fpExtra || line),
    meta,
  };
}

function eachLine(text: string, fn: (line: string, n: number) => void) {
  text.split(/\r?\n/).forEach((l, i) => fn(l, i + 1));
}

const committedEnvFile: StructureCheck = (file) => {
  const base = file.split("/").pop()!;
  if (!/^\.env(\..+)?$/.test(base)) return [];
  if (/\.(example|sample|template|dist|defaults)$/i.test(base)) return [];
  return [
    f("env-file-committed", "high", "Environment file committed to the repo", file, null, `${file} is tracked in git`, {
      fix: "Remove it from git (git rm --cached), add .env* to .gitignore, and commit a .env.example with empty values.",
    }, "file"),
  ];
};

const PUBLIC_PREFIX = /\b(NEXT_PUBLIC_|VITE_|REACT_APP_|EXPO_PUBLIC_|PUBLIC_|NUXT_PUBLIC_|GATSBY_)([A-Z0-9_]+)/g;
const SECRET_NAME = /(SECRET|SERVICE_ROLE|PRIVATE|PASSWORD|PASSWD|OPENAI|ANTHROPIC|CLAUDE|STRIPE_SECRET|STRIPE_SK|RAZORPAY_(KEY_)?SECRET|DATABASE_URL|DB_URL|ADMIN_KEY|WEBHOOK_SECRET|SENDGRID|RESEND|TWILIO_AUTH)/;
const PUBLIC_OK = /(ANON_KEY|PUBLISHABLE|_URL$|SITE_KEY|PUBLIC_KEY|KEY_ID$|MEASUREMENT_ID|APP_ID$|PROJECT_ID$)/;

const publicEnvSecret: StructureCheck = (file, text) => {
  if (!/\.(ts|tsx|js|jsx|mjs|cjs|vue|svelte|astro)$|(^|\/)\.env/.test(file)) return [];
  const out: RawFinding[] = [];
  const seen = new Set<string>();
  eachLine(text, (line, n) => {
    for (const m of line.matchAll(PUBLIC_PREFIX)) {
      const name = m[0];
      if (!SECRET_NAME.test(m[2]) || PUBLIC_OK.test(m[2]) || seen.has(name)) continue;
      seen.add(name);
      out.push(
        f("secret-in-public-env", "critical", `Secret exposed to the browser via ${m[1]}* variable`, file, n, line.replace(/=.*/, "=<value hidden>"), {
          variable: name,
          fix: `Rename to a server-only variable (drop the ${m[1]} prefix) and read it only in server code (API routes, server actions, edge functions).`,
        }, name),
      );
    }
  });
  return out;
};

const serviceRoleInClient: StructureCheck = (file, text) => {
  if (!/\.(tsx?|jsx?)$/.test(file)) return [];
  const isClient = /^\s*['"]use client['"]/m.test(text) || /(^|\/)(components|hooks|pages(?!\/api))\//.test(file);
  if (!isClient) return [];
  const out: RawFinding[] = [];
  eachLine(text, (line, n) => {
    if (/SERVICE_ROLE|service_role|serviceRole/.test(line) && !/^\s*(\/\/|\*)/.test(line)) {
      out.push(
        f("service-role-in-client", "critical", "Supabase service_role key used in client-side code", file, n, line, {
          fix: "Move admin queries to a server route using the key from server env only; use the anon key + RLS in client code.",
        }),
      );
    }
  });
  return out.slice(0, 1);
};

/** Supabase / Postgres migrations: every public table needs RLS enabled. */
const rlsDisabled: StructureCheck = (file, text, allFiles) => {
  if (!/\.sql$/i.test(file)) return [];
  const out: RawFinding[] = [];
  const created = [...text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi)];
  if (!created.length) return [];
  // RLS may be enabled in a later migration: look at every SQL file once (cached per allFiles array).
  const allSql = sqlCorpus(allFiles);
  for (const m of created) {
    const table = m[1];
    if (/^(schema_migrations|_prisma_migrations|migrations)$/i.test(table)) continue;
    const enabled = new RegExp(`alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:"?public"?\\.)?"?${table}"?\\s+enable\\s+row\\s+level\\s+security`, "i");
    // Also accept RLS enabled in a loop: format('alter table %I enable row level security') over a list naming the table.
    const loop = /format\([^)]*enable\s+row\s+level\s+security/i.test(allSql) && new RegExp(`'${table}'`).test(allSql);
    if (!enabled.test(allSql) && !loop) {
      const line = text.slice(0, m.index).split("\n").length;
      out.push(
        f("supabase-rls-disabled", "high", `Table "${table}" has no row level security`, file, line, m[0], {
          table,
          fix: `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY; then add policies so users can read/write only their own rows (auth.uid() = user_id).`,
        }, table),
      );
    }
  }
  return out;
};

let corpusCache: { key: string[]; sql: string } | null = null;
export let readFileForCorpus: (rel: string) => string = () => "";
export function setCorpusReader(fn: (rel: string) => string) {
  readFileForCorpus = fn;
  corpusCache = null;
}
function sqlCorpus(allFiles: string[]): string {
  if (corpusCache?.key === allFiles) return corpusCache.sql;
  const sql = allFiles.filter((p) => /\.sql$/i.test(p)).map((p) => readFileForCorpus(p)).join("\n");
  corpusCache = { key: allFiles, sql };
  return sql;
}

const publicBucket: StructureCheck = (file, text) => {
  const out: RawFinding[] = [];
  eachLine(text, (line, n) => {
    if (/storage\.buckets/i.test(line) && /\btrue\b/i.test(line) && /insert/i.test(line)) {
      out.push(f("supabase-public-bucket", "medium", "Public Supabase storage bucket", file, n, line, {
        fix: "Make the bucket private and serve files through signed URLs, unless every file in it is meant to be public.",
      }));
    } else if (/createBucket\([^)]*public\s*:\s*true/.test(line)) {
      out.push(f("supabase-public-bucket", "medium", "Public Supabase storage bucket", file, n, line, {
        fix: "Create the bucket with public: false and serve files through signed URLs.",
      }));
    }
  });
  return out;
};

const firestoreOpen: StructureCheck = (file, text) => {
  if (!/(firestore|storage|database)\.rules$|\.rules$/.test(file)) return [];
  const out: RawFinding[] = [];
  eachLine(text, (line, n) => {
    if (/allow\s+[a-z, ]*(read|write)[a-z, ]*:\s*if\s+true/i.test(line)) {
      out.push(f("firebase-rules-open", "critical", "Firebase rules allow anyone to read/write", file, n, line, {
        fix: "Require request.auth != null and match resource ownership (request.auth.uid == resource.data.userId).",
      }));
    }
  });
  return out;
};

const stackInResponse: StructureCheck = (file, text) => {
  if (!/\.(tsx?|jsx?|py)$/.test(file)) return [];
  const out: RawFinding[] = [];
  eachLine(text, (line, n) => {
    if (/(res\.(json|send|status\([^)]*\)\.(json|send))|NextResponse\.json|Response\.json|return\s+jsonify)\s*\([^)]*\b(err|error|e)\.stack/.test(line) ||
        /traceback\.format_exc\(\)/.test(line) && /return|Response|JSONResponse/.test(line)) {
      out.push(f("stack-trace-in-response", "medium", "Stack trace returned to the client", file, n, line, {
        fix: "Log the full error server-side and return a generic message with a request id.",
      }));
    }
  });
  return out;
};

const secretInLog: StructureCheck = (file, text) => {
  if (!/\.(tsx?|jsx?|py)$/.test(file)) return [];
  const out: RawFinding[] = [];
  eachLine(text, (line, n) => {
    if (/(console\.(log|info|debug|warn|error)|print|logger\.\w+)\s*\(.*(process\.env|os\.environ|getenv)[\[.(]['"]?\w*(KEY|SECRET|TOKEN|PASSWORD)/i.test(line)) {
      out.push(f("secret-in-log", "medium", "Secret value written to logs", file, n, line, {
        fix: "Remove the log line, or log only whether the value is set (Boolean(value)).",
      }));
    }
  });
  return out;
};

const corsWildcardCredentials: StructureCheck = (file, text) => {
  if (!/\.(tsx?|jsx?|py|json)$/.test(file)) return [];
  const wildcard = /(origin\s*:\s*['"]\*['"]|Access-Control-Allow-Origin['"]?\s*[,:]\s*['"]\*['"]|allow_origins\s*=\s*\[\s*['"]\*['"]\s*\])/;
  const creds = /(credentials\s*:\s*true|Access-Control-Allow-Credentials['"]?\s*[,:]\s*['"]true['"]|allow_credentials\s*=\s*True)/;
  if (!wildcard.test(text) || !creds.test(text)) return [];
  const line = text.split(/\r?\n/).findIndex((l) => wildcard.test(l)) + 1;
  return [
    f("cors-wildcard-credentials", "high", "CORS allows any origin with credentials", file, line, text.split(/\r?\n/)[line - 1] ?? "", {
      fix: "Replace * with an explicit allow-list of your own origins when credentials are enabled.",
    }),
  ];
};

export const STRUCTURE_CHECKS: StructureCheck[] = [
  committedEnvFile,
  publicEnvSecret,
  serviceRoleInClient,
  rlsDisabled,
  publicBucket,
  firestoreOpen,
  stackInResponse,
  secretInLog,
  corsWildcardCredentials,
];
