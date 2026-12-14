import type { Severity } from "@/lib/db";
import type { Credential } from "@/lib/targets";
import type { GuardedHttp } from "@/lib/live/http";

export type ModuleId = "secrets" | "dependencies" | "structure" | "api" | "e2e" | "ui" | "load" | "features" | "security";

export interface RawFinding {
  module: ModuleId;
  ruleId: string;
  severity: Severity;
  title: string;
  /** Repo file, or for live modules the URL path that was tested. */
  file: string | null;
  line: number | null;
  commit: string | null;
  inHistoryOnly: boolean;
  /** Masked / trimmed evidence only. Raw secrets and test-login values never go here. */
  evidence: string;
  /** Stable across scans: never include line numbers for things that move. */
  fingerprint: string;
  /**
   * Facts for the fix prompt. Known keys: provider, rotate, masked (secrets);
   * fix (one-line remedy), why (what is wrong), pkg/version/fixed (dependencies).
   */
  meta: Record<string, string>;
}

/** The running app under test. Present only when its owner has verified it. */
export interface LiveTarget {
  url: string;
  origin: string;
  isProduction: boolean;
  allowLoad: boolean;
  loadProfile?: string;
  loadPeak?: number;
  /** Volume mode: rows to seed through create endpoints (0 = off). */
  volumeRows: number;
  /** E2E browsers: chromium, firefox, webkit. */
  browsers: string[];
  /** Decrypted only in the runner. Never copy values into findings, logs or prompts. */
  credentials: Credential[];
  /** HTTP client that refuses any host but the verified one. */
  http: GuardedHttp;
  /** Show real browser windows on this PC (slowed down so you can follow along). */
  showBrowser?: boolean;
  /** Live view hook: every test browser context is passed here with a short label. */
  watch?: (ctx: import("playwright").BrowserContext, view: string) => void;
  /** Mode B: ownership was NOT verified; only the security module may use this target. */
  unverifiedOk?: boolean;
}

export interface ModuleContext {
  root: string;
  /** Repo-relative paths with forward slashes, build/vendor dirs excluded. */
  files: string[];
  read(rel: string): string | null;
  stage(label: string): void;
  /** Network access to public registries (OSV, npm, PyPI). Off with TESTPILOT_OFFLINE=1. */
  online: boolean;
  /** Claude access for judgement checks; remaining is shared across the whole scan.
   * enabled: text work is possible (API or the installed Claude Code CLI).
   * apiReady: the Messages API is usable (needed for structured-output and vision checks). */
  claude: { enabled: boolean; apiReady: boolean; budget: { remaining: number; used: number } };
  /** Free-text summary shown on the report for this module (e.g. Claude's architecture notes). */
  summary(text: string): void;
  target: LiveTarget | null;
  /** Folder for this module's screenshots, videos and traces; name -> served URL path. */
  artifacts: { dir: string; url(name: string): string };
  /** Dummy-data seed, stable per scan. */
  seed: number;
  /** Structured result for the report screens (stored as the module run's raw report). */
  report(data: unknown): void;
}

/** Thrown by a module that decides not to run (e.g. load testing not enabled). */
export class SkipModule extends Error {}

export interface ScanModule {
  id: ModuleId;
  name: string;
  /** Shown in the module picker. */
  description: string;
  /** Needs a verified running app (Phase 3 live modules). */
  needsTarget?: boolean;
  /** Ticked in the picker by default and run by webhook scans. */
  defaultOn?: boolean;
  /** Runs without a target but uses a verified one when there is one. */
  usesTarget?: boolean;
  run(ctx: ModuleContext): Promise<RawFinding[]>;
}
