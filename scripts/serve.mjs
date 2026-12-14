// Starts Next (dev or start) on 127.0.0.1, or on all interfaces when team sign-in
// is on AND the owner allowed network access (data/team.json). Never opens the
// network without sign-in.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const mode = process.argv[2] === "start" ? "start" : "dev";
const port = process.env.PORT || "3100";
let host = "127.0.0.1";
try {
  const db = process.env.TESTPILOT_DB_PATH || "./data/testpilot.db";
  const team = JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(db)), "team.json"), "utf8"));
  if (team.enabled && team.lan) host = "0.0.0.0";
} catch {
  /* no team file: this PC only */
}
const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
console.log(`TestPilot: listening on ${host}:${port}${host === "0.0.0.0" ? " (network access on, sign-in required)" : ""}`);
// Run Next's CLI in this process (no extra child that could outlive a stop).
process.env.TESTPILOT_LISTEN = host;
process.argv = [process.argv[0], next, mode, "-H", host, "-p", port];
await import(pathToFileURL(next).href);
