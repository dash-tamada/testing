import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { historyFailureReason, runSecretsModule, scanHistory } from "./scanner";

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "tp-hist-"));
  dirs.push(d);
  return d;
}
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

function repoWithCommits(n: number): string {
  const d = tmp();
  git(d, "init", "-q");
  for (let i = 0; i < n; i++) {
    fs.writeFileSync(path.join(d, "a.txt"), `line ${i}\n`);
    git(d, "add", ".");
    git(d, "commit", "-q", "-m", `c${i}`);
  }
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

describe("git history scan warnings", { timeout: 30_000 }, () => {
  it("no warning for a full repository", async () => {
    const r = await scanHistory(repoWithCommits(2), new Set());
    expect(r.warning).toBeNull();
  });

  it("warns when the folder is not a git repository", async () => {
    const r = await scanHistory(tmp(), new Set());
    expect(r.warning).toMatch(/not a git repository/);
  });

  it("warns on a shallow clone", async () => {
    const src = repoWithCommits(3);
    const dst = path.join(tmp(), "shallow");
    git(os.tmpdir(), "clone", "-q", "--depth", "1", `file://${src.replace(/\\/g, "/")}`, dst);
    const r = await scanHistory(dst, new Set());
    expect(r.warning).toMatch(/shallow clone/);
  });

  it("warns instead of reporting a clean result when git log fails", async () => {
    const d = tmp();
    fs.mkdirSync(path.join(d, ".git")); // looks like a repo, but git cannot read it
    const r = await scanHistory(d, new Set());
    expect(r.findings).toEqual([]);
    expect(r.warning).toMatch(/NOT scanned/);
  });

  it("passes the warning to the module run notes", async () => {
    const notes: string[] = [];
    await runSecretsModule(tmp(), undefined, (t) => notes.push(t));
    expect(notes[0]).toMatch(/^Warning: Git history was not scanned/);
  });

  it("explains common failures without repo content", () => {
    expect(historyFailureReason({ code: "ENOENT" })).toMatch(/git was not found/);
    expect(historyFailureReason({ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", message: "stdout maxBuffer length exceeded" })).toMatch(/512 MB/);
    expect(historyFailureReason({ message: "Command failed", stderr: "fatal: bad object HEAD\n" })).toBe("git log failed: fatal: bad object HEAD");
  });
});
