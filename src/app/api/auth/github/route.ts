import { requestOrigin } from "@/lib/origin";
import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { authEnabled } from "@/lib/auth/session";

/** Start GitHub OAuth sign-in. Only the read:user scope: identity, no repo access. */
export async function GET(req: Request) {
  if (!authEnabled()) return NextResponse.redirect(new URL("/", requestOrigin(req)));
  const state = crypto.randomBytes(16).toString("hex");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", process.env.GITHUB_OAUTH_CLIENT_ID!);
  url.searchParams.set("redirect_uri", new URL("/api/auth/callback", requestOrigin(req)).toString());
  url.searchParams.set("scope", "read:user");
  url.searchParams.set("state", state);
  url.searchParams.set("allow_signup", "false");
  const res = NextResponse.redirect(url);
  res.cookies.set("tp_oauth_state", state, { httpOnly: true, sameSite: "lax", path: "/api/auth", maxAge: 600, secure: new URL(req.url).protocol === "https:" });
  return res;
}
