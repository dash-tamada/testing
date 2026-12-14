import { NextResponse } from "next/server";
import { z } from "zod";
import { currentActor } from "@/lib/actor";
import { decidePush, startReview, stopReview } from "@/lib/push-gate";

export const dynamic = "force-dynamic";

const Body = z.object({
  decision: z.enum(["approve", "block", "review", "takeover", "release"]),
  note: z.string().max(500).nullish(),
});

/** Review, approve or block a waiting push (a signed-in, same-origin session; the hook cannot call this). */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const id = Number((await params).id);
  const by = await currentActor();
  const d = parsed.data.decision;
  try {
    if (d === "review" || d === "takeover") return NextResponse.json({ ok: true, status: (await startReview(id, by, d === "takeover")).status });
    if (d === "release") return NextResponse.json({ ok: true, status: stopReview(id, by)?.status });
    const p = await decidePush(id, d, by, parsed.data.note);
    return NextResponse.json({ ok: true, status: p.status });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}
