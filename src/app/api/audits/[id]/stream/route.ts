import type { AuditStreamEvent } from "@/lib/audit-events";
import { apiError } from "@/server/http";
import { getRun } from "@/server/orchestrator/registry";
import { completedEvent } from "@/server/orchestrator/report";
import { reportStore } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const HEARTBEAT_MS = 15_000;
/** Sequence number given to the synthetic terminal event of a run that already left memory. */
const STORED_SEQ = 1_000_000_000;

const enc = new TextEncoder();
const frame = (e: AuditStreamEvent) => enc.encode(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
const isTerminal = (e: AuditStreamEvent) => e.type === "audit_completed" || e.type === "audit_error";

// no-transform keeps the server's gzip from buffering the stream; X-Accel-Buffering does the same for nginx.
const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-store, no-transform",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/**
 * GET /api/audits/[id]/stream — Server-Sent Events. Every event carries `id: <seq>`, so a
 * reconnecting EventSource resumes after its Last-Event-ID (or `?after=<seq>`) without gaps or
 * duplicates. The stream ends after `audit_completed` / `audit_error`; reconnecting after that
 * gets HTTP 204, which tells EventSource to stop retrying.
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const resumeFrom = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("after");
  const afterSeq = Math.max(0, Number.parseInt(resumeFrom ?? "0", 10) || 0);

  const run = getRun(id);
  if (!run) {
    const report = reportStore().get(id);
    if (!report) return apiError(404, "not_found", "No live audit with this id.");
    if (afterSeq >= STORED_SEQ) return new Response(null, { status: 204 });
    // The run left memory (restart or retention window): end the stream with the stored outcome.
    const done = { ...completedEvent(report), seq: STORED_SEQ, ts: Math.round(report.totalDurationMs) } as AuditStreamEvent;
    return new Response(`retry: 3000\n\nid: ${done.seq}\ndata: ${JSON.stringify(done)}\n\n`, { headers: SSE_HEADERS });
  }
  if (run.finished && afterSeq >= run.lastSeq) return new Response(null, { status: 204 });

  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let terminal = false;
      let unsubscribe: (() => void) | null = null;

      const write = (chunk: Uint8Array) => {
        if (closed) return;
        try {
          controller.enqueue(chunk);
        } catch {
          close();
        }
      };
      const heartbeat = setInterval(() => write(enc.encode(`: keep-alive\n\n`)), HEARTBEAT_MS);
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe?.();
        req.signal.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // already closed by the consumer
        }
      };
      cleanup = close;

      write(enc.encode(`retry: 3000\n\n`));
      // Replays the log after `afterSeq` synchronously, then delivers live events.
      unsubscribe = run.subscribe(afterSeq, (e) => {
        write(frame(e));
        if (isTerminal(e)) {
          terminal = true;
          if (unsubscribe) close();
        }
      });
      if (terminal || run.finished) close();
      else req.signal.addEventListener("abort", close);
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
