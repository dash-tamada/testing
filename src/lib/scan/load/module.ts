import fs from "node:fs";
import path from "node:path";
import { fingerprint } from "@/lib/mask";
import { discoverEndpoints } from "@/lib/live/routes";
import { guardedHttp, type GuardedHttp } from "@/lib/live/http";
import { openSessions } from "@/lib/live/sessions";
import type { Severity } from "@/lib/db";
import { SkipModule, type ModuleContext, type RawFinding, type ScanModule } from "@/lib/scan/types";

/**
 * Load and performance (ARD module 6), built in because k6 is not installed:
 * ramps virtual users through stages, records p50/p95/p99 and error rate, and
 * stops at the first stage that breaks so the app is not hammered further.
 * Guardrails: only verified targets, only when load testing is switched on for
 * the target, and smaller stages for production.
 */

export const STAGING_STAGES = [1, 5, 10, 25, 50];
export const PRODUCTION_STAGES = [1, 3, 5, 10];
const STAGE_SECONDS = Number(process.env.TESTPILOT_LOAD_STAGE_SECONDS || 8);
const BREAK_ERROR_RATE = 0.05;
const BREAK_P95_MS = 2000;

export interface StageResult {
  vus: number;
  requests: number;
  rps: number;
  p50: number;
  p95: number;
  p99: number;
  errorRate: number;
  rateLimited: number;
  slowest: { path: string; p95: number } | null;
  /** p95 per path in ms. */
  byPath?: Record<string, number>;
  label?: string;
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

export async function runStage(http: GuardedHttp, paths: string[], vus: number, seconds: number, headersFor: (vu: number, path: string) => Record<string, string> = () => ({})): Promise<StageResult> {
  let until = Date.now() + seconds * 1000;
  const lat: number[] = [];
  const byPath = new Map<string, number[]>();
  let errors = 0;
  let limited = 0;
  let n = 0;
  await Promise.all(
    Array.from({ length: vus }, async (_, v) => {
      let i = v;
      while (Date.now() < until) {
        const p = paths[i++ % paths.length];
        const r = await http.request(p, { timeoutMs: 10_000, headers: headersFor(v, p) });
        n++;
        if (r.status === 429) limited++;
        else if (r.error || r.status >= 500) errors++;
        // Clearly broken: stop the stage now instead of hammering a failing app.
        if (n >= 100 && errors / n > 0.5) until = 0;
        lat.push(r.ms);
        (byPath.get(p) ?? byPath.set(p, []).get(p)!).push(r.ms);
      }
    }),
  );
  lat.sort((a, b) => a - b);
  let slowest: StageResult["slowest"] = null;
  const per: Record<string, number> = {};
  for (const [p, ms] of byPath) {
    const p95 = percentile(ms.sort((a, b) => a - b), 95);
    per[p] = Math.round(p95);
    if (!slowest || p95 > slowest.p95) slowest = { path: p, p95 };
  }
  const r = (x: number) => Math.round(x);
  return { vus, requests: n, rps: Math.round((n / seconds) * 10) / 10, p50: r(percentile(lat, 50)), p95: r(percentile(lat, 95)), p99: r(percentile(lat, 99)), errorRate: n ? errors / n : 1, rateLimited: limited, slowest: slowest && { path: slowest.path, p95: r(slowest.p95) }, byPath: per };
}

export function broke(s: StageResult): boolean {
  return s.errorRate > BREAK_ERROR_RATE || s.p95 > BREAK_P95_MS;
}

export type LoadProfile = "smoke" | "load" | "stress" | "spike" | "soak";
export const PROFILES: Record<LoadProfile, string> = {
  smoke: "Smoke: 5 users for 1 minute",
  load: "Load: expected peak for 10 minutes",
  stress: "Stress: ramp until the error rate passes 5%",
  spike: "Spike: sudden jump to 5x peak, then back, checking recovery",
  soak: "Soak: steady half-peak load for 1 hour, watching for slow-down",
};
/** Scales every duration (tests and quick looks: TESTPILOT_LOAD_TIME_SCALE=0.05). */
const SCALE = Number(process.env.TESTPILOT_LOAD_TIME_SCALE || 1);

interface Step { vus: number; seconds: number; label: string }

export function profileSteps(profile: LoadProfile, peak: number, production: boolean): Step[] {
  const cap = (n: number) => Math.max(1, Math.min(production ? 10 : 200, Math.round(n)));
  const sec = (n: number) => Math.max(2, Math.round(n * SCALE));
  switch (profile) {
    case "smoke":
      return [{ vus: cap(5), seconds: sec(60), label: "smoke" }];
    case "load":
      return [{ vus: cap(peak / 2), seconds: sec(60), label: "warm-up" }, { vus: cap(peak), seconds: sec(540), label: "peak" }];
    case "spike":
      return [{ vus: cap(2), seconds: sec(30), label: "before" }, { vus: cap(peak * 5), seconds: sec(30), label: "spike" }, { vus: cap(2), seconds: sec(30), label: "recovery" }];
    case "soak": {
      const n = 6;
      return Array.from({ length: n }, (_, i) => ({ vus: cap(peak / 2), seconds: sec(600), label: `soak ${i * 10}-${i * 10 + 10} min` }));
    }
    default:
      return (production ? PRODUCTION_STAGES : STAGING_STAGES).map((v) => ({ vus: v, seconds: STAGE_SECONDS, label: `${v} users` }));
  }
}

export async function runLoad(ctx: ModuleContext): Promise<RawFinding[]> {
  const t = ctx.target!;
  if (!t.allowLoad) throw new SkipModule("Load testing is off for this target. Turn it on in the target settings (staging only, unless you mark it otherwise).");
  const profile = (t.loadProfile ?? "stress") as LoadProfile;
  const peak = t.loadPeak ?? 20;
  const steps = profileSteps(profile, peak, t.isProduction);

  ctx.stage("Choosing endpoints");
  const eps = (await discoverEndpoints(ctx.files, ctx.read, t.http)).filter((e) => e.method === "GET" && !e.dynamic);
  const candidates = [new URL(t.url).pathname || "/", ...eps.map((e) => e.path)].filter((p, i, a) => a.indexOf(p) === i).slice(0, 8);
  // Scenarios reuse the API flows with the dummy accounts: signed-in users also hit endpoints that need a session.
  const sessions = t.credentials.length ? await openSessions(t, { roles: ["user", "admin"] }).catch(() => []) : [];
  const ok: string[] = [];
  const authOnly = new Set<string>();
  for (const p of candidates) {
    const r = await t.http.request(p);
    if (!r.error && r.status < 400) ok.push(p);
    else if (sessions[0] && (r.status === 401 || r.status === 403)) {
      const a = await t.http.request(p, { headers: sessions[0].headers });
      if (!a.error && a.status < 400) (ok.push(p), authOnly.add(p));
    }
  }
  if (!ok.length) throw new Error("No endpoint answered a single request, so there is nothing to load test");
  const headersFor = (vu: number, p: string) => (sessions.length && (authOnly.has(p) || vu % 2 === 1) ? sessions[vu % sessions.length].headers : {});

  const results: StageResult[] = [];
  let breakAt: StageResult | null = null;
  for (const step of steps) {
    ctx.stage(`${PROFILES[profile].split(":")[0]}: ${step.label}, ${step.vus} user${step.vus === 1 ? "" : "s"} for ${step.seconds}s`);
    // Own client per stage: the shared one caps modules at 4 parallel requests.
    const s = await runStage(guardedHttp(t.origin, { concurrency: step.vus }), ok, step.vus, step.seconds, headersFor);
    s.label = step.label;
    results.push(s);
    if (broke(s) && !breakAt) {
      breakAt = s;
      if (profile === "stress" || profile === "smoke" || profile === "load") break;
    }
  }
  const growth = pathGrowth(results);
  const report = { profile, profileName: PROFILES[profile], peak, paths: ok, signedIn: sessions.length, stages: results, breakAt: breakAt?.vus ?? null, growth };
  fs.writeFileSync(path.join(ctx.artifacts.dir, "load.json"), JSON.stringify(report, null, 1));
  ctx.report(report);

  const findings: RawFinding[] = [];
  const add = (ruleId: string, severity: Severity, title: string, where: string, evidence: string, why: string, fix: string) =>
    findings.push({ module: "load", ruleId, severity, title, file: where, line: null, commit: null, inHistoryOnly: false, evidence, fingerprint: fingerprint("load", ruleId, where), meta: { why, fix } });
  const fmt = (s: StageResult) => `${!s.label || s.label === `${s.vus} users` ? `${s.vus} users` : `${s.label} (${s.vus} users)`}: ${s.rps} req/s, p50 ${s.p50} ms, p95 ${s.p95} ms, p99 ${s.p99} ms, ${(s.errorRate * 100).toFixed(1)}% errors`;

  if (breakAt && (profile === "stress" || profile === "spike")) {
    const why = breakAt.errorRate > BREAK_ERROR_RATE ? `${(breakAt.errorRate * 100).toFixed(0)}% of requests failed` : `p95 latency reached ${breakAt.p95} ms`;
    add("breaking-point", breakAt.vus <= 10 ? "high" : breakAt.vus <= 25 ? "medium" : "low", `App breaks at ${breakAt.vus} concurrent users`, "load test", `${why}. ${fmt(breakAt)}`,
      "A modest traffic spike (a launch, a shared link) will take the app down or make it unusable.", "Profile the slowest endpoint under load: add DB indexes and connection pooling, cache read-heavy responses, and move heavy work to a queue.");
  }
  if (breakAt && (profile === "smoke" || profile === "load")) {
    add("fails-expected-load", profile === "smoke" ? "high" : "high", `App fails the ${profile} test at ${breakAt.vus} users`, "load test", fmt(breakAt),
      profile === "smoke" ? "The app cannot serve even five people at once." : `The app cannot hold the expected peak of ${peak} concurrent users.`, "Fix the slowest endpoint first (indexes, pooling, caching), then re-run this profile.");
  }
  if (profile === "spike") {
    const rec = results[results.length - 1];
    if (rec && broke(rec)) add("no-recovery-after-spike", "high", "App does not recover after a traffic spike", "load test", fmt(rec), "After a short spike the app keeps failing even at low traffic, so one burst causes a long outage.", "Add timeouts and back-pressure (queue or shed load), cap DB connections, and make sure crashed workers restart.");
  }
  if (profile === "soak" && results.length >= 2) {
    const first = results[0];
    const last = results[results.length - 1];
    if (last.p95 > first.p95 * 1.5 && last.p95 - first.p95 > 200) add("degrades-over-time", "medium", "Responses slow down over time under steady load", "load test", `p95 went from ${first.p95} ms to ${last.p95} ms over the soak`, "Latency creeps up with uptime, typically a memory leak, an unbounded cache or growing tables without indexes.", "Watch memory and DB connections during a soak; fix leaks and add indexes for tables that grow per request.");
  }
  const single = results[0];
  if (single && single.vus <= 5 && single.p95 > 1000) add("slow-baseline", "medium", "Slow even with a single user", single.slowest?.path ?? "/", fmt(single), "Every user waits more than a second.", "Profile the slowest endpoint with one user first; fix N+1 queries and missing indexes.");
  const ten = results.find((s) => s.vus === 10);
  if (ten && !broke(ten) && ten.p95 > 1000) add("slow-under-load", "medium", "p95 above 1 second at 10 users", ten.slowest?.path ?? "/", fmt(ten), "Responses slow down sharply with a little concurrency.", "Look for locks, synchronous work and per-request DB connections in the slowest endpoint.");
  for (const g of growth.filter((x) => x.factor >= 3 && x.last > 500).slice(0, 3)) {
    add("db-heavy-route", "medium", "Endpoint slows down sharply as users are added", g.path, `p95 ${g.first} ms with ${results[0].vus} user(s) -> ${g.last} ms at ${results[results.length - 1].vus} users (x${g.factor})`,
      "This route's cost grows with concurrency, which usually means heavy or locking database work per request.", "Check the queries this route runs (EXPLAIN): add indexes, batch N+1 lookups, cache the result, or paginate.");
  }
  const limited = results.reduce((a, s) => a + s.rateLimited, 0);

  ctx.summary(
    [
      `${PROFILES[profile]}. Endpoints: ${ok.join(", ")}${sessions.length ? ` (${sessions.length} test login${sessions.length === 1 ? "" : "s"} signed in)` : ""}.${t.isProduction ? " Production: capped at 10 users." : ""}`,
      ...results.map(fmt),
      breakAt ? `Breaking point: ${breakAt.vus} users.` : `Held up to ${Math.max(...results.map((r) => r.vus))} users.`,
      limited ? `${limited} requests were rate-limited (429); not counted as errors.` : "",
    ]
      .filter(Boolean)
      .join("\n"),
  );
  return findings;
}

/** Per path: p95 in the first vs the last stage, worst growth first (DB-heavy route hints). */
export function pathGrowth(results: StageResult[]): { path: string; first: number; last: number; factor: number }[] {
  if (results.length < 2) return [];
  const first = results[0].byPath ?? {};
  const last = results[results.length - 1].byPath ?? {};
  return Object.keys(last)
    .filter((p) => first[p])
    .map((p) => ({ path: p, first: first[p], last: last[p], factor: Math.round((last[p] / Math.max(first[p], 1)) * 10) / 10 }))
    .sort((a, b) => b.factor - a.factor);
}

export const loadModule: ScanModule = {
  id: "load",
  name: "Load",
  description: "Profiles: smoke, load, stress (ramp 1→50 users until it breaks), spike and soak, with signed-in test users; p50/p95/p99, error rate, breaking point and routes that slow down under load. Opt-in per target, staging only by default",
  needsTarget: true,
  defaultOn: false,
  run: runLoad,
};
