import fs from "node:fs";
import { liveLog, watchContext } from "@/lib/live/watch";
import path from "node:path";
import { listFiles } from "@/lib/scan/secrets/scanner";
import { MODULES } from "@/lib/scan/modules";
import { claudeConfigured, apiReady, type ClaudeBudget } from "@/lib/claude";
import { guardedHttp } from "@/lib/live/http";
import { scrubCreds, type Credential } from "@/lib/targets";
import { SkipModule, type ModuleContext, type ModuleId, type RawFinding } from "@/lib/scan/types";

export interface ModuleRun {
  module: ModuleId;
  status: "done" | "failed" | "skipped";
  ms: number;
  summary: string | null;
  error: string | null;
  /** JSON report from ctx.report(). */
  data: string | null;
}

export interface LiveInput {
  url: string;
  isProduction: boolean;
  allowLoad: boolean;
  credentials: Credential[];
  loadProfile?: string;
  loadPeak?: number;
  volumeRows?: number;
  browsers?: string[];
  showBrowser?: boolean;
  unverifiedOk?: boolean;
}

export interface RunOptions {
  /** Verified target, or null when none is set / verification failed (reason in targetProblem). */
  target?: LiveInput | null;
  targetProblem?: string;
  /** Folder for screenshots/videos/traces and the URL path it is served under. */
  artifactsDir: string;
  artifactsUrl: string;
  seed?: number;
  /** Set for dashboard scans: enables the live view of browser tests. */
  scanId?: number;
}

/** Runs the chosen modules over a checked-out repo. Shared by the dashboard and the CLI. */
export async function runModules(
  root: string,
  moduleIds: ModuleId[],
  budget: ClaudeBudget,
  progress: (stage: string, pct: number) => void = () => {},
  opts: RunOptions = { artifactsDir: path.resolve("data/artifacts/tmp"), artifactsUrl: "/api/artifacts/tmp" },
): Promise<{ findings: RawFinding[]; runs: ModuleRun[] }> {
  const files = listFiles(root);
  const cache = new Map<string, string | null>();
  const runs: ModuleRun[] = [];
  const findings: RawFinding[] = [];
  const span = 55 / moduleIds.length;
  for (const [i, id] of moduleIds.entries()) {
    const mod = MODULES.find((m) => m.id === id)!;
    const base = 10 + i * span;
    let summary: string | null = null;
    let data: string | null = null;
    if (mod.needsTarget && !opts.target) {
      runs.push({ module: id, status: "skipped", ms: 0, summary: null, data: null, error: opts.targetProblem ?? "No verified target URL. Add one on the repo page." });
      continue;
    }
    // Mode B: an unverified target is for the security module only; other live modules still need real ownership.
    if ((mod.needsTarget || mod.usesTarget) && opts.target?.unverifiedOk && id !== "security") {
      runs.push({ module: id, status: "skipped", ms: 0, summary: null, data: null, error: "Skipped: this target is not ownership-verified. Only the Security strength module runs against unverified hosts (Mode B). Verify ownership to run this module." });
      continue;
    }
    const t = opts.target;
    const dir = path.join(opts.artifactsDir, id);
    const ctx: ModuleContext = {
      root,
      files,
      read(rel) {
        if (!cache.has(rel)) {
          try {
            const buf = fs.readFileSync(path.join(root, rel));
            cache.set(rel, buf.subarray(0, 8000).includes(0) ? null : buf.toString("utf8"));
          } catch {
            cache.set(rel, null);
          }
        }
        return cache.get(rel)!;
      },
      stage: (label) => {
        progress(`${mod.name}: ${label}`, Math.round(base + span / 3));
        if (opts.scanId) liveLog(opts.scanId, `${mod.name}: ${label}`);
      },
      online: process.env.TESTPILOT_OFFLINE !== "1",
      claude: { enabled: claudeConfigured(), apiReady: apiReady(), budget },
      summary: (text) => (summary = text),
      target: t
        ? {
            url: t.url,
            origin: new URL(t.url).origin,
            isProduction: t.isProduction,
            allowLoad: t.allowLoad,
            loadProfile: t.loadProfile,
            loadPeak: t.loadPeak,
            volumeRows: t.volumeRows ?? 0,
            browsers: t.browsers ?? ["chromium"],
            unverifiedOk: t.unverifiedOk,
            credentials: t.credentials,
            http: guardedHttp(new URL(t.url).origin, { maxRequests: id === "load" ? undefined : 1500 }),
            showBrowser: t.showBrowser,
            watch: opts.scanId ? (bc, view) => watchContext(opts.scanId!, bc, `${mod.name} · ${view}`) : undefined,
          }
        : null,
      artifacts: {
        dir,
        url: (name) => `${opts.artifactsUrl}/${id}/${encodeURIComponent(name)}`,
      },
      seed: opts.seed ?? 1,
      report: (d) => (data = JSON.stringify(d)),
    };
    progress(mod.name, Math.round(base));
    const t0 = Date.now();
    try {
      if (mod.needsTarget) fs.mkdirSync(dir, { recursive: true });
      // One finding per fingerprint: the DB maps prompts to findings by it.
      const seen = new Set(findings.map((x) => x.fingerprint));
      for (const x of await mod.run(ctx)) if (!seen.has(x.fingerprint)) (seen.add(x.fingerprint), findings.push(x));
      runs.push({ module: id, status: "done", ms: Date.now() - t0, summary, data, error: null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // One failing module does not sink the scan; its card shows the error.
      runs.push({ module: id, status: e instanceof SkipModule ? "skipped" : "failed", ms: Date.now() - t0, summary, data, error: scrubCreds(msg, t?.credentials) });
    }
  }
  return { findings, runs };
}
