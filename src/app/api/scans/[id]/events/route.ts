import { getScan } from "@/lib/queries";
import { lastProgress, onProgress, type ProgressEvent } from "@/lib/queue";

export const dynamic = "force-dynamic";

/** Server-sent events for the live progress bar. */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const scanId = Number((await params).id);
  const encoder = new TextEncoder();
  let off = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (e: ProgressEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
        if (e.done) {
          off();
          controller.close();
        }
      };
      const scan = getScan(scanId);
      if (!scan || scan.status === "done" || scan.status === "failed") {
        send({ scanId, stage: scan?.status ?? "missing", pct: 100, done: true, error: scan?.error ?? undefined });
        return;
      }
      off = onProgress(scanId, send);
      const last = lastProgress(scanId);
      if (last) send(last);
      req.signal.addEventListener("abort", () => off());
    },
    cancel() {
      off();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}
