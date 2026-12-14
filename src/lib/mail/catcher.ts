import net from "node:net";
import { db } from "@/lib/db";

/**
 * Built-in mail catcher (ARD: outbound email captured instead of sent, like Mailpit).
 * A minimal SMTP server on 127.0.0.1 that stores every message it receives and
 * never relays anything. Point the staging app's SMTP settings at it
 * (host 127.0.0.1, port TESTPILOT_MAILCATCHER_PORT, no TLS, any login).
 */

export interface CaughtMail {
  id: number;
  received_at: string;
  mail_from: string;
  rcpt_to: string;
  subject: string;
  body: string;
}

const MAX_MESSAGE = 512 * 1024;
const KEEP = 500;

declare global {
  // eslint-disable-next-line no-var
  var __testpilotMail: net.Server | undefined;
}

export function parseMessage(raw: string): { subject: string; body: string } {
  const [head, ...rest] = raw.split(/\r?\n\r?\n/);
  const unfolded = head.replace(/\r?\n[ \t]+/g, " ");
  let subject = /^subject:\s*(.*)$/im.exec(unfolded)?.[1]?.trim() ?? "(no subject)";
  subject = subject.replace(/=\?utf-8\?b\?([^?]+)\?=/gi, (_, b) => Buffer.from(b, "base64").toString("utf8"));
  let body = rest.join("\n\n");
  if (/content-transfer-encoding:\s*base64/i.test(unfolded)) body = Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  if (/content-transfer-encoding:\s*quoted-printable/i.test(unfolded) || /=\r?\n/.test(body)) body = body.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  // SMTP dot-stuffing.
  body = body.replace(/^\.\./gm, ".");
  return { subject: subject.slice(0, 300), body: body.slice(0, 64 * 1024) };
}

function store(from: string, to: string[], raw: string) {
  const { subject, body } = parseMessage(raw);
  const d = db();
  d.prepare("INSERT INTO caught_mail (mail_from, rcpt_to, subject, body) VALUES (?, ?, ?, ?)").run(from, to.join(", "), subject, body);
  d.prepare("DELETE FROM caught_mail WHERE id NOT IN (SELECT id FROM caught_mail ORDER BY id DESC LIMIT ?)").run(KEEP);
}

export function startMailCatcher(port = Number(process.env.TESTPILOT_MAILCATCHER_PORT || 0)): net.Server | null {
  if (!port) return null;
  if (globalThis.__testpilotMail) return globalThis.__testpilotMail;
  const server = net.createServer((sock) => {
    sock.setEncoding("utf8");
    sock.setTimeout(60_000, () => sock.destroy());
    let from = "";
    let to: string[] = [];
    let data: string | null = null;
    let buf = "";
    const reply = (s: string) => sock.write(s + "\r\n");
    reply("220 testpilot-mailcatcher ESMTP (captures mail, never delivers)");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_MESSAGE * 2) return sock.destroy();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        if (data !== null) {
          if (line === ".") {
            store(from, to, data);
            data = null;
            from = "";
            to = [];
            reply("250 OK: captured");
          } else if (data.length < MAX_MESSAGE) data += line + "\n";
          continue;
        }
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO") sock.write("250-testpilot\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 524288\r\n");
        else if (cmd === "HELO") reply("250 testpilot");
        else if (cmd === "AUTH") reply("235 Accepted (credentials ignored)");
        else if (cmd === "MAIL") (from = /<([^>]*)>/.exec(line)?.[1] ?? ""), reply("250 OK");
        else if (cmd === "RCPT") (to.push(/<([^>]*)>/.exec(line)?.[1] ?? ""), reply("250 OK"));
        else if (cmd === "DATA") (data = ""), reply("354 End data with <CR><LF>.<CR><LF>");
        else if (cmd === "RSET") (from = "", (to = []), reply("250 OK"));
        else if (cmd === "NOOP") reply("250 OK");
        else if (cmd === "QUIT") (reply("221 Bye"), sock.end());
        else if (/^[A-Za-z0-9+/=]+$/.test(line)) reply("235 Accepted"); // AUTH LOGIN continuation
        else reply("502 Command not implemented");
      }
    });
    sock.on("error", () => undefined);
  });
  // A busy port must not take the whole server down: log it and run without the catcher.
  server.on("error", (e: NodeJS.ErrnoException) => {
    console.warn(`[testpilot] mail catcher off: ${e.code === "EADDRINUSE" ? `port ${port} is already in use` : e.message}`);
    globalThis.__testpilotMail = undefined;
  });
  server.listen(port, "127.0.0.1");
  globalThis.__testpilotMail = server;
  return server;
}

export function recentMail(limit = 50): CaughtMail[] {
  return (db().prepare("SELECT * FROM caught_mail ORDER BY id DESC LIMIT ?").all(limit) as unknown[]).map((r) => ({ ...(r as object) }) as CaughtMail);
}

export function mailSince(iso: string): CaughtMail[] {
  return (db().prepare("SELECT * FROM caught_mail WHERE received_at >= ? ORDER BY id").all(iso) as unknown[]).map((r) => ({ ...(r as object) }) as CaughtMail);
}
