import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright";

/**
 * Live view of browser tests: small JPEG frames of each open test page plus an
 * activity log, streamed to the scan page. Frames are taken only while someone
 * is watching, kept in memory only (never written to disk or the DB), and
 * password fields render masked like in any browser.
 */

export type LiveEvent =
  | { type: "frame"; scanId: number; view: string; url: string; data: string; at: number }
  | { type: "log"; scanId: number; text: string; level: "info" | "error"; at: number }
  | { type: "end"; scanId: number; at: number };

interface WatchState {
  events: EventEmitter;
  watchers: Map<number, number>;
  frames: Map<number, Map<string, Extract<LiveEvent, { type: "frame" }>>>;
  logs: Map<number, Extract<LiveEvent, { type: "log" }>[]>;
}

declare global {
  // eslint-disable-next-line no-var
  var __testpilotWatch: WatchState | undefined;
}

function st(): WatchState {
  if (!globalThis.__testpilotWatch) {
    const events = new EventEmitter();
    events.setMaxListeners(200);
    globalThis.__testpilotWatch = { events, watchers: new Map(), frames: new Map(), logs: new Map() };
  }
  return globalThis.__testpilotWatch;
}

const FRAME_MS = Number(process.env.TESTPILOT_LIVE_FRAME_MS || 500);
const KEEP_LOG = 200;

export function liveLog(scanId: number, text: string, level: "info" | "error" = "info") {
  const s = st();
  const e = { type: "log" as const, scanId, text: text.slice(0, 300), level, at: Date.now() };
  const arr = s.logs.get(scanId) ?? [];
  arr.push(e);
  if (arr.length > KEEP_LOG) arr.splice(0, arr.length - KEEP_LOG);
  s.logs.set(scanId, arr);
  s.events.emit(`live:${scanId}`, e);
}

export function liveEnd(scanId: number) {
  const s = st();
  s.events.emit(`live:${scanId}`, { type: "end", scanId, at: Date.now() });
  s.frames.delete(scanId);
  setTimeout(() => s.logs.delete(scanId), 60_000).unref?.();
}

/** Subscribe; returns the replay (latest frame per view + recent log) and an unsubscribe function. */
export function onLive(scanId: number, fn: (e: LiveEvent) => void): { replay: LiveEvent[]; off: () => void } {
  const s = st();
  s.watchers.set(scanId, (s.watchers.get(scanId) ?? 0) + 1);
  s.events.on(`live:${scanId}`, fn);
  const replay: LiveEvent[] = [...(s.logs.get(scanId) ?? []), ...(s.frames.get(scanId)?.values() ?? [])];
  return {
    replay,
    off: () => {
      s.events.off(`live:${scanId}`, fn);
      s.watchers.set(scanId, Math.max(0, (s.watchers.get(scanId) ?? 1) - 1));
    },
  };
}

const watching = (scanId: number) => (st().watchers.get(scanId) ?? 0) > 0;

const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return x.pathname + x.search;
  } catch {
    return u;
  }
};

/** Attach the live view to a browser context: frames of each page, navigations and errors in the log. */
export function watchContext(scanId: number, ctx: BrowserContext, view: string) {
  const s = st();
  const open = new Set<string>();
  const attach = (page: Page) => {
    // Pages opened one after another reuse the same label; only tabs open at the same time get a number.
    let k = 1;
    while (open.has(k === 1 ? view : `${view} (${k})`)) k++;
    const name = k === 1 ? view : `${view} (${k})`;
    open.add(name);
    let busy = false;
    const shoot = async () => {
      if (busy || page.isClosed() || !watching(scanId)) return;
      busy = true;
      try {
        const buf = await page.screenshot({ type: "jpeg", quality: 45, scale: "css", timeout: 1500, animations: "allow", caret: "initial" });
        const e = { type: "frame" as const, scanId, view: name, url: pathOf(page.url()), data: buf.toString("base64"), at: Date.now() };
        const m = s.frames.get(scanId) ?? new Map();
        m.set(name, e);
        s.frames.set(scanId, m);
        s.events.emit(`live:${scanId}`, e);
      } catch {
        /* page navigating or closing: skip this frame */
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void shoot(), FRAME_MS);
    // Short visits finish before the timer fires: also capture each page as soon as it has loaded.
    page.on("load", () => void shoot());
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame() && f.url() !== "about:blank") liveLog(scanId, `${name}: opened ${pathOf(f.url())}`);
    });
    page.on("pageerror", (err) => liveLog(scanId, `${name}: JavaScript error on ${pathOf(page.url())}: ${err.message.split("\n")[0]}`, "error"));
    page.on("response", (r) => {
      if (r.status() >= 500 && r.request().resourceType() === "document") liveLog(scanId, `${name}: server error ${r.status()} on ${pathOf(r.url())}`, "error");
    });
    const done = () => {
      clearInterval(timer);
      if (!open.delete(name)) return;
      s.frames.get(scanId)?.delete(name);
      s.events.emit(`live:${scanId}`, { type: "frame", scanId, view: name, url: "", data: "", at: Date.now() });
    };
    page.on("close", done);
    closers.add(done);
  };
  // Closing the context or the whole browser does not always fire page "close": clear this test's screens then too.
  const closers = new Set<() => void>();
  const closeAll = () => closers.forEach((f) => f());
  ctx.on("close", closeAll);
  ctx.browser()?.on("disconnected", closeAll);
  ctx.pages().forEach(attach);
  ctx.on("page", attach);
}
