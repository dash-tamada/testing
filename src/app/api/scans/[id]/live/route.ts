import { getScan } from "@/lib/queries";
import { onLive, type LiveEvent } from "@/lib/live/watch";

export const dynamic = "force-dynamic";

/** Server-sent events for the live view: browser frames and the activity log of a running scan. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const scanId = Number((await params).id);
  const encoder = new TextEncoder();
  let off = () => {};
  let ping: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream({
    start(controller) {
      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        off();
        clearInterval(ping);
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };
      const send = (e: LiveEvent) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
        } catch {
          return close();
        }
        if (e.type === "end") close();
      };
      const scan = getScan(scanId);
      if (!scan || (scan.status !== "queued" && scan.status !== "running")) return send({ type: "end", scanId, at: Date.now() });
      const sub = onLive(scanId, send);
      off = sub.off;
      sub.replay.forEach(send);
      ping = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          close();
        }
      }, 15_000);
      req.signal.addEventListener("abort", close);
    },
    cancel() {
      off();
      clearInterval(ping);
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" } });
}
