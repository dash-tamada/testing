// testpilot rescan for a local folder, without the dashboard.
//   npm run scan -- <path> [--module secrets,dependencies,structure] [--prompts] [--expect file.json]
//   live modules: --target http://localhost:3000 [--logins logins.json] [--production] [--allow-load]
//   (the CLI tests local addresses only; verify other hosts in the dashboard)
// Exits 1 if any Critical finding is open (useful as a pre-push check), or if --expect misses anything.
import fs from "node:fs";
import path from "node:path";
import { healthScore } from "../src/lib/score";
import { generatePrompts } from "../src/lib/prompts";
import { detectStack } from "../src/lib/scan/detect";
import { parseModules } from "../src/lib/scan/modules";
import { runModules, type LiveInput } from "../src/lib/scan/run-modules";
import { isLocalHost, normalizeTargetUrl, type Credential } from "../src/lib/targets";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
const VALUE_FLAGS = ["--module", "--expect", "--target", "--logins", "--profile", "--peak", "--volume", "--browsers"];
const target = path.resolve(args.find((a, i) => !a.startsWith("--") && !VALUE_FLAGS.includes(args[i - 1])) ?? ".");
let live: LiveInput | null = null;
if (flag("--target")) {
  const url = normalizeTargetUrl(flag("--target")!);
  if (!isLocalHost(new URL(url).hostname)) {
    console.error(`The CLI only tests local addresses. Verify ${new URL(url).host} on the repo page and scan from the dashboard.`);
    process.exit(2);
  }
  const creds = flag("--logins") ? (JSON.parse(fs.readFileSync(flag("--logins")!, "utf8")) as Omit<Credential, "id">[]).map((c, i) => ({ ...c, id: i + 1 }) as Credential) : [];
  live = {
    url,
    isProduction: args.includes("--production"),
    allowLoad: args.includes("--allow-load"),
    showBrowser: args.includes("--show"),
    unverifiedOk: args.includes("--allow-unverified-security"),
    loadProfile: flag("--profile") ?? "stress",
    loadPeak: Number(flag("--peak") ?? 20),
    volumeRows: Number(flag("--volume") ?? 0),
    browsers: (flag("--browsers") ?? "chromium").split(","),
    credentials: creds,
  };
}
const modules = parseModules(flag("--module") ?? undefined);
const expectPath = flag("--expect");
const budget = { remaining: Number(process.env.TESTPILOT_CLAUDE_TOKEN_BUDGET || 40000), used: 0 };

const runId = `cli-${Date.now()}`;
const { findings, runs } = await runModules(target, modules, budget, (s) => console.error(`… ${s}`), {
  target: live,
  targetProblem: "No --target given",
  artifactsDir: path.resolve("data/artifacts", runId),
  artifactsUrl: `/api/artifacts/${runId}`,
  seed: 7,
});
const order = ["critical", "high", "medium", "low"];
findings.sort((a, b) => order.indexOf(a.severity) - order.indexOf(b.severity));

console.log(`\nTestPilot scan: ${target}`);
for (const r of runs) {
  const mf = findings.filter((f) => f.module === r.module);
  const score = healthScore(mf.map((f) => ({ ...f, status: "open" })));
  console.log(`  ${r.module.padEnd(13)} ${r.status === "done" ? `score ${score}`.padEnd(10) : r.status.toUpperCase().padEnd(10)} ${mf.length} findings, ${r.ms} ms${r.error ? `  (${r.error})` : ""}`);
  if (r.summary) console.log(`\n  ${r.summary.replace(/\n/g, "\n  ")}\n`);
}
console.log(`Score: ${healthScore(findings.map((f) => ({ ...f, status: "open" })))}/100   Findings: ${findings.length}\n`);
for (const f of findings) {
  const loc = f.inHistoryOnly ? `${f.file} @ ${f.commit?.slice(0, 8)} (history)` : `${f.file ?? "repo"}${f.line ? `:${f.line}` : ""}`;
  console.log(`${f.severity.toUpperCase().padEnd(8)} ${f.module.padEnd(12)} ${f.ruleId.padEnd(26)} ${loc}\n         ${f.title}\n         ${f.evidence}`);
}

if (args.includes("--prompts")) {
  const prompts = await generatePrompts(findings, { repo: path.basename(target), branch: "local", stack: detectStack(target), root: target }, budget);
  for (const p of prompts) console.log(`\n${"=".repeat(72)}\n(${p.source})\n${p.text}`);
}
if (budget.used) console.error(`Claude tokens used: ${budget.used}`);

let failed = findings.some((f) => f.severity === "critical");
if (expectPath) {
  const expected: string[] = JSON.parse(fs.readFileSync(expectPath, "utf8"));
  const got = new Set(findings.filter((f) => runs.some((r) => r.module === f.module && r.status === "done")).map((f) => (f.inHistoryOnly ? `${f.ruleId}@history` : f.ruleId)));
  // Entries are "module:rule"; a leading "?" marks rules that may or may not appear (time-dependent registry data).
  // Only modules that actually ran (live ones are skipped without --target).
  const ran = runs.filter((r) => r.status === "done").map((r) => r.module);
  const relevant = expected.filter((e) => ran.some((m) => e.replace(/^\?/, "").startsWith(`${m}:`)));
  const want = relevant.filter((e) => !e.startsWith("?")).map((e) => e.replace(/^\w+:/, ""));
  const optional = relevant.filter((e) => e.startsWith("?")).map((e) => e.replace(/^\?\w+:/, ""));
  const missing = want.filter((e) => !got.has(e));
  const extra = [...got].filter((g) => !want.includes(g) && !optional.includes(g));
  console.log(`\nExpected ${want.length} planted problems: ${missing.length ? `MISSED ${missing.join(", ")}` : "all found"}`);
  if (extra.length) console.log(`Unexpected rules (check for false positives): ${extra.join(", ")}`);
  failed = missing.length > 0 || extra.length > 0;
}
process.exit(failed ? 1 : 0);
