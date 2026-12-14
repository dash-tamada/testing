import { sendLinked, whatsappLinked } from "@/lib/whatsapp-link";
import { lanAddresses } from "@/lib/auth/team";
import nodemailer from "nodemailer";
import { audit, db, type FindingRow, type RepoRow, type ScanRow } from "@/lib/db";

/**
 * Alerts (ARD: Slack/email/WhatsApp alert on new Critical) and the weekly
 * portfolio email. Channel secrets come from env only; recipients and toggles
 * live in the settings table (Settings page). Messages carry titles, locations
 * and a link, never evidence or secret values.
 *
 *   TESTPILOT_SLACK_WEBHOOK_URL   Slack incoming webhook
 *   TESTPILOT_SMTP_URL            smtp://user:pass@host:587 (or smtps://...:465)
 *   TESTPILOT_MAIL_FROM           From address
 *   TESTPILOT_TWILIO_SID / TESTPILOT_TWILIO_TOKEN / TESTPILOT_TWILIO_WHATSAPP_FROM  WhatsApp via Twilio
 *   TESTPILOT_PUBLIC_URL          Base URL for links in messages (default http://127.0.0.1:3100)
 */

export type SettingKey = "alert_email_to" | "alert_whatsapp_to" | "alert_slack" | "weekly_email_to" | "weekly_day" | "weekly_hour" | "last_weekly_at";

export function getSetting(key: SettingKey): string | null {
  const r = db().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value ?? null;
}

export function setSetting(key: SettingKey, value: string | null) {
  if (value === null || value === "") db().prepare("DELETE FROM settings WHERE key = ?").run(key);
  else db().prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Base URL for links in messages: TESTPILOT_PUBLIC_URL, else this PC's network address when teammates can reach it. */
export const publicUrl = () => {
  if (process.env.TESTPILOT_PUBLIC_URL) return process.env.TESTPILOT_PUBLIC_URL.replace(/\/$/, "");
  const port = process.env.PORT || "3100";
  const lan = process.env.TESTPILOT_LISTEN === "0.0.0.0" ? lanAddresses()[0] : undefined;
  return `http://${lan ?? "127.0.0.1"}:${port}`;
};

export function channels() {
  return {
    slack: !!process.env.TESTPILOT_SLACK_WEBHOOK_URL,
    email: !!process.env.TESTPILOT_SMTP_URL,
    whatsapp: whatsappLinked() || !!(process.env.TESTPILOT_TWILIO_SID && process.env.TESTPILOT_TWILIO_TOKEN && process.env.TESTPILOT_TWILIO_WHATSAPP_FROM),
    whatsappLinked: whatsappLinked(),
  };
}

// ---------- transports ----------

async function sendSlack(text: string) {
  const url = process.env.TESTPILOT_SLACK_WEBHOOK_URL;
  if (!url) return false;
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(10_000) });
  return r.ok;
}

export async function sendEmail(to: string, subject: string, text: string, html?: string) {
  const url = process.env.TESTPILOT_SMTP_URL;
  if (!url || !to) return false;
  const transport = nodemailer.createTransport(url);
  await transport.sendMail({ from: process.env.TESTPILOT_MAIL_FROM || "TestPilot <testpilot@localhost>", to, subject, text, html });
  return true;
}

/** Linked WhatsApp device first (to each number, or yourself if none), else Twilio. */
async function sendWhatsApp(to: string | null, text: string) {
  if (whatsappLinked()) return sendLinked(to, text);
  if (!to) return false;
  const sid = process.env.TESTPILOT_TWILIO_SID;
  const token = process.env.TESTPILOT_TWILIO_TOKEN;
  const from = process.env.TESTPILOT_TWILIO_WHATSAPP_FROM;
  if (!sid || !token || !from || !to) return false;
  const body = new URLSearchParams({ From: `whatsapp:${from.replace(/^whatsapp:/, "")}`, To: `whatsapp:${to.replace(/^whatsapp:/, "")}`, Body: text.slice(0, 1500) });
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  return r.ok;
}

// ---------- new-critical alerts ----------

/** Critical findings open in this scan whose fingerprint was not open in the previous finished scan. */
export function newCriticals(scan: ScanRow): FindingRow[] {
  const prev = db()
    .prepare("SELECT id FROM scans WHERE repo_id = ? AND status = 'done' AND id < ? ORDER BY id DESC LIMIT 1")
    .get(scan.repo_id, scan.id) as { id: number } | undefined;
  const rows = db()
    .prepare(
      `SELECT * FROM findings WHERE scan_id = ? AND severity = 'critical' AND status IN ('open','prompt_copied')
       AND fingerprint NOT IN (SELECT fingerprint FROM findings WHERE scan_id = ? AND status IN ('open','prompt_copied'))`,
    )
    .all(scan.id, prev?.id ?? -1) as unknown[];
  return rows.map((r) => ({ ...(r as object) }) as FindingRow);
}

export function alertText(repo: string, scanId: number, crit: FindingRow[]): string {
  const lines = crit.slice(0, 8).map((f) => `• ${f.title}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`);
  return [
    `🚨 TestPilot: ${crit.length} new Critical finding${crit.length === 1 ? "" : "s"} in ${repo}`,
    ...lines,
    crit.length > 8 ? `…and ${crit.length - 8} more` : "",
    `Report and fix prompts: ${publicUrl()}/scans/${scanId}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function alertNewCriticals(scanId: number): Promise<string[]> {
  const scan = db().prepare("SELECT * FROM scans WHERE id = ?").get(scanId) as ScanRow | undefined;
  if (!scan || scan.status !== "done") return [];
  const crit = newCriticals(scan);
  if (!crit.length) return [];
  const repo = db().prepare("SELECT * FROM repositories WHERE id = ?").get(scan.repo_id) as unknown as RepoRow;
  const text = alertText(repo.full_name, scanId, crit);
  const sent: string[] = [];
  const attempt = async (name: string, fn: () => Promise<boolean>) => {
    try {
      if (await fn()) sent.push(name);
    } catch (e) {
      console.warn(`[testpilot] ${name} alert failed: ${e instanceof Error ? e.message : e}`);
    }
  };
  if (getSetting("alert_slack") !== "off") await attempt("slack", () => sendSlack(text));
  const emailTo = getSetting("alert_email_to");
  if (emailTo) await attempt("email", () => sendEmail(emailTo, `TestPilot: ${crit.length} new Critical in ${repo.full_name}`, text));
  const waTo = getSetting("alert_whatsapp_to");
  if (waTo || whatsappLinked()) await attempt("whatsapp", () => sendWhatsApp(waTo, text));
  audit("alert.critical", { scanId, repo: repo.full_name, count: crit.length, sent });
  return sent;
}

/** Send a message to the configured alert channels (Slack, email, WhatsApp). Returns the channels that sent. */
export async function notifyChannels(subject: string, text: string): Promise<string[]> {
  const sent: string[] = [];
  const attempt = async (name: string, fn: () => Promise<boolean>) => {
    try {
      if (await fn()) sent.push(name);
    } catch (e) {
      console.warn(`[testpilot] ${name} message failed: ${e instanceof Error ? e.message : e}`);
    }
  };
  if (getSetting("alert_slack") !== "off") await attempt("slack", () => sendSlack(text));
  const emailTo = getSetting("alert_email_to");
  if (emailTo) await attempt("email", () => sendEmail(emailTo, subject, text));
  const waTo = getSetting("alert_whatsapp_to");
  if (waTo || whatsappLinked()) await attempt("whatsapp", () => sendWhatsApp(waTo, text));
  return sent;
}

// ---------- weekly portfolio email ----------

export function portfolioDigest(): { subject: string; text: string } {
  const repos = db().prepare("SELECT * FROM repositories ORDER BY full_name").all() as unknown as RepoRow[];
  const rows = repos.map((r) => {
    const s = db().prepare("SELECT id, score, finished_at FROM scans WHERE repo_id = ? AND status = 'done' ORDER BY id DESC LIMIT 2").all(r.id) as { id: number; score: number | null; finished_at: string }[];
    const crit = s[0] ? (db().prepare("SELECT COUNT(*) AS n FROM findings WHERE scan_id = ? AND severity = 'critical' AND status IN ('open','prompt_copied')").get(s[0].id) as { n: number }).n : 0;
    const weekAgo = Date.now() - 7 * 86_400_000;
    const scannedThisWeek = !!s[0] && new Date(s[0].finished_at + "Z").getTime() > weekAgo;
    return { name: r.full_name, score: s[0]?.score ?? null, prev: s[1]?.score ?? null, crit, scannedThisWeek, scanId: s[0]?.id };
  });
  rows.sort((a, b) => (a.score ?? -1) - (b.score ?? -1));
  const trend = (a: number | null, b: number | null) => (a == null || b == null ? "" : a > b ? ` ▲${a - b}` : a < b ? ` ▼${b - a}` : " =");
  const scanned = rows.filter((r) => r.scannedThisWeek).length;
  const text = [
    `TestPilot weekly portfolio (${new Date().toISOString().slice(0, 10)})`,
    `${scanned} of ${rows.length} repos scanned this week. Worst first:`,
    "",
    ...rows.map((r) => `${String(r.score ?? "–").padStart(3)}${trend(r.score, r.prev).padEnd(5)} ${r.name}${r.crit ? `  · ${r.crit} open Critical` : ""}${r.scannedThisWeek ? "" : "  · not scanned this week"}${r.scanId ? `  ${publicUrl()}/scans/${r.scanId}` : ""}`),
  ].join("\n");
  return { subject: `TestPilot weekly: ${rows.filter((r) => r.crit).length} repos with open Criticals`, text };
}

export async function sendWeeklyDigest(): Promise<boolean> {
  const to = getSetting("weekly_email_to");
  if (!to) return false;
  const { subject, text } = portfolioDigest();
  const ok = await sendEmail(to, subject, text);
  if (ok) {
    setSetting("last_weekly_at", new Date().toISOString());
    audit("weekly.sent", { to: to.replace(/(.).*@/, "$1…@") });
  }
  return ok;
}
