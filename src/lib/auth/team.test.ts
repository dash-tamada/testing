import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

// A throwaway database and vault for this file only.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-team-test-"));
process.env.TESTPILOT_DB_PATH = path.join(dir, "testpilot.db");
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const team = await import("./team");
const users = await import("./users");

describe("passwords", () => {
  it("hashes with a salt and checks", () => {
    const h = team.hashPassword("correct horse battery");
    expect(h).not.toContain("correct");
    expect(team.hashPassword("correct horse battery")).not.toBe(h);
    expect(team.checkPassword("correct horse battery", h)).toBe(true);
    expect(team.checkPassword("wrong", h)).toBe(false);
    expect(team.checkPassword("x", null)).toBe(false);
  });
});

describe("limiter", () => {
  it("allows max attempts then blocks", () => {
    const k = `t${Math.random()}`;
    const r = Array.from({ length: 4 }, () => team.limited(k, 3));
    expect(r).toEqual([false, false, false, true]);
  });
});

describe("join codes", () => {
  beforeAll(() => {
    team.writeTeamConfig({ enabled: true });
    users.createOwner("boss", "Boss", "owner-password-1");
  });

  it("turns on team sign-in from team.json", () => {
    expect(team.codesEnabled()).toBe(true);
    expect(fs.existsSync(team.teamFile())).toBe(true);
  });

  it("creates readable single-use codes and redeems them once", () => {
    const [code] = users.createJoinCodes(3, "dev", "boss");
    expect(code).toMatch(/^TP-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
    expect(users.listJoinCodes().filter((c) => c.state === "open")).toHaveLength(3);
    const u = users.redeemJoinCode(code.toLowerCase().replace(/-/g, " "), "alice", "Alice", "alice-password-1");
    expect(u.role).toBe("dev");
    expect(() => users.redeemJoinCode(code, "bob", null, "bob-password-11")).toThrow(/not valid/);
    expect(users.listJoinCodes().find((c) => c.code === code)?.used_by).toBe("alice");
  });

  it("refuses revoked codes and taken usernames, without using the code up", () => {
    const [a, b] = users.createJoinCodes(2, "viewer", "boss");
    users.revokeJoinCode(users.listJoinCodes().find((c) => c.code === a)!.id, "boss");
    expect(() => users.redeemJoinCode(a, "carol", null, "carol-password-1")).toThrow(/not valid/);
    expect(() => users.redeemJoinCode(b, "ALICE", null, "x-password-123")).toThrow(/taken/);
    expect(users.redeemJoinCode(b, "carol", null, "carol-password-1").role).toBe("viewer");
  });

  it("signs in with the password only", () => {
    expect(users.signInPassword("alice", "alice-password-1")?.login).toBe("alice");
    expect(users.signInPassword("alice", "nope")).toBeNull();
    expect(users.signInPassword("nobody", "alice-password-1")).toBeNull();
  });

  it("stores codes sealed, not in plain text", async () => {
    const { db } = await import("@/lib/db");
    const row = db().prepare("SELECT code_enc FROM join_codes LIMIT 1").get() as { code_enc: string };
    expect(row.code_enc.startsWith("v1:")).toBe(true);
    expect(users.normalizeCode("tp-abcde-fghjk")).toBe("ABCDEFGHJK");
  });
});
