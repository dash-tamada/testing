/**
 * HTTP client for live tests. It talks only to the verified origin (ARD: outbound
 * network limited to the verified target): absolute URLs to other hosts and
 * redirects off the origin are refused, not followed.
 */
export interface LiveResponse {
  status: number;
  headers: Headers;
  /** Body text, capped at 256 KB. */
  text: string;
  ms: number;
  url: string;
  /** Set when the request failed before a response (timeout, connection refused). */
  error?: string;
}

export interface RequestOpts {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface GuardedHttp {
  origin: string;
  request(pathOrUrl: string, opts?: RequestOpts): Promise<LiveResponse>;
  /** Requests sent so far (for the report and to cap politeness budgets). */
  count(): number;
}

const MAX_BODY = 256 * 1024;

export function guardedHttp(origin: string, opts: { maxRequests?: number; concurrency?: number } = {}): GuardedHttp {
  const base = new URL(origin);
  let sent = 0;
  let active = 0;
  const waiters: (() => void)[] = [];
  const limit = opts.concurrency ?? 4;
  const acquire = () => (active < limit ? (active++, Promise.resolve()) : new Promise<void>((r) => waiters.push(() => (active++, r()))));
  const release = () => {
    active--;
    waiters.shift()?.();
  };

  const resolve = (p: string) => {
    const u = new URL(p, base);
    if (u.origin !== base.origin) throw new Error(`Refused: ${u.origin} is not the verified target`);
    return u;
  };

  async function request(pathOrUrl: string, o: RequestOpts = {}): Promise<LiveResponse> {
    if (opts.maxRequests && sent >= opts.maxRequests) throw new Error(`Request budget (${opts.maxRequests}) used up`);
    let url = resolve(pathOrUrl);
    await acquire();
    sent++;
    const t0 = performance.now();
    try {
      for (let hop = 0; ; hop++) {
        const res = await fetch(url, {
          method: o.method ?? "GET",
          headers: { "User-Agent": "TestPilot live test", "X-TestPilot": "1", ...o.headers },
          body: o.body,
          redirect: "manual",
          signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
        });
        const loc = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && loc && hop < 3 && (o.method ?? "GET") === "GET") {
          const next = new URL(loc, url);
          if (next.origin !== base.origin) return done(res, url, "");
          url = next;
          await res.body?.cancel();
          continue;
        }
        const buf = await readCapped(res);
        return done(res, url, buf);
      }
    } catch (e) {
      return { status: 0, headers: new Headers(), text: "", ms: performance.now() - t0, url: url.href, error: e instanceof Error ? e.message : String(e) };
    } finally {
      release();
    }
    function done(res: Response, u: URL, text: string): LiveResponse {
      return { status: res.status, headers: res.headers, text, ms: performance.now() - t0, url: u.href };
    }
  }

  return { origin: base.origin, request, count: () => sent };
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > MAX_BODY) {
      await reader.cancel();
      break;
    }
  }
  return Buffer.concat(chunks).toString("utf8").slice(0, MAX_BODY);
}

/** Mask emails and Indian/international phone numbers in evidence taken from live responses. */
export function maskPII(text: string): string {
  return text
    .replace(/([A-Za-z0-9._%+-]{1,2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "$1…@$2")
    .replace(/(\+?\d{1,3}[\s-]?)?\d{5}[\s-]?\d{5}/g, (m) => `${m.slice(0, 3)}…${m.slice(-2)}`)
    .replace(/\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}/g, "$2b$…(hash)")
    .replace(/\$argon2[a-z]*\$[^\s"']+/g, "$argon2…(hash)");
}
