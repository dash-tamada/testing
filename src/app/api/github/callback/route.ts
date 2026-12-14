import { requestOrigin } from "@/lib/origin";
import { NextResponse } from "next/server";
import { audit, db } from "@/lib/db";
import { getInstallation } from "@/lib/github";

/** GitHub redirects here after install. Only the installation id is stored, never a token. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const id = Number(url.searchParams.get("installation_id"));
  if (!Number.isInteger(id) || id <= 0) return NextResponse.redirect(new URL("/settings?error=missing-installation", requestOrigin(req)));
  try {
    // Confirms the id belongs to this app (the query string alone can be forged).
    const inst = await getInstallation(id);
    db()
      .prepare(
        `INSERT INTO github_installations (installation_id, account_login) VALUES (?, ?)
         ON CONFLICT(installation_id) DO UPDATE SET account_login = excluded.account_login`,
      )
      .run(id, inst.account.login);
    audit("github.install", { installation_id: id, account: inst.account.login });
    return NextResponse.redirect(new URL("/repos", requestOrigin(req)));
  } catch {
    return NextResponse.redirect(new URL("/settings?error=install-verify-failed", requestOrigin(req)));
  }
}
