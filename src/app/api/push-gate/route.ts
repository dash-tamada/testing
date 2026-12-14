import { NextResponse } from "next/server";
import { z } from "zod";
import { createPushRequest, verifyGateToken, requestOrigin } from "@/lib/push-gate";

export const dynamic = "force-dynamic";

const Sha = z.string().regex(/^[0-9a-f]{40}$/i);
const Body = z.object({
  repoId: z.number().int().positive(),
  remote: z.string().max(200).optional(),
  remoteUrl: z.string().max(1000).optional(),
  pushedBy: z.string().max(200).nullish(),
  updates: z
    .array(z.object({ localRef: z.string().max(500), localSha: Sha, remoteRef: z.string().max(500), remoteSha: Sha }))
    .min(1)
    .max(50),
});

/** Called by the pre-push hook (token-authenticated, not a browser session). */
export async function POST(req: Request) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  if (!verifyGateToken(parsed.data.repoId, req.headers.get("x-testpilot-gate"))) {
    return NextResponse.json({ error: "This push gate is not recognised (it may have been removed or reinstalled). Reinstall it from the repo page." }, { status: 401 });
  }
  try {
    return NextResponse.json(await createPushRequest(parsed.data, requestOrigin(req)));
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
