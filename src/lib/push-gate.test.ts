import { describe, expect, it } from "vitest";
import { maskRemote, requestOrigin } from "@/lib/push-gate";
import { githubRepoFromRemote } from "@/lib/github-user";
import { CLIENT_SOURCE } from "@/lib/push-gate-client-source";
import fs from "node:fs";

describe("push gate helpers", () => {
  it("masks credentials in remote URLs", () => {
    expect(maskRemote("https://user:ghp_secret123@github.com/a/b.git")).toBe("https://***@github.com/a/b.git");
    expect(maskRemote("https://github.com/a/b.git")).toBe("https://github.com/a/b.git");
    expect(maskRemote("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(maskRemote(null)).toBeNull();
  });

  it("finds owner/name for GitHub remotes only", () => {
    expect(githubRepoFromRemote("https://github.com/acme/web.git")).toBe("acme/web");
    expect(githubRepoFromRemote("git@github.com:acme/web.git")).toBe("acme/web");
    expect(githubRepoFromRemote("https://github.com/acme/web")).toBe("acme/web");
    expect(githubRepoFromRemote("https://gitlab.com/acme/web.git")).toBeNull();
    expect(githubRepoFromRemote("C:/repos/remote.git")).toBeNull();
  });

  it("uses the Host header the caller used", () => {
    expect(requestOrigin(new Request("http://localhost:3100/api/x", { headers: { host: "127.0.0.1:3100" } }))).toBe("http://127.0.0.1:3100");
    expect(requestOrigin(new Request("http://localhost:3100/api/x", { headers: { host: "evil\"; rm -rf /" } }))).toBe("http://localhost:3100");
  });

  it("embedded hook client matches scripts/push-gate-client.mjs (run npm run gen:gate)", () => {
    expect(CLIENT_SOURCE).toBe(fs.readFileSync("scripts/push-gate-client.mjs", "utf8").replace(/\r\n/g, "\n"));
  });
});
