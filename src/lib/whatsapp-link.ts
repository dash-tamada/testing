import fs from "node:fs";
import path from "node:path";
import QRCode from "qrcode";
import { audit } from "@/lib/db";
import { open, seal } from "@/lib/vault";

/**
 * WhatsApp as a linked device (like WhatsApp Web): scan a QR code from your
 * phone (WhatsApp → Linked devices → Link a device) and TestPilot sends alerts
 * from your own WhatsApp. Uses Baileys, an unofficial client of WhatsApp's
 * multi-device protocol: WhatsApp can restrict numbers that use unofficial
 * clients, so a spare number is safest.
 *
 * Session keys are stored sealed with the vault key under data/whatsapp/,
 * never in plain text. Unlink logs this device out on the phone side too.
 */

type Status = "off" | "starting" | "qr" | "connected" | "error";
interface State {
  status: Status;
  qr: string | null; // data: URL of the QR image
  me: string | null; // linked number, digits only
  name: string | null;
  error: string | null;
  sock: { sendMessage: (jid: string, msg: { text: string }) => Promise<unknown>; logout: () => Promise<void>; end: (e?: Error) => void } | null;
  starting: Promise<void> | null;
  retries: number;
}

const g = globalThis as unknown as { __tpWa?: State };
const st = (): State => (g.__tpWa ??= { status: "off", qr: null, me: null, name: null, error: null, sock: null, starting: null, retries: 0 });

const authDir = () => path.join(path.dirname(path.resolve(process.env.TESTPILOT_DB_PATH ?? "./data/testpilot.db")), "whatsapp");
export const isLinkedSaved = () => fs.existsSync(path.join(authDir(), "creds.sealed"));

const silent = {
  level: "silent",
  child() {
    return silent;
  },
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
};

/** Baileys' auth state, one sealed file per key. */
async function sealedAuthState(B: typeof import("@whiskeysockets/baileys")) {
  const dir = authDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = (k: string) => path.join(dir, `${k.replace(/[^\w.-]/g, "_")}.sealed`);
  const read = (k: string) => {
    try {
      return JSON.parse(open<string>(fs.readFileSync(file(k), "utf8")), B.BufferJSON.reviver);
    } catch {
      return null;
    }
  };
  const write = (k: string, v: unknown) => fs.writeFileSync(file(k), seal(JSON.stringify(v, B.BufferJSON.replacer)), { mode: 0o600 });
  const creds = read("creds") ?? B.initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type: string, ids: string[]) => {
          const out: Record<string, unknown> = {};
          for (const id of ids) {
            let v = read(`${type}-${id}`);
            if (type === "app-state-sync-key" && v) v = B.proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data: Record<string, Record<string, unknown>>) => {
          for (const [cat, entries] of Object.entries(data)) {
            for (const [id, v] of Object.entries(entries ?? {})) {
              if (v) write(`${cat}-${id}`, v);
              else fs.rmSync(file(`${cat}-${id}`), { force: true });
            }
          }
        },
      },
    },
    saveCreds: () => write("creds", creds),
  };
}

/** Start (or resume) the linked-device connection. Shows a QR until a phone links it. */
export function startWhatsapp(): Promise<void> {
  const s = st();
  if (s.sock && (s.status === "connected" || s.status === "qr")) return Promise.resolve();
  if (s.starting) return s.starting;
  s.status = "starting";
  s.error = null;
  s.starting = (async () => {
    try {
      const B = await import("@whiskeysockets/baileys");
      const { state, saveCreds } = await sealedAuthState(B);
      const make = (B.default ?? B.makeWASocket) as unknown as (o: object) => {
        ev: { on: (e: string, fn: (u: never) => void) => void };
        user?: { id: string; name?: string };
      } & State["sock"];
      const sock = make({ auth: state, logger: silent, browser: B.Browsers.windows("TestPilot"), markOnlineOnConnect: false, syncFullHistory: false });
      s.sock = sock;
      sock.ev.on("creds.update", () => saveCreds());
      sock.ev.on("connection.update", async (u: { connection?: string; qr?: string; lastDisconnect?: { error?: { output?: { statusCode?: number }; message?: string } } }) => {
        if (u.qr) {
          s.status = "qr";
          s.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 320 });
        }
        if (u.connection === "open") {
          s.status = "connected";
          s.qr = null;
          s.retries = 0;
          s.me = (sock.user?.id ?? "").split(/[:@]/)[0] || null;
          s.name = sock.user?.name ?? null;
          audit("whatsapp.linked", { number: s.me ? `…${s.me.slice(-4)}` : null });
        }
        if (u.connection === "close") {
          const code = u.lastDisconnect?.error?.output?.statusCode;
          s.sock = null;
          s.qr = null;
          if (code === B.DisconnectReason.loggedOut) {
            // Unlinked from the phone: forget the keys.
            fs.rmSync(authDir(), { recursive: true, force: true });
            s.status = "off";
            s.me = null;
            audit("whatsapp.unlinked", { by: "phone" });
          } else if (s.status !== "off" && s.retries < 8) {
            // Normal after the first scan (restart required) and on network blips.
            s.retries++;
            s.status = "starting";
            setTimeout(() => void startWhatsapp(), Math.min(1000 * 2 ** s.retries, 60_000)).unref?.();
          } else if (s.status !== "off") {
            s.status = "error";
            s.error = u.lastDisconnect?.error?.message ?? "Connection closed";
          }
        }
      });
    } catch (e) {
      s.status = "error";
      s.error = e instanceof Error ? e.message : String(e);
    } finally {
      s.starting = null;
    }
  })();
  return s.starting;
}

/** Resume a saved link when the server starts. */
export function resumeWhatsapp() {
  if (isLinkedSaved()) void startWhatsapp();
}

export function whatsappStatus() {
  const s = st();
  return { status: s.status, qr: s.status === "qr" ? s.qr : null, number: s.me ? `+${s.me}` : null, name: s.name, error: s.error, saved: isLinkedSaved() };
}

export const whatsappLinked = () => st().status === "connected" && !!st().sock;

/** Unlink: log out (removes TestPilot from the phone's Linked devices) and delete the keys. */
export async function unlinkWhatsapp() {
  const s = st();
  const sock = s.sock;
  s.status = "off";
  s.sock = null;
  s.qr = null;
  s.me = null;
  try {
    await sock?.logout();
  } catch {
    sock?.end();
  }
  fs.rmSync(authDir(), { recursive: true, force: true });
  audit("whatsapp.unlinked", { by: "testpilot" });
}

/**
 * Send from the linked WhatsApp. `to`: comma-separated numbers (+91…); empty
 * sends to your own "Message yourself" chat.
 */
export async function sendLinked(to: string | null, text: string): Promise<boolean> {
  const s = st();
  if (!whatsappLinked() || !s.sock) return false;
  const nums = (to ?? "")
    .split(",")
    .map((n) => n.replace(/[^\d]/g, ""))
    .filter((n) => n.length >= 7);
  const targets = nums.length ? nums : s.me ? [s.me] : [];
  let ok = false;
  for (const n of targets) {
    try {
      await s.sock.sendMessage(`${n}@s.whatsapp.net`, { text: text.slice(0, 3000) });
      ok = true;
    } catch (e) {
      console.warn(`[testpilot] WhatsApp send failed: ${e instanceof Error ? e.message : e}`);
    }
  }
  return ok;
}
