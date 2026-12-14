import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

/**
 * Claude access with no API key required. If an API credential is present
 * (ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, or an `ant auth login` profile the
 * SDK reads) we use the Messages API. Otherwise, if the Claude Code CLI is
 * installed and signed in on this machine, we run it headless (`claude -p`) on
 * the user's existing login. Structured results (claudeJson) use native
 * structured output on the API and a validated JSON reply on the CLI. Only
 * vision (images) and fix-PR code generation are gated on `apiReady`.
 */

export interface ClaudeBudget {
  remaining: number;
  used: number;
}

export type ClaudeMode = "api" | "cli" | null;

export const CLAUDE_MODEL = process.env.TESTPILOT_CLAUDE_MODEL || "claude-sonnet-5-5";

/** An API credential the SDK can use without the CLI. */
export function apiReady(): boolean {
  if (process.env.TESTPILOT_CLAUDE === "off") return false;
  // TESTPILOT_CLAUDE=on asserts an SDK credential exists (e.g. an `ant auth login` profile).
  return process.env.TESTPILOT_CLAUDE === "on" || Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

let cliCache: string | null | undefined;
/** Absolute path to the installed Claude Code CLI, or null. Detected once. */
export function claudeCliPath(): string | null {
  if (cliCache !== undefined) return cliCache;
  if (process.env.TESTPILOT_CLAUDE === "off") return (cliCache = null);
  const win = process.platform === "win32";
  const names = win ? ["claude.exe", "claude.cmd", "claude"] : ["claude"];
  const home = os.homedir();
  const dirs = [process.env.TESTPILOT_CLAUDE_CLI && path.dirname(process.env.TESTPILOT_CLAUDE_CLI), path.join(home, ".local", "bin"), path.join(home, "bin"), "/usr/local/bin", "/opt/homebrew/bin"].filter(Boolean) as string[];
  const explicit = process.env.TESTPILOT_CLAUDE_CLI;
  if (explicit && fs.existsSync(explicit)) return (cliCache = explicit);
  for (const d of dirs) for (const n of names) {
    const p = path.join(d, n);
    if (fs.existsSync(p)) return (cliCache = p);
  }
  // Fall back to PATH resolution.
  try {
    const out = execFileSync(win ? "where" : "which", ["claude"], { encoding: "utf8", timeout: 4000 }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const hit = out.find((p) => fs.existsSync(p));
    if (hit) return (cliCache = hit);
  } catch {
    /* not on PATH */
  }
  return (cliCache = null);
}

export function claudeMode(): ClaudeMode {
  if (process.env.TESTPILOT_CLAUDE === "off") return null;
  if (apiReady()) return "api";
  if (claudeCliPath()) return "cli";
  return null;
}

/** True when Claude can do plain-text work (API or installed CLI). */
export function claudeConfigured(): boolean {
  return claudeMode() !== null;
}

/** Human label for the status card. */
export function claudeStatus(): { mode: ClaudeMode; label: string } {
  const mode = claudeMode();
  if (mode === "api") return { mode, label: `API (model ${CLAUDE_MODEL})` };
  if (mode === "cli") return { mode, label: "Claude Code CLI (signed in on this machine)" };
  return { mode, label: "not available" };
}

const SYSTEM_DEFAULT = "You are a helpful assistant.";

/** One plain-text completion via the API or the installed CLI. Returns null if unavailable or refused. */
export async function claudeText(opts: { system?: string; user: string; maxTokens: number; budget?: ClaudeBudget; model?: string }): Promise<string | null> {
  const model = opts.model || CLAUDE_MODEL;
  const mode = claudeMode();
  if (mode === "api") {
    const maxTokens = Math.min(opts.maxTokens, opts.budget ? opts.budget.remaining : opts.maxTokens);
    if (opts.budget && maxTokens < 400) return null;
    const client = new Anthropic();
    const res = await client.beta.messages.create({
      model, max_tokens: maxTokens,
      betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      output_config: { effort: "medium" },
      system: opts.system || SYSTEM_DEFAULT,
      messages: [{ role: "user", content: opts.user }],
    });
    if (opts.budget) { opts.budget.used += res.usage.output_tokens + res.usage.input_tokens; opts.budget.remaining -= res.usage.output_tokens; }
    if (res.stop_reason === "refusal" || res.stop_reason === "max_tokens") return null;
    return res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("").trim() || null;
  }
  if (mode === "cli") {
    if (opts.budget && opts.budget.remaining < 400) return null;
    return claudeCliText(opts.system || SYSTEM_DEFAULT, opts.user, model, opts.budget);
  }
  return null;
}

function claudeCliText(system: string, user: string, model: string, budget?: ClaudeBudget): Promise<string | null> {
  const cli = claudeCliPath();
  if (!cli) return Promise.resolve(null);
  // Run in a throwaway empty dir so the CLI loads no project context, tools or CLAUDE.md.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "tp-claude-"));
  const args = ["-p", "--output-format", "json", "--model", model, "--system-prompt", system, "--strict-mcp-config", "--exclude-dynamic-system-prompt-sections"];
  return new Promise((resolve) => {
    let out = "", err = "", settled = false;
    const done = (v: string | null) => { if (settled) return; settled = true; fs.rmSync(cwd, { recursive: true, force: true }); resolve(v); };
    let child;
    try {
      child = spawn(cli, args, { cwd, env: { ...process.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" }, windowsHide: true });
    } catch {
      return done(null);
    }
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* */ } done(null); }, 300_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", () => { clearTimeout(timer); done(null); });
    child.on("close", () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out) as { result?: string; is_error?: boolean; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number } };
        if (j.is_error || j.stop_reason === "refusal" || typeof j.result !== "string") return done(null);
        if (budget && j.usage) { budget.used += (j.usage.input_tokens ?? 0) + (j.usage.output_tokens ?? 0); budget.remaining -= j.usage.output_tokens ?? 0; }
        done(j.result.trim() || null);
      } catch {
        void err;
        done(null);
      }
    });
    child.stdin.end(user);
  });
}

/**
 * One structured result, validated against a zod schema. API: native structured
 * output. CLI: the schema goes in the system prompt as JSON Schema, the reply is
 * parsed and validated with the same zod schema (one retry if it does not fit).
 * Returns null when unavailable, refused, or still invalid.
 */
export async function claudeJson<T>(opts: { system: string; user: string; schema: z.ZodType<T>; maxTokens: number; effort?: "low" | "medium" | "high"; budget?: ClaudeBudget; model?: string }): Promise<T | null> {
  const model = opts.model || CLAUDE_MODEL;
  const mode = claudeMode();
  if (mode === "api") {
    const client = new Anthropic();
    const res = await client.beta.messages.parse({
      model,
      max_tokens: opts.maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: opts.effort ?? "medium", format: betaZodOutputFormat(opts.schema) },
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
    });
    if (opts.budget) { opts.budget.used += res.usage.input_tokens + res.usage.output_tokens; opts.budget.remaining -= res.usage.output_tokens; }
    if (res.stop_reason === "refusal" || !res.parsed_output) return null;
    return res.parsed_output as T;
  }
  if (mode === "cli") {
    const schema = JSON.stringify(z.toJSONSchema(opts.schema));
    const system = `${opts.system}\n\nOutput format: reply with ONLY one JSON object (no prose before or after, no markdown code fences) that validates against this JSON Schema:\n${schema}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.budget && opts.budget.remaining < 400) return null;
      const user = attempt === 0 ? opts.user : `${opts.user}\n\n(Your previous reply did not match the required JSON Schema. Reply again with only the JSON object.)`;
      const text = await claudeCliText(system, user, model, opts.budget);
      if (!text) return null;
      const parsed = extractJson(text);
      if (parsed !== undefined) {
        const r = opts.schema.safeParse(parsed);
        if (r.success) return r.data;
      }
    }
    return null;
  }
  return null;
}

/** JSON from a model reply: plain, fenced, or the outermost {...} span. */
export function extractJson(text: string): unknown {
  let t = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  if (fence) t = fence[1].trim();
  try {
    return JSON.parse(t);
  } catch {
    /* fall through */
  }
  const a = t.indexOf("{");
  const b = t.lastIndexOf("}");
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(t.slice(a, b + 1));
    } catch {
      /* not JSON */
    }
  }
  return undefined;
}
