import { NextResponse } from "next/server";
import { z } from "zod";
import { githubConfigured } from "@/lib/github";
import { connectWithToken, disconnectGithub, ghCliPath, githubAccount, startCliLogin, useCliLogin } from "@/lib/github-user";
import { db } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const account = await githubAccount();
  const cliOff = (db().prepare("SELECT value FROM settings WHERE key = 'github_cli_off'").get() as { value: string } | undefined)?.value === "1";
  return NextResponse.json({ account, cliInstalled: !!ghCliPath(), cliOff, app: githubConfigured(), windows: process.platform === "win32" });
}

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("cli-login") }),
  z.object({ action: z.literal("use-cli") }),
  z.object({ action: z.literal("token"), token: z.string().min(10).max(300) }),
]);

export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const b = parsed.data;
  try {
    if (b.action === "cli-login") return NextResponse.json(startCliLogin());
    if (b.action === "use-cli") {
      useCliLogin();
      return NextResponse.json({ ok: true, account: await githubAccount() });
    }
    return NextResponse.json({ ok: true, account: await connectWithToken(b.token) });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function DELETE() {
  disconnectGithub();
  return NextResponse.json({ ok: true });
}
