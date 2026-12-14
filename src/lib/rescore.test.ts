import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tp-rescore-"));
process.env.TESTPILOT_DB_PATH = path.join(dir, "testpilot.db");

const { db } = await import("./db");
const { rescoreScans } = await import("./rescore");

describe("rescoreScans", () => {
  it("moves the score when a leaked key is marked rotated", () => {
    const d = db();
    const repo = Number(d.prepare("INSERT INTO repositories (full_name, source) VALUES ('me/app', 'github')").run().lastInsertRowid);
    const scan = Number(d.prepare("INSERT INTO scans (repo_id, branch, trigger, status, score) VALUES (?, 'main', 'manual', 'done', 0)").run(repo).lastInsertRowid);
    d.prepare("INSERT INTO module_runs (scan_id, module, status, score) VALUES (?, 'secrets', 'done', 0)").run(scan);
    const add = d.prepare(
      "INSERT INTO findings (scan_id, repo_id, module, rule_id, severity, title, file, in_history_only, evidence, fingerprint, status) VALUES (?, ?, 'secrets', 'supabase-service-role-jwt', 'critical', 'key in history', ?, 1, 'eyJ...oIGo', ?, 'open')",
    );
    add.run(scan, repo, "server.js", "fp1");
    add.run(scan, repo, "server.v1.js", "fp2");

    rescoreScans(repo, scan);
    // Two files, one key: one critical (-25), capped at 40.
    expect((d.prepare("SELECT score FROM scans WHERE id = ?").get(scan) as { score: number }).score).toBe(40);

    d.prepare("UPDATE findings SET status = 'fixed' WHERE scan_id = ?").run(scan);
    rescoreScans(repo, scan);
    expect((d.prepare("SELECT score FROM scans WHERE id = ?").get(scan) as { score: number }).score).toBe(100);
    expect((d.prepare("SELECT score FROM module_runs WHERE scan_id = ?").get(scan) as { score: number }).score).toBe(100);
  });
});
