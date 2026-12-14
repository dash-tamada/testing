import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SECRET_RULES, type SecretRule } from "./rules";
import { STRUCTURE_CHECKS, setCorpusReader } from "./checks";
import { fingerprint, mask, maskLine, secretHash } from "@/lib/mask";
import type { Severity } from "@/lib/db";
import type { RawFinding, ScanModule } from "@/lib/scan/types";

const exec = promisify(execFile);

export type { RawFinding };

const SKIP_DIRS = new Set([
  "node_modules", ".git", ".next", "dist", "build", "out", "coverage", "vendor",
  ".venv", "venv", "__pycache__", ".turbo", ".vercel", ".cache", "target",
]);
const SKIP_FILES = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb|poetry\.lock|Pipfile\.lock|composer\.lock|Cargo\.lock)$|\.(png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|tar|mp4|mov|mp3|wav|woff2?|ttf|eot|otf|lockb|map|min\.js)$/i;
const MAX_FILE_BYTES = 1_000_000;

/** Rules whose matches are dropped when a provider-specific rule already caught the same value. */
const WEAK_RULES = new Set(["generic-api-key", "hardcoded-app-secret"]);

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(abs);
      } else if (ent.isFile()) {
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (!SKIP_FILES.test(rel)) out.push(rel);
      }
    }
  };
  walk(root);
  return out;
}

function isBinary(buf: Buffer) {
  return buf.subarray(0, 8000).includes(0);
}

export interface LineMatch {
  rule: SecretRule;
  secret: string;
  severity: Severity;
}

/** Run every secret rule over one line. Exported for tests. */
export function matchLine(line: string): LineMatch[] {
  if (line.length > 5000) return []; // minified blobs
  const found: LineMatch[] = [];
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    for (const m of line.matchAll(rule.regex)) {
      const secret = m[1] ?? m[0];
      const v = rule.validate?.(secret, line);
      if (v === null) continue;
      found.push({ rule, secret, severity: v ?? rule.severity });
    }
  }
  const strong = found.filter((f) => !WEAK_RULES.has(f.rule.id));
  return found.filter(
    (f) => !WEAK_RULES.has(f.rule.id) || !strong.some((s) => s.secret.includes(f.secret) || f.secret.includes(s.secret)),
  );
}

/** Test suites and fixtures: where placeholder "secrets" normally live. */
export const TEST_PATH = /(^|\/)(test|tests|__tests__|spec|specs|fixtures?|__mocks__|e2e)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$/i;

/**
 * Severity after context: a weak, pattern-only match (generic "secret = '…'") in a test file is
 * usually a placeholder, so it drops to Low. Provider-specific keys keep their severity anywhere.
 */
export function contextSeverity(m: LineMatch, file: string): Severity {
  return WEAK_RULES.has(m.rule.id) && TEST_PATH.test(file) ? "low" : m.severity;
}

function toFinding(m: LineMatch, file: string, lineNo: number | null, line: string, commit: string | null, historyOnly: boolean): RawFinding {
  const severity = contextSeverity(m, file);
  const inTest = severity !== m.severity;
  return {
    module: "secrets",
    ruleId: m.rule.id,
    severity,
    title: `${m.rule.title}${inTest ? " in a test file" : ""} ${historyOnly ? "in git history" : "committed"}`,
    file,
    line: lineNo,
    commit,
    inHistoryOnly: historyOnly,
    evidence: maskLine(line, m.secret),
    fingerprint: fingerprint("secrets", m.rule.id, secretHash(m.secret), file),
    meta: { provider: m.rule.provider, rotate: m.rule.rotate, masked: mask(m.secret) },
  };
}

export function scanWorkingTree(root: string): { findings: RawFinding[]; files: string[] } {
  const files = listFiles(root);
  const findings: RawFinding[] = [];
  setCorpusReader((rel) => {
    try {
      return fs.readFileSync(path.join(root, rel), "utf8");
    } catch {
      return "";
    }
  });
  for (const rel of files) {
    const abs = path.join(root, rel);
    const stat = fs.statSync(abs);
    if (stat.size > MAX_FILE_BYTES) continue;
    const buf = fs.readFileSync(abs);
    if (isBinary(buf)) continue;
    const text = buf.toString("utf8");
    text.split(/\r?\n/).forEach((line, i) => {
      for (const m of matchLine(line)) findings.push(toFinding(m, rel, i + 1, line, null, false));
    });
    for (const check of STRUCTURE_CHECKS) {
      findings.push(...check(rel, text, files));
    }
  }
  return { findings, files };
}

/**
 * Scan every added line in every commit on every ref. A secret deleted from the
 * code is still leaked if it is in history, so it still needs rotating.
 */
export interface HistoryScan {
  findings: RawFinding[];
  /** Set when history could not be scanned fully: "no leaks in history" is then NOT a clean result. */
  warning: string | null;
}

/** Short, safe reason for a failed `git log` (never its stdout, which holds repo content). */
export function historyFailureReason(err: unknown): string {
  const e = err as { code?: unknown; message?: string; stderr?: string };
  if (e?.code === "ENOENT") return "git was not found on this machine";
  if (e?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || /maxBuffer/i.test(e?.message ?? "")) {
    return "the history is larger than the 512 MB the scanner reads";
  }
  const line = (e?.stderr || "").split("\n").map((s) => s.trim()).find(Boolean);
  return line ? `git log failed: ${line.slice(0, 200)}` : "git log failed";
}

export async function scanHistory(root: string, currentFingerprints: Set<string>): Promise<HistoryScan> {
  if (!fs.existsSync(path.join(root, ".git"))) {
    return { findings: [], warning: "Git history was not scanned: this folder is not a git repository, so keys removed from the code but still in old commits cannot be found." };
  }
  let warning: string | null = null;
  const shallow = await exec("git", ["rev-parse", "--is-shallow-repository"], { cwd: root }).then(
    (r) => r.stdout.trim() === "true",
    () => false,
  );
  if (shallow) {
    warning = "Git history is incomplete: this is a shallow clone, so keys in older commits may be missed. Scan a full clone (git fetch --unshallow).";
  }
  let stdout: string;
  try {
    ({ stdout } = await exec(
      "git",
      ["-c", "core.quotepath=off", "log", "-p", "--all", "--no-color", "--no-ext-diff", "-U0", "--format=COMMIT %H"],
      { cwd: root, maxBuffer: 512 * 1024 * 1024 },
    ));
  } catch (err) {
    return {
      findings: [],
      warning: `Git history was NOT scanned (${historyFailureReason(err)}). Leaked keys in old commits would not be found, so this module's score may be too high.`,
    };
  }
  const out = new Map<string, RawFinding>();
  let commit: string | null = null;
  let file: string | null = null;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("COMMIT ")) {
      commit = line.slice(7).trim();
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4).trim();
      file = p === "/dev/null" ? null : p.replace(/^b\//, "");
    } else if (line.startsWith("+") && file && !SKIP_FILES.test(file)) {
      const content = line.slice(1);
      for (const m of matchLine(content)) {
        const f = toFinding(m, file, null, content, commit, true);
        if (currentFingerprints.has(f.fingerprint)) continue; // still in the tree; already reported
        // git log is newest-first, so the last write is the commit that introduced it.
        out.set(f.fingerprint, f);
      }
    }
  }
  return { findings: [...out.values()], warning };
}

export async function runSecretsModule(
  root: string,
  onStage?: (s: string) => void,
  onWarning?: (text: string) => void,
): Promise<RawFinding[]> {
  onStage?.("Scanning working tree");
  const { findings } = scanWorkingTree(root);
  onStage?.("Scanning full git history");
  const seen = new Set(findings.map((f) => f.fingerprint));
  const { findings: history, warning } = await scanHistory(root, seen);
  if (warning) onWarning?.(`Warning: ${warning}`);
  // Collapse duplicates (same secret repeated on several lines of one file).
  const byFp = new Map<string, RawFinding>();
  for (const f of [...findings, ...history]) if (!byFp.has(f.fingerprint)) byFp.set(f.fingerprint, f);
  return [...byFp.values()];
}

export const secretsModule: ScanModule = {
  id: "secrets",
  name: "Secrets and leaks",
  description: "Keys and credentials in code and full git history, secrets exposed to the browser, RLS, open rules",
  run: (ctx) => runSecretsModule(ctx.root, ctx.stage, ctx.summary),
};
