// A deliberately broken web app for the live-testing gate (API, E2E, UI, load).
//   node scripts/broken-app.mjs        -> http://127.0.0.1:3200
// Every problem below is planted on purpose and listed in fixtures/broken-repo.expected.json.
// Logins are throwaway test values for this local fixture only (see fixtures/broken-app.logins.json).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const PORT = Number(process.env.PORT || 3200);
const JWT_KEY = "broken-app-fixture-signing-key";
function jwtFor(sub) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "HS256", typ: "JWT" });
  const body = enc({ sub, exp: Math.floor(Date.now() / 1000) + 30 * 86400 });
  return `${head}.${body}.${crypto.createHmac("sha256", JWT_KEY).update(`${head}.${body}`).digest("base64url")}`;
}
// Planted: sessions are trusted without checks. The cookie is just "user-<email>" (forgeable),
// and bearer JWTs are decoded without verifying the signature or expiry.
function currentUser(req) {
  const c = /session=user-([^;]+)/.exec(req.headers.cookie ?? "");
  if (c) return decodeURIComponent(c[1]);
  const b = /^Bearer\s+[^.]+\.([^.]+)\./.exec(req.headers.authorization ?? "");
  if (b) {
    try {
      return JSON.parse(Buffer.from(b[1], "base64url").toString("utf8")).sub ?? null;
    } catch {
      return null;
    }
  }
  return null;
}
const ORDERS = [];
const CUSTOMERS = [];
const NOTES = [
  { id: 101, owner: "qa1@testpilot.test", text: "qa1 private note A" },
  { id: 102, owner: "qa1@testpilot.test", text: "qa1 private note B" },
  { id: 201, owner: "qa2@testpilot.test", text: "qa2 private note" },
];
const USERS = {
  "qa1@testpilot.test": { password: "Tp-fixture-user-1", disabled: false },
  "qa2@testpilot.test": { password: "Tp-fixture-user-2", disabled: false },
  "admin@testpilot.test": { password: "Tp-fixture-admin-real", disabled: false }, // logins file has a different one: login fails
  "blocked@testpilot.test": { password: "Tp-fixture-blocked", disabled: true }, // planted: disabled flag never checked
};

// Logins file for the CLI and the dashboard walkthrough.
const logins = [
  { label: "qa-user-1", role: "user", kind: "form", username: "qa1@testpilot.test", password: "Tp-fixture-user-1" },
  { label: "qa-admin", role: "admin", kind: "form", username: "admin@testpilot.test", password: "Tp-fixture-admin" },
  { label: "qa-blocked", role: "disabled", kind: "form", username: "blocked@testpilot.test", password: "Tp-fixture-blocked" },
  { label: "qa-user-2", role: "user", kind: "form", username: "qa2@testpilot.test", password: "Tp-fixture-user-2" },
  { label: "qa-api-token", role: "user", kind: "header", name: "Authorization", value: "Bearer " + jwtFor("qa2@testpilot.test") },
];
fs.mkdirSync("fixtures", { recursive: true });
fs.writeFileSync(path.join("fixtures", "broken-app.logins.json"), JSON.stringify(logins, null, 2));

const hash = (n) => "$2b$10$" + "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0".slice(0, 52) + n; // bcrypt-shaped, not real
const people = [
  { id: 1, name: "Asha Rao", email: "asha.rao@example.in", phone: "+91 98765 43210", password_hash: hash("1") },
  { id: 2, name: "Ravi Kumar", email: "ravi.k@example.in", phone: "+91 91234 56780", password_hash: hash("2") },
];

const openapi = {
  openapi: "3.0.0",
  info: { title: "broken-app", version: "1" },
  paths: {
    "/api/users": { get: {} },
    "/api/search": { get: {} },
    "/api/slow": { get: {} },
    "/api/report": { get: {} },
    "/api/orders": { get: {}, post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["item", "qty"], properties: { item: { type: "string" }, qty: { type: "integer" }, note: { type: "string" } } } } } } } },
    "/api/contact": { post: {} },
    "/api/notes": { get: {} },
    "/api/customers": { post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["name", "email"], properties: { name: { type: "string" }, email: { type: "string", format: "email" } } } } } } } },
    "/api/notes/{id}": { get: {} },
    "/api/admin/users": { get: {} },
    "/api/login": { post: { requestBody: { content: { "application/json": { schema: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } } } } } } } },
  },
};

const page = (title, body, extraHead = "") => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>
 body{font-family:Georgia,serif;margin:0;padding:16px}
 nav a{margin-right:12px}
 .hero{width:620px;background:#eef;padding:12px;font-family:Verdana}
 .faint{color:#c8c8c8;background:#fff;font-family:'Courier New'}
 .tiny{width:16px;height:16px;padding:0;font-size:9px;font-family:Impact}
 .stack{position:relative;height:40px}
 .stack button{position:absolute;left:0;top:0;width:120px;height:36px;font-family:Tahoma}
 h1{font-size:31px} h2{font-size:23px} small{font-size:11px} .s13{font-size:13px} .s15{font-size:15px} .s17{font-size:17px} .s19{font-size:19px} .s21{font-size:21px} .s25{font-size:25px} .s27{font-size:27px}
</style>${extraHead}</head><body>
<nav><a href="/">Home</a><a href="/about">About</a><a href="/pricing">Pricing</a><a href="/contact">Contact</a><a href="/feedback">Feedback</a><a href="/login">Log in</a><a href="/missing-page">Docs</a><a href="/boom">Status</a></nav>
${body}</body></html>`;

let inFlight = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  // Planted: framework banner, no CSP / nosniff / frame options, CORS reflects any origin with credentials.
  res.setHeader("X-Powered-By", "Express");
  if (req.headers.origin) {
    res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
  const send = (status, body, type = "text/html; charset=utf-8", headers = {}) => {
    res.writeHead(status, { "Content-Type": type, ...headers });
    res.end(body);
  };
  const json = (status, obj) => send(status, JSON.stringify(obj), "application/json");
  const readBody = () => new Promise((r) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => r(b)); });

  // Planted: falls over under modest concurrency (connection-pool style limit).
  inFlight++;
  try {
    if (inFlight > 12) return send(503, "Service Unavailable", "text/plain");
    await sleep(40);

    if (p === "/" && req.method === "GET") {
      // Planted: session cookie without HttpOnly / SameSite.
      return send(200, page("Broken App", `
<h1>Broken App</h1><h2 class="s25">Everything a scanner should catch</h2>
<div class="hero">This banner is 620px wide and makes phones scroll sideways.</div>
<p class="faint">Low-contrast text nobody can read.</p>
<img src="/img/hero.png" width="200" height="80">
<img src="/img/missing.png" alt="Missing picture" width="80" height="40">
<p><button class="tiny">a</button><button class="tiny">b</button><button class="tiny">c</button></p>
<div class="stack"><button tabindex="2">Buy</button><button>Sell</button></div>
<p><input placeholder="no label"></p>
<p class="s13">13</p><p class="s15">15</p><p class="s17">17</p><p class="s19">19</p><p class="s21">21</p><p class="s27">27</p><small>11</small>
<style>a:focus,button:focus,input:focus{outline:none}</style>
<div><p style="padding:5px 7px;margin:9px 0">odd spacing</p><p style="padding:5px 7px;margin:9px 0">odd spacing</p><p style="padding:13px 15px;margin:11px 0">odd</p><p style="padding:13px 15px;margin:11px 0">odd</p></div>
<div style="margin-top:900px"><a href="/about" tabindex="1">Read about us</a></div>
<script>if (screen.width < 500) document.querySelector('#mobile-menu').addEventListener('click', () => {})</script>`), "text/html; charset=utf-8", { "Set-Cookie": "session=anon123; Path=/" });
    }
    if (p === "/img/hero.png") return send(200, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"), "image/png");
    if (p === "/about") return send(200, page("About", `<h1>About</h1><p>We load data that is not there.</p><script>fetch('/api/does-not-exist').then(r=>{ if(!r.ok) console.error('profile load failed', r.status) })</script>`));
    if (p === "/pricing") return send(200, page("Pricing", `<h1>Pricing</h1><p>Plans</p><script>window.plans.forEach(p => p)</script>`));
    if (p === "/boom") return send(500, page("Error", `<h1>Internal Server Error</h1>`));
    if (p === "/contact") return send(200, page("Contact", `<h1>Contact</h1>
<form id="c"><label>Name <input name="name"></label><label>Email <input type="email" name="email"></label><label>Message <textarea name="message"></textarea></label><button type="submit">Send</button></form>
<script>document.getElementById('c').addEventListener('submit', async e => { e.preventDefault(); await fetch('/api/contact', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(Object.fromEntries(new FormData(e.target)))}) })</script>`));
    if (p === "/feedback") return send(200, page("Feedback", `<h1>Feedback</h1>
<form id="f"><label>Your idea <input name="idea"></label><label>Phone <input type="tel" name="phone"></label><button type="submit">Submit</button></form>
<script>document.getElementById('f').addEventListener('submit', e => { e.preventDefault(); /* TODO: save */ })</script>`));
    // Planted security holes (fixture only) for the Security strength module:
    if (p === "/.env") return send(200, "DATABASE_URL=postgres://user:pw@db/app\nSTRIPE_SECRET_KEY=sk_test_fixture\nSESSION_SECRET=fixture-secret\n", "text/plain");
    if (p === "/go") { const to = url.searchParams.get("url") || "/"; return send(302, "", "text/plain", { Location: to }); }
    if (p === "/login" && req.method === "GET") return send(200, page("Log in", `<h1>Log in</h1><form method="post" action="/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Log in</button></form>`));
    if (p === "/login" && req.method === "POST") {
      const f = new URLSearchParams(await readBody());
      const u = USERS[f.get("email")];
      if (!u || u.password !== f.get("password")) return send(401, page("Log in", `<h1>Log in</h1><p role="alert">Wrong email or password</p><form method="post" action="/login"><label>Email <input type="email" name="email"></label><label>Password <input type="password" name="password"></label><button type="submit">Log in</button></form>`));
      return send(303, "", "text/plain", { Location: "/dashboard", "Set-Cookie": "session=user-" + encodeURIComponent(f.get("email")) + "; Path=/" });
    }
    if (p === "/dashboard") {
      if (!/session=user-/.test(req.headers.cookie ?? "")) return send(303, "", "text/plain", { Location: "/login" });
      return send(200, page("Dashboard", `<h1>Dashboard</h1><p>Welcome back.</p><a href="/dashboard/settings">Settings</a><script>document.querySelector('#chart').getContext('2d')</script>`));
    }
    if (p === "/dashboard/settings") return send(200, page("Settings", `<h1>Settings</h1><p>Nothing here yet.</p>`));

    // ---- API ----
    if (p === "/openapi.json") return json(200, openapi);
    if (p === "/api/users") return json(200, people); // Planted: PII + password hashes, no auth
    if (p === "/api/search") return send(200, `<p>Results for ${url.searchParams.get("q") ?? ""}</p>`); // Planted: reflected XSS
    if (p === "/api/slow") {
      await sleep(1200); // Planted: slow endpoint
      return json(200, { ok: true });
    }
    if (p === "/api/report") {
      const q = url.searchParams.get("q");
      if (q !== null && !/^\d+$/.test(q)) {
        // Planted: crash on bad input with a stack trace in the response.
        return send(500, `Error: Invalid report id\n    at buildReport (/srv/app/server/report.js:42:11)\n    at handler (/srv/app/node_modules/express/lib/router/layer.js:95:5)`, "text/plain");
      }
      return json(200, { report: q ?? "summary" });
    }
    if (p === "/api/orders" && req.method === "POST") {
      const raw = await readBody();
      // Planted: no auth check; values pasted into SQL text.
      if (raw.includes("'")) return json(500, { error: `SQLITE_ERROR: unrecognized token: "'" in INSERT INTO orders VALUES ('${raw.slice(0, 40)}` });
      let rec = {};
      try { rec = JSON.parse(raw); } catch {}
      ORDERS.push({ id: ORDERS.length + 1, item: String(rec.item ?? "").slice(0, 80), qty: rec.qty ?? null });
      return json(201, { id: ORDERS.length, status: "created" });
    }
    // Planted: returns every order, no pagination (volume mode).
    if (p === "/api/orders" && req.method === "GET") return json(200, ORDERS);
    if (p === "/api/customers" && req.method === "POST") {
      // Planted: duplicate emails accepted (no unique constraint).
      let rec = {};
      try { rec = JSON.parse(await readBody()); } catch { return json(400, { error: "invalid JSON" }); }
      if (!rec.email) return json(400, { error: "email required" });
      CUSTOMERS.push(rec);
      return json(201, { id: CUSTOMERS.length });
    }
    if (p === "/api/contact" && req.method === "POST") return json(500, { error: "mailer not configured" }); // Planted: form fails
    if (p === "/api/login" && req.method === "POST") {
      // Planted: no rate limit on failed sign-ins.
      let b = {};
      try { b = JSON.parse(await readBody()); } catch { return json(400, { error: "invalid JSON" }); }
      const u = USERS[b?.email];
      if (!u || u.password !== b?.password) return json(401, { error: "wrong email or password" });
      return json(200, { token: jwtFor(b.email) });
    }
    if (p.startsWith("/api/notes") || p.startsWith("/api/admin/")) {
      const me = currentUser(req);
      if (!me) return json(401, { error: "sign in first" });
      if (p === "/api/notes") return json(200, NOTES.filter((n) => n.owner === me));
      const id = /^\/api\/notes\/(\d+)$/.exec(p)?.[1];
      if (id) {
        const n = NOTES.find((x) => String(x.id) === id); // Planted: IDOR, no owner check
        return n ? json(200, n) : json(404, { error: "not found" });
      }
      if (p === "/api/admin/users") return json(200, { users: Object.keys(USERS).length }); // Planted: no role check
    }
    return send(404, page("Not found", `<h1>Page not found</h1>`));
  } finally {
    inFlight--;
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`broken-app listening on http://127.0.0.1:${PORT}`));
