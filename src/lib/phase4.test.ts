import { describe, expect, it } from "vitest";
import { findDeadButtons, findDeadForms, findMockRoutes } from "@/lib/scan/features/halfbuilt";
import { CHECKLIST, detectAppType, evaluate } from "@/lib/scan/features/checklist";
import { idRoute, recordIds } from "@/lib/scan/api/authz";
import { jwtVariants } from "@/lib/live/sessions";
import { discoverFromPostman } from "@/lib/live/routes";
import { profileSteps } from "@/lib/scan/load/module";
import { a11yScore, judgeFocus, offGridSpacing } from "@/lib/scan/ui/module";
import { drizzleShapes, pydanticShapes, supabaseTypeShapes } from "@/lib/live/dummy";
import { base32Decode, base32Encode, totpCode, verifyTotp } from "@/lib/auth/totp";
import { allowed, signSession, verifySession } from "@/lib/auth/session";
import { checkPayload } from "@/lib/checks";
import { parseMessage } from "@/lib/mail/catcher";
import { nextRoute } from "@/lib/scan/detect";
import { weeklyDue } from "@/lib/schedule";
import { branchName, maskedIntroduced } from "@/lib/fix-pr";
import { alertText } from "@/lib/notify";

describe("half-built features", () => {
  it("flags a button with no handler but not one inside a form or with onClick", () => {
    const t = `export function A(){return <div><button className="x">Export</button><button onClick={save}>Save</button><form><button>Go</button></form></div>}`;
    const r = findDeadButtons("A.tsx", t);
    expect(r).toHaveLength(1);
    expect(JSON.stringify(r[0])).toContain("Export");
  });
  it("flags a no-op onClick", () => {
    expect(findDeadButtons("B.tsx", `<button onClick={() => {}}>Delete</button>`)).toHaveLength(1);
  });
  it("flags a form whose handler never saves", () => {
    const t = `function F(){ const onSubmit = (e) => { e.preventDefault(); setDone(true); }; return <form onSubmit={onSubmit}><input/></form> }`;
    expect(findDeadForms("F.tsx", t)).toHaveLength(1);
    const ok = `function F(){ const onSubmit = async (e) => { e.preventDefault(); await fetch("/api/x", {method:"POST"}); }; return <form onSubmit={onSubmit}/> }`;
    expect(findDeadForms("F.tsx", ok)).toHaveLength(0);
  });
  it("flags an API route that returns sample data", () => {
    const t = `const sampleProducts = [{id:1}];\nexport async function GET(){ return Response.json(sampleProducts) }`;
    expect(findMockRoutes("src/app/api/products/route.ts", t)).toHaveLength(1);
  });
});

describe("feature checklist", () => {
  it("detects an e-commerce app", () => {
    expect(detectAppType("cart checkout product order stripe price", ["src/app/cart/page.tsx", "src/app/products/page.tsx"]).type).toBe("ecommerce");
  });
  it("marks password reset missing for a signed-in app without one", () => {
    const item = CHECKLIST.find((i) => i.id === "password-reset")!;
    const r = evaluate(item, "saas", true, ["src/app/login/page.tsx"], () => "signIn()");
    expect(r.status).toBe("missing");
    expect(r.importance).not.toBeNull();
  });
});

describe("auth matrix helpers", () => {
  it("idRoute splits a trailing id segment only", () => {
    expect(idRoute("/api/notes/{id}")!.at("7")).toBe("/api/notes/7");
    expect(idRoute("/api/notes/:id")!.list).toBe("/api/notes");
    expect(idRoute("/api/[org]/notes/[id]")).toBeNull();
    expect(idRoute("/api/notes")).toBeNull();
  });
  it("recordIds reads arrays and wrapped arrays", () => {
    expect(recordIds(`[{"id":1},{"id":"b"}]`)).toEqual(["1", "b"]);
    expect(recordIds(`{"data":[{"_id":"x"}]}`)).toEqual(["x"]);
    expect(recordIds("not json")).toEqual([]);
  });
  it("jwtVariants makes three tampered tokens", () => {
    const b = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const tok = `${b({ alg: "HS256" })}.${b({ sub: "u1" })}.c2lnbmF0dXJl`;
    const v = jwtVariants(tok);
    expect(v).toHaveLength(3);
    expect(v.every((x) => x !== tok)).toBe(true);
    expect(JSON.parse(Buffer.from(v[1].split(".")[0], "base64url").toString()).alg).toBe("none");
    expect(jwtVariants("not-a-jwt")).toEqual([]);
  });
  it("reads endpoints from a Postman collection", () => {
    const eps = discoverFromPostman({ item: [{ item: [{ request: { method: "GET", url: { raw: "{{base}}/api/notes/:id", path: ["api", "notes", ":id"] } } }] }, { request: { method: "POST", url: "{{base}}/api/login" } }] }, "x.postman_collection.json");
    expect(eps.map((e) => `${e.method} ${e.pattern}`)).toEqual(expect.arrayContaining(["POST /api/login"]));
    expect(eps.length).toBe(2);
  });
});

describe("load profiles", () => {
  it("caps production at 10 users", () => {
    expect(Math.max(...profileSteps("spike", 50, true).map((s) => s.vus))).toBe(10);
  });
  it("spike goes up 5x and back down", () => {
    expect(profileSteps("spike", 10, false).map((s) => s.vus)).toEqual([2, 50, 2]);
  });
  it("soak holds half the peak for six windows", () => {
    const s = profileSteps("soak", 20, false);
    expect(s).toHaveLength(6);
    expect(new Set(s.map((x) => x.vus))).toEqual(new Set([10]));
  });
});

describe("UI checks", () => {
  const stop = (key: string, y: number, visible = true) => ({ key, tag: "a", label: key, y, x: 0, visible });
  it("finds backward focus jumps and invisible focus", () => {
    const r = judgeFocus([stop("a", 100), stop("b", 900), stop("c", 300, false)]);
    expect(r.backJumps).toHaveLength(1);
    expect(r.invisible).toEqual(['a "c"']);
    expect(r.trapped).toBe(false);
  });
  it("detects a focus trap", () => {
    const stops = Array.from({ length: 12 }, (_, i) => stop(i < 4 ? `s${i}` : i % 2 ? "x" : "y", 200 + i));
    expect(judgeFocus(stops).trapped).toBe(true);
  });
  it("offGridSpacing ignores 4px multiples and one-offs", () => {
    expect(offGridSpacing([[8, 10], [13, 3], [7, 1], [2, 9], [22, 4]])).toEqual([13, 22]);
  });
  it("a11yScore weights by impact", () => {
    expect(a11yScore([])).toBe(100);
    expect(a11yScore([{ impact: "critical", nodes: [1] }])).toBeLessThan(a11yScore([{ impact: "minor", nodes: [1] }]));
  });
});

describe("schema readers", () => {
  it("reads pydantic, drizzle and supabase types", () => {
    expect(pydanticShapes("m.py", "class A(BaseModel):\n    email: EmailStr\n    n: Optional[int] = None\n")[0].fields.map((f) => f.type)).toEqual(["email", "int"]);
    expect(drizzleShapes("s.ts", `const t = pgTable("t", {\n  id: serial("id").primaryKey(),\n  name: text("name").notNull(),\n});`)[0].fields).toEqual([{ name: "name", type: "string", optional: false }]);
    expect(supabaseTypeShapes("d.ts", "Tables: { t: { Row: { id: number }\n Insert: {\n id?: number\n title: string\n}\n Update: {} } }")[0].fields.map((f) => f.name)).toEqual(["title"]);
  });
});

describe("2FA and sessions", () => {
  it("base32 round-trips and TOTP matches RFC 6238 test vector", () => {
    const secret = base32Encode(Buffer.from("12345678901234567890"));
    expect(base32Decode(secret).toString()).toBe("12345678901234567890");
    expect(totpCode(secret, 59_000)).toBe("287082");
    expect(verifyTotp(secret, totpCode(secret, Date.now()))).toBe(true);
    expect(verifyTotp(secret, "000000", 59_000)).toBe(false);
  });
  it("signs and verifies sessions; rejects tampering", async () => {
    process.env.TESTPILOT_SESSION_SECRET = "x".repeat(40);
    const t = await signSession({ uid: 1, login: "a", role: "dev", mfa: true });
    expect((await verifySession(t))?.login).toBe("a");
    const [p, s] = t.split(".");
    const forged = Buffer.from(JSON.stringify({ uid: 1, login: "a", role: "owner", mfa: true, exp: 9e9 })).toString("base64url");
    expect(await verifySession(`${forged}.${s}`)).toBeNull();
    expect(await verifySession(`${p}.AAAA`)).toBeNull();
  });
  it("roles: viewer reads, dev scans, only owner manages", () => {
    expect(allowed("viewer", "GET", "/api/scans/1/export")).toBe(true);
    expect(allowed("viewer", "POST", "/api/scans")).toBe(false);
    expect(allowed("dev", "POST", "/api/scans")).toBe(true);
    expect(allowed("dev", "PUT", "/api/settings")).toBe(false);
    expect(allowed("dev", "POST", "/api/targets/credentials")).toBe(false);
    expect(allowed("dev", "GET", "/api/targets/credentials")).toBe(false);
    expect(allowed("owner", "DELETE", "/api/users")).toBe(true);
  });
});

describe("GitHub check, alerts, fix PRs", () => {
  const open = [{ severity: "critical", title: "Leaked key", file: "a.ts", line: 3 }];
  it("fails the check only on a new Critical with blocking on", () => {
    expect(checkPayload({ block_merge: 1 }, { id: 1, score: 40, commit_sha: "abc" }, open, 1).conclusion).toBe("failure");
    expect(checkPayload({ block_merge: 0 }, { id: 1, score: 40, commit_sha: "abc" }, open, 1).conclusion).toBe("neutral");
    expect(checkPayload({ block_merge: 1 }, { id: 1, score: 90, commit_sha: "abc" }, [], 0).conclusion).toBe("success");
  });
  it("alert text carries titles and locations, not evidence", () => {
    const t = alertText("o/r", 5, [{ title: "Stripe key in code", file: "x.ts", line: 2, evidence: "sk_...WXYZ" } as never]);
    expect(t).toContain("Stripe key in code (x.ts:2)");
    expect(t).not.toContain("sk_");
  });
  it("fix PR branch name and masked-secret guard", () => {
    expect(branchName({ id: 4, title: "Fix SQL injection in /api/orders!" })).toBe("testpilot/fix-4-fix-sql-injection-in-api-orders");
    expect(maskedIntroduced("const k = 'sk_live_abcdefWXYZ'", "const k = 'sk_...WXYZ'")).toEqual(["sk_...WXYZ"]);
  });
});

describe("misc", () => {
  it("mail catcher parses subject and quoted-printable body", () => {
    const m = parseMessage("Subject: Reset your password\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nClick =3D here=\r\n now");
    expect(m.subject).toBe("Reset your password");
    expect(m.body).toContain("Click = here now");
  });
  it("nextRoute maps app and pages files", () => {
    expect(nextRoute("src/app/(shop)/products/[id]/page.tsx")).toEqual({ kind: "page", route: "/products/:id" });
    expect(nextRoute("app/api/orders/route.ts")).toEqual({ kind: "api", route: "/api/orders" });
    expect(nextRoute("app/page.tsx")).toEqual({ kind: "page", route: "/" });
    expect(nextRoute("pages/api/users/[id].ts")).toEqual({ kind: "api", route: "/api/users/:id" });
    expect(nextRoute("pages/_app.tsx")).toBeNull();
  });
  it("weekly email is due once on its day and hour", () => {
    const mon10 = new Date(2026, 11, 7, 10);
    expect(weeklyDue(mon10, 1, 9, null)).toBe(true);
    expect(weeklyDue(mon10, 1, 9, mon10.toISOString())).toBe(false);
    expect(weeklyDue(new Date(2026, 11, 7, 8), 1, 9, null)).toBe(false);
  });
});
