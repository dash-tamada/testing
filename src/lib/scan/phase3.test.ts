import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractShapes, gstLike, makeFaker, prismaShapes, sqlShapes, validRecord, valueFor, zodShapes } from "@/lib/live/dummy";
import { discoverFromCode, discoverFromOpenApi } from "@/lib/live/routes";
import { guardedHttp, maskPII } from "@/lib/live/http";
import { open, seal } from "@/lib/vault";
import { isLocalHost, normalizeTargetUrl, scrubCreds, verifyOwnership } from "@/lib/targets";
import { broke, percentile, runStage } from "@/lib/scan/load/module";
import { parseModules } from "@/lib/scan/modules";

describe("dummy data engine", () => {
  it("reads zod, SQL and Prisma shapes", () => {
    expect(zodShapes("a.ts", `const Order = z.object({ email: z.string().email(), qty: z.number().int(), note: z.string().optional(), kind: z.enum(["a","b"]) })`)[0].fields).toEqual([
      { name: "email", type: "email", optional: false, options: undefined },
      { name: "qty", type: "int", optional: false, options: undefined },
      { name: "note", type: "string", optional: true, options: undefined },
      { name: "kind", type: "enum", optional: false, options: ["a", "b"] },
    ]);
    const sql = sqlShapes("m.sql", `create table public.profiles (\n id uuid primary key default gen_random_uuid(),\n email text not null,\n phone text,\n age int not null,\n created_at timestamptz default now()\n);`)[0];
    expect(sql.name).toBe("profiles");
    expect(sql.fields.map((f) => `${f.name}:${f.type}`)).toEqual(["email:email", "phone:phone", "age:int"]);
    expect(prismaShapes("s.prisma", `model User {\n  id Int @id @default(autoincrement())\n  email String @unique\n  bio String?\n}`)[0].fields).toEqual([
      { name: "email", type: "email", optional: false },
      { name: "bio", type: "string", optional: true },
    ]);
    expect(extractShapes(["x.ts", "y.md"], (f) => (f === "x.ts" ? "z.object({ a: z.string() })" : "z.object({ b: z.string() })"))).toHaveLength(1);
  });

  it("generates Indian-locale values and is deterministic per seed", () => {
    const f = makeFaker(42);
    expect(String(valueFor({ name: "mobile", type: "phone" }, f))).toMatch(/^\+91 [6-9]\d{9}$/);
    expect(String(valueFor({ name: "pincode", type: "string" }, f))).toMatch(/^[1-9]\d{5}$/);
    expect(gstLike(f)).toMatch(/^\d{2}[A-Z]{5}\d{4}[A-Z]1Z[A-Z0-9]$/);
    expect(String(valueFor({ name: "email", type: "email" }, f))).toMatch(/@testpilot\.test$/);
    const fields = [
      { name: "name", type: "string" as const },
      { name: "email", type: "email" as const },
    ];
    expect(validRecord(fields, makeFaker(7))).toEqual(validRecord(fields, makeFaker(7)));
  });
});

describe("route discovery", () => {
  it("finds Next.js, Express, FastAPI and OpenAPI routes", () => {
    const files: Record<string, string> = {
      "src/app/(shop)/api/orders/[id]/route.ts": "export async function GET() {}\nexport const DELETE = () => {}",
      "src/app/api/items/route.ts": "const B = z.object({ title: z.string(), price: z.number() });\nexport async function POST(req) {}",
      "pages/api/hello.ts": "if (req.method === 'POST') {}",
      "server/app.js": "app.get('/health', h); router.post('/users/:id', h)",
      "api/main.py": '@app.get("/items/{item_id}")\ndef r(): pass\n@bp.route("/legacy", methods=["GET", "POST"])',
    };
    const eps = discoverFromCode(Object.keys(files), (f) => files[f]);
    expect(eps.map((e) => `${e.method} ${e.path}`).sort()).toEqual(
      ["DELETE /api/orders/1", "GET /api/orders/1", "GET /health", "GET /items/1", "GET /legacy", "POST /api/hello", "POST /api/items", "POST /legacy", "POST /users/1"].sort(),
    );
    expect(eps.find((e) => e.path === "/api/items")?.fields.map((f) => f.name)).toEqual(["title", "price"]);
    const oa = discoverFromOpenApi(
      { paths: { "/pets/{petId}": { get: {}, put: { requestBody: { content: { "application/json": { schema: { properties: { name: { type: "string" } }, required: ["name"] } } } } } } } },
      "spec",
    );
    expect(oa.map((e) => `${e.method} ${e.path} ${e.fields.length}`)).toEqual(["GET /pets/1 0", "PUT /pets/1 1"]);
  });
});

describe("targets, vault and masking", () => {
  it("normalises target URLs and rejects unsafe ones", () => {
    expect(normalizeTargetUrl("https://staging.example.com/app/?x=1#y")).toBe("https://staging.example.com/app");
    expect(() => normalizeTargetUrl("ftp://x.com")).toThrow();
    expect(() => normalizeTargetUrl("https://user:pw@x.com")).toThrow(/Test logins/);
    expect(["localhost", "127.0.0.1", "[::1]", "app.localhost"].every(isLocalHost)).toBe(true);
    expect(isLocalHost("staging.example.com")).toBe(false);
  });

  it("treats localhost as verified without any network call", async () => {
    expect((await verifyOwnership({ url: "http://localhost:3000", token: "tp-x" })).ok).toBe(true);
  });

  it("encrypts logins at rest, detects tampering, and scrubs them from text", () => {
    const sealed = seal({ username: "qa@x.test", password: "s3cret-pass" });
    expect(sealed).not.toContain("s3cret");
    expect(open<{ password: string }>(sealed).password).toBe("s3cret-pass");
    const parts = sealed.split(":");
    parts[3] = Buffer.from("tampered-ciphertext").toString("base64");
    expect(() => open(parts.join(":"))).toThrow();
    expect(scrubCreds("login failed for s3cret-pass", [{ id: 1, label: "a", role: "user", kind: "form", username: "qa", password: "s3cret-pass" }])).toBe("login failed for ••••");
  });

  it("masks PII taken from live responses", () => {
    expect(maskPII("asha.rao@example.in +91 98765 43210")).toBe("as…@example.in +91…10");
    expect(maskPII(`"$2b$10$${"a".repeat(53)}"`)).toContain("(hash)");
  });
});

describe("guarded HTTP and load stats", () => {
  let server: http.Server;
  let origin = "";
  let inFlight = 0;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      inFlight++;
      setTimeout(() => {
        inFlight--;
        if (req.url === "/away") return void res.writeHead(302, { Location: "https://example.com/" }).end();
        res.writeHead(inFlight > 6 ? 503 : 200).end("ok");
      }, 20);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => void server.close());

  it("refuses other hosts and does not follow off-origin redirects", async () => {
    const h = guardedHttp(origin);
    expect((await h.request("/")).status).toBe(200);
    await expect(h.request("https://example.com/")).rejects.toThrow(/not the verified target/);
    expect((await h.request("/away")).status).toBe(302);
  });

  it("measures stages and spots the breaking point", async () => {
    const ok = await runStage(guardedHttp(origin, { concurrency: 2 }), ["/"], 2, 0.4);
    expect(ok.errorRate).toBe(0);
    expect(broke(ok)).toBe(false);
    const bad = await runStage(guardedHttp(origin, { concurrency: 20 }), ["/"], 20, 0.4);
    expect(broke(bad)).toBe(true);
    expect(percentile([1, 2, 3, 4, 100], 95)).toBe(100);
  });
});

describe("module defaults", () => {
  it("runs everything except load unless asked", () => {
    expect(parseModules(undefined)).toEqual(["secrets", "dependencies", "structure", "api", "e2e", "ui", "features"]);
    expect(parseModules(["load", "api"])).toEqual(["api", "load"]);
  });
});
