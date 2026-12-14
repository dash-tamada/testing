// TestPilot push gate client. Runs from .git/hooks/pre-push (written there by TestPilot).
// It asks TestPilot to test the commit being pushed, prints progress, and waits until
// someone approves or blocks the push in TestPilot. Exit 0 = push goes ahead, 1 = cancelled.
// No dependencies: Node 18+ only. Config comes from the hook: TESTPILOT_URL, _REPO, _TOKEN, _STRICT.
import { execFileSync } from "node:child_process";

const URL_BASE = (process.env.TESTPILOT_URL || "http://127.0.0.1:3100").replace(/\/$/, "");
const REPO = Number(process.env.TESTPILOT_REPO);
const TOKEN = process.env.TESTPILOT_TOKEN || "";
const STRICT = process.env.TESTPILOT_STRICT === "1";
const POLL_MS = Number(process.env.TESTPILOT_POLL_MS || 2500);
const [remote = "", remoteUrl = ""] = process.argv.slice(2);

const say = (m) => process.stderr.write("TestPilot: " + m + "\n");
const zero = /^0+$/;

function finish(code, msg) {
  if (msg) say(msg);
  process.exit(code);
}

function unreachable(why, fix = "Start TestPilot and push again") {
  if (STRICT) finish(1, why + " Push cancelled (strict gate). " + fix + ", or bypass once with: git push --no-verify");
  finish(0, why + " Push allowed without testing.");
}

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
}

function gitUser() {
  try {
    return execFileSync("git", ["config", "user.name"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

async function call(path, init) {
  const res = await fetch(URL_BASE + path, {
    ...init,
    headers: { "Content-Type": "application/json", "X-TestPilot-Gate": TOKEN, ...(init && init.headers) },
    signal: AbortSignal.timeout(15000),
  });
  let body = {};
  try {
    body = await res.json();
  } catch {
    body = {};
  }
  return { ok: res.ok, status: res.status, body };
}

const input = await readStdin();
const updates = input
  .split(/\r?\n/)
  .map((l) => l.trim().split(/\s+/))
  .filter((p) => p.length === 4 && !zero.test(p[1]))
  .map(([localRef, localSha, remoteRef, remoteSha]) => ({ localRef, localSha, remoteRef, remoteSha }));
if (!updates.length) process.exit(0); // only deletions or nothing to push

let req;
try {
  const r = await call("/api/push-gate", { method: "POST", body: JSON.stringify({ repoId: REPO, remote, remoteUrl, updates, pushedBy: gitUser() }) });
  if (!r.ok) {
    if (r.status === 401 || r.status === 404) unreachable(r.body.error || "This repo's push gate is not recognised by TestPilot.", "Reinstall the gate from the repo page in TestPilot");
    finish(1, "Could not start the push test: " + (r.body.error || "HTTP " + r.status));
  }
  req = r.body;
} catch {
  unreachable("TestPilot is not running at " + URL_BASE + ".");
}

const short = (req.sha || "").slice(0, 7);
if (req.status === "approved") finish(0, "Commit " + short + " was already approved" + (req.decidedBy ? " by " + req.decidedBy : "") + ". Pushing.");
if (req.status === "blocked") finish(1, "Commit " + short + " was blocked" + (req.decidedBy ? " by " + req.decidedBy : "") + (req.note ? ": " + req.note : "") + ". Fix it and commit again.");

say("Testing " + (req.branch || "your branch") + " @ " + short + " before it is pushed.");
say("Review and approve: " + req.url);
say("Waiting here until it is approved (Ctrl+C cancels the push).");

let lastStage = "";
let lastReviewer = "";
let reported = false;
let misses = 0;
process.on("SIGINT", () => finish(1, "Push cancelled. Run git push again to resume; the test keeps its result."));

for (;;) {
  await new Promise((r) => setTimeout(r, POLL_MS));
  let r;
  try {
    r = await call("/api/push-gate/" + req.id, { method: "GET" });
    misses = 0;
  } catch {
    if (++misses >= 24) finish(1, "Lost contact with TestPilot. Push cancelled; run git push again.");
    continue;
  }
  if (!r.ok) finish(1, "Push gate error: " + (r.body.error || "HTTP " + r.status));
  const s = r.body;
  if (s.status === "approved") finish(0, "Approved" + (s.decidedBy ? " by " + s.decidedBy : "") + (s.note ? " (" + s.note + ")" : "") + ". Pushing.");
  if (s.status === "blocked") finish(1, "Blocked" + (s.decidedBy ? " by " + s.decidedBy : "") + (s.note ? ": " + s.note : "") + ". Push cancelled.");
  if (s.status === "expired") finish(1, "No decision in time. Push cancelled; run git push again.");
  if (s.reviewer && s.reviewer !== lastReviewer) say(s.reviewer + " started reviewing your push.");
  lastReviewer = s.reviewer || "";
  const scan = s.scan || {};
  if (scan.status === "running" || scan.status === "queued") {
    const line = (scan.pct != null ? scan.pct + "% " : "") + (scan.stage || "Testing");
    if (line !== lastStage) {
      say("  " + line);
      lastStage = line;
    }
  } else if (!reported && (scan.status === "done" || scan.status === "failed")) {
    reported = true;
    if (scan.status === "failed") say("The test run failed: " + (scan.error || "unknown error") + ". A reviewer can still approve or block.");
    else {
      const c = scan.counts || {};
      say("Tested: score " + scan.score + " · " + (c.critical || 0) + " critical, " + (c.high || 0) + " high, " + (c.medium || 0) + " medium, " + (c.low || 0) + " low.");
    }
    say("Waiting for approval in TestPilot: " + req.url);
  }
}
