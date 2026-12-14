// Builds fixtures/broken-repo: a deliberately leaky Next.js + Supabase repo with a
// known set of planted problems, so every TestPilot gate has something to prove against.
// All "keys" are random fakes, assembled at runtime so this script itself contains no
// secret-shaped strings (keeps GitHub push protection quiet if TestPilot is pushed).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const root = path.resolve(process.argv[2] ?? "fixtures/broken-repo");
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const rand = (n, chars = ALNUM) => Array.from(crypto.randomBytes(n), (b) => chars[b % chars.length]).join("");
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

const fake = {
  anthropic: ["sk", "ant", "api03"].join("-") + "-" + rand(93),
  openai: ["sk", "proj"].join("-") + "-" + rand(48) + "T3Blbk" + "FJ" + rand(24),
  stripeLive: ["sk", "live"].join("_") + "_" + rand(32),
  awsId: "AK" + "IA" + rand(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"),
  google: "AI" + "za" + rand(35),
  github: "gh" + "p_" + rand(36),
  serviceRole: [b64u({ alg: "HS256", typ: "JWT" }), b64u({ iss: "supabase", ref: "abcdefghijklmnop", role: "service" + "_role", iat: 1700000000, exp: 2000000000 }), rand(43)].join("."),
  anon: [b64u({ alg: "HS256", typ: "JWT" }), b64u({ iss: "supabase", ref: "abcdefghijklmnop", role: "anon", iat: 1700000000, exp: 2000000000 }), rand(43)].join("."),
  dbPassword: rand(20),
  jwtSecret: rand(40),
};

const write = (rel, text) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text.replace(/^\n/, ""));
};
const git = (...args) =>
  execFileSync("git", ["-c", "user.name=TestPilot Fixture", "-c", "user.email=fixture@testpilot.test", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" });

git("init", "--quiet", "--initial-branch=main");

// ---- Commit 1: the leaky app ----
const deps = { next: "15.0.0", react: "19.0.0", "@supabase/supabase-js": "2.45.0", lodash: "4.17.20", axios: "0.21.0", request: "2.88.2" };
write("package.json", JSON.stringify({ name: "broken-repo", private: true, dependencies: deps, devDependencies: { typescript: "5.6.0" } }, null, 2));
// Lockfile pins known-vulnerable versions (lodash CVE-2021-23337, axios CVE-2021-3749, next CVE-2025-29927) and a deprecated package (request).
const lockPkgs = { "": { name: "broken-repo", dependencies: deps, devDependencies: { typescript: "5.6.0" } } };
for (const [n, v] of Object.entries(deps)) lockPkgs[`node_modules/${n}`] = { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n.split("/").pop()}-${v}.tgz` };
lockPkgs["node_modules/typescript"] = { version: "5.6.0", dev: true };
lockPkgs["node_modules/follow-redirects"] = { version: "1.14.0" }; // transitive via axios, also vulnerable
write("package-lock.json", JSON.stringify({ name: "broken-repo", lockfileVersion: 3, requires: true, packages: lockPkgs }, null, 2));
write("worker/requirements.txt", `
requests==2.19.0
flask
pyyaml>=5
`);
write("worker/jobs.py", `
import os
import sqlite3

def find_user(conn, email):
    cur = conn.cursor()
    cur.execute(f"SELECT * FROM users WHERE email = '{email}'")
    return cur.fetchone()

def run():
    try:
        token = os.environ.get("WORKER_TOKEN")
        return token
    except:
        pass
`);
write(".env", `
NEXT_PUBLIC_SUPABASE_URL=https://abcdefghijklmnop.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=${fake.anon}
NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY=${fake.serviceRole}
DATABASE_URL=postgresql://postgres:${fake.dbPassword}@db.abcdefghijklmnop.supabase.co:5432/postgres
JWT_SECRET=${fake.jwtSecret}
`);
write(".env.example", `
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
OPENAI_API_KEY=your_openai_key_here
`);
write("src/lib/supabase.ts", `
"use client";
import { createClient } from "@supabase/supabase-js";

export const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY!,
);
`);
write("src/lib/ai.ts", `
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ apiKey: "${fake.anthropic}" });
export default client;
`);
write("src/app/api/pay/route.ts", `
import Stripe from "stripe";
import { NextResponse } from "next/server";

const stripe = new Stripe("${fake.stripeLive}");

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const intent = await stripe.paymentIntents.create({ amount: body.amount, currency: "inr" });
    return NextResponse.json(intent);
  } catch (err: any) {
    return NextResponse.json({ error: err.message, stack: err.stack }, { status: 500 });
  }
}
`);
write("src/app/api/debug/route.ts", `
export async function GET() {
  console.log("stripe key", process.env.STRIPE_SECRET_KEY);
  return new Response("ok");
}
`);
write("src/config/maps.ts", `
export const MAPS_KEY = "${fake.google}";
`);
write("scripts/deploy.sh", `
#!/bin/sh
export AWS_ACCESS_KEY_ID=${fake.awsId}
export GITHUB_TOKEN=${fake.github}
`);
write("supabase/migrations/0001_init.sql", `
create table public.profiles (
  id uuid primary key references auth.users,
  full_name text,
  phone text
);
create table public.orders (
  id bigserial primary key,
  user_id uuid references auth.users,
  amount_paise integer not null
);
alter table public.profiles enable row level security;
insert into storage.buckets (id, name, public) values ('invoices', 'invoices', true);
`);
write("src/server.ts", `
import cors from "cors";
export const corsOptions = { origin: "*", credentials: true };
export const middleware = cors(corsOptions);
`);
// ---- Structure problems ----
write("src/app/api/orders/route.ts", `
import { db } from "@/lib/db";
import dayjs from "dayjs";

export async function POST(req: Request) {
  const body = await req.json();
  const rows = await db.query(\`SELECT * FROM orders WHERE user_id = '\${body.userId}' AND created > '\${dayjs().format()}'\`);
  return Response.json(rows);
}
`);
write("src/lib/db.ts", `
import { formatOrder } from "./orders";
export const db = { query: async (sql: string) => [] as unknown[] };
export function describeOrder(o: { id: number }) {
  return formatOrder(o);
}
`);
write("src/lib/orders.ts", `
import { describeOrder } from "./db";
export function formatOrder(o: { id: number }) {
  return "Order #" + o.id;
}
export function orderLabel(o: { id: number }) {
  return describeOrder(o);
}
`);
const priceBlock = (name) => `
export function ${name}(items: { price: number; qty: number; tax?: number }[]) {
  let subtotal = 0;
  let taxTotal = 0;
  for (const item of items) {
    const line = item.price * item.qty;
    subtotal += line;
    taxTotal += line * (item.tax ?? 0.18);
  }
  const rounded = Math.round((subtotal + taxTotal) * 100) / 100;
  const discount = rounded > 5000 ? rounded * 0.05 : 0;
  const shipping = rounded - discount > 999 ? 0 : 49;
  const total = rounded - discount + shipping;
  console.log("computed total", total);
  return { subtotal, taxTotal, discount, shipping, total };
}
`;
write("src/lib/cart.ts", priceBlock("cartTotal"));
write("src/lib/checkout.ts", priceBlock("checkoutTotal"));
write("src/components/Dashboard.tsx", `
"use client";
// TODO: hook up real API
const mockData = [{ id: 1, name: "Test user" }];

export default function Dashboard() {
  return (
    <div>
      {mockData.map((u) => <p key={u.id}>{u.name}</p>)}
      <button onClick={() => {}}>Export</button>
    </div>
  );
}
`);
const longFn = ["export function buildReport(rows: number[]) {", "  const out: string[] = [];"];
for (let i = 0; i < 90; i++) longFn.push(`  out.push("row ${i}: " + (rows[${i}] ?? 0).toFixed(2));`);
longFn.push("  return out.join(\"\\n\");", "}");
const filler = [];
for (let i = 0; i < 460; i++) filler.push(`export const LABEL_${i} = "label-${i}";`);
write("src/lib/report.ts", [...longFn, ...filler].join("\n") + "\n");

// Missing features module: sign-in without password reset, half-built features.
write("src/app/login/page.tsx", `
"use client";
import { supabase } from "@/lib/supabase";

export default function Login() {
  async function handleLogin(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    await supabase.auth.signInWithPassword({ email: String(data.get("email")), password: String(data.get("password")) });
  }
  return (
    <form onSubmit={handleLogin}>
      <input name="email" type="email" />
      <input name="password" type="password" />
      <button>Sign in</button>
    </form>
  );
}
`);
write("src/components/NewsletterForm.tsx", `
"use client";
import { useState } from "react";

export function NewsletterForm() {
  const [email, setEmail] = useState("");
  return (
    <form onSubmit={(e) => { e.preventDefault(); console.log("subscribe", email); }}>
      <input value={email} onChange={(e) => setEmail(e.target.value)} />
      <button type="submit">Subscribe</button>
    </form>
  );
}
`);
write("src/app/api/products/route.ts", `
const sampleProducts = [
  { id: 1, name: "Sample product", price: 499 },
  { id: 2, name: "Another sample", price: 999 },
];

export async function GET() {
  return Response.json(sampleProducts);
}
`);
// Must NOT be flagged as half-built: wired button, form that posts, real route.
write("src/components/OrderActions.tsx", `
"use client";
export function OrderActions({ id }: { id: number }) {
  async function cancel() {
    await fetch("/api/orders/" + id, { method: "DELETE" });
  }
  async function onSave(e: React.FormEvent) {
    e.preventDefault();
    await fetch("/api/orders/" + id, { method: "PATCH" });
  }
  return (
    <form onSubmit={onSave}>
      <button type="button" onClick={cancel}>Cancel order</button>
      <button>Save</button>
    </form>
  );
}
`);

// Things that must NOT be flagged (false-positive guards):
write("src/lib/public.ts", `
// Public by design: anon key + URL are safe with RLS on.
export const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
export const placeholder = { apiKey: "your_api_key_here_xxxxxxxxxxxx" };
export const docsExample = "AK" + "IAIOSFODNN7EXAMPLE";
export const localDb = "postgres://postgres:postgres@localhost:5432/dev";
`);
git("add", "-A");
git("commit", "--quiet", "-m", "Initial app");

// ---- Commit 2: someone "removes" a key; it stays in history ----
write("src/lib/openai.ts", `export const OPENAI_KEY = "${fake.openai}";\n`);
git("add", "-A");
git("commit", "--quiet", "-m", "Add OpenAI helper");
fs.rmSync(path.join(root, "src/lib/openai.ts"));
write("src/lib/openai.ts", `export const OPENAI_KEY = process.env.OPENAI_API_KEY;\n`);
git("add", "-A");
git("commit", "--quiet", "-m", "Move OpenAI key to env");

// Expected findings, used by the CLI's --expect check.
const expected = [
  ...[
    "anthropic-api-key", "stripe-secret-key", "aws-access-key-id", "google-api-key", "github-token",
    "supabase-service-role-jwt", "database-url-password", "hardcoded-app-secret", "env-file-committed",
    "secret-in-public-env", "service-role-in-client", "supabase-rls-disabled", "supabase-public-bucket",
    "stack-trace-in-response", "secret-in-log", "cors-wildcard-credentials", "openai-api-key@history",
  ].map((r) => `secrets:${r}`),
  ...["dep-vulnerable", "dep-deprecated", "dep-undeclared", "lockfile-missing", "dep-unpinned"].map((r) => `dependencies:${r}`),
  // Registry data changes over time: these may or may not fire.
  "?dependencies:dep-abandoned", "?dependencies:dep-license",
  ...[
    "file-too-long", "function-too-long", "circular-import", "duplicate-code", "todo-left", "placeholder-code",
    "raw-sql-concat", "missing-input-validation", "route-missing-auth", "route-no-error-handling", "unused-exports",
    "no-tests", "readme-missing", "env-undocumented", "bare-except",
  ].map((r) => `structure:${r}`),
  // Live modules: planted in scripts/broken-app.mjs (run it, then scan with --target http://127.0.0.1:3200).
  ...[
    "missing-csp", "missing-nosniff", "clickjacking", "server-banner", "cookie-flags", "cors-reflects-origin",
    "write-without-auth", "sql-injection", "crash-on-bad-input", "password-hash-exposed", "pii-without-auth",
    "reflected-xss", "slow-endpoint", "stack-trace-exposed", "endpoint-5xx",
    "duplicate-accepted", "idor", "session-not-verified", "admin-route-open-to-users", "disabled-account-api-access", "no-rate-limit", "accepts-empty-body",
  ].map((r) => `api:${r}`),
  ...[
    "page-5xx", "broken-link", "js-error", "console-error", "failed-request", "form-submit-fails", "form-does-nothing",
    "login-fails", "disabled-user-login", "browser-only-error",
  ].map((r) => `e2e:${r}`),
  ...[
    "horizontal-overflow", "overlapping-controls", "broken-image", "too-many-fonts",
    "a11y-image-alt", "a11y-color-contrast", "a11y-html-has-lang", "a11y-target-size",
  ].map((r) => `ui:${r}`),
  "ui:focus-order", "ui:focus-not-visible", "ui:inconsistent-spacing",
  "?ui:slow-lcp", "?ui:layout-shift", "?ui:a11y-label", "?ui:focus-trap", "?api:error-with-200", "?api:unpaginated-list", "?api:slow-with-volume", "?api:slow-search-with-volume",
  "?load:db-heavy-route", "?load:fails-expected-load", "?load:no-recovery-after-spike", "?load:degrades-over-time",
  "load:breaking-point", "?load:slow-baseline", "?load:slow-under-load",
  // Missing features (static; the live app can turn the 404 and SEO items present or partial).
  ...[
    "missing-password-reset", "missing-terms-privacy", "missing-error-pages", "missing-email-verification",
    "missing-search", "mock-data-route", "form-not-saving", "button-no-handler",
  ].map((r) => `features:${r}`),
  ...[
    "missing-not-found-page", "partial-not-found-page", "missing-seo-meta", "partial-seo-meta", "missing-roles", "partial-roles",
    "missing-backups", "partial-pagination", "missing-pagination", "missing-empty-states", "missing-loading-states",
    "missing-audit-log", "missing-analytics", "missing-settings", "missing-notifications", "partial-terms-privacy",
  ].map((r) => `?features:${r}`),
];
fs.writeFileSync(path.join(path.dirname(root), "broken-repo.expected.json"), JSON.stringify(expected, null, 2));
console.log(`Built ${root} with ${expected.filter((e) => !e.startsWith("?")).length} planted problems.`);
