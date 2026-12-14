import { requestOrigin } from "@/lib/origin";
import { NextResponse } from "next/server";
import { installUrl } from "@/lib/github";

export function GET(req: Request) {
  const url = installUrl();
  if (!url) return NextResponse.redirect(new URL("/settings?error=github-not-configured", requestOrigin(req)));
  return NextResponse.redirect(url);
}
