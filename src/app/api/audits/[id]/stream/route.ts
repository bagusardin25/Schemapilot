import type { AuditStreamEvent } from "@/lib/audit-events";
import { apiError } from "@/server/http";
import { getRun } from "@/server/orchestrator/registry";
import { completedEvent } from "@/server/orchestrator/report";
import { SSE_HEADERS, runEventStream, sseFrame } from "@/server/sse";
import { reportStore } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const ID = /^[A-Za-z0-9_-]{6,64}$/;

/** Sequence number given to the synthetic terminal event of a run that already left memory. */
const STORED_SEQ = 1_000_000_000;

/**
 * GET /api/audits/[id]/stream — follows an audit started with the plain (202) form of
 * POST /api/audits. Every event carries `id: <seq>`, so a reconnecting EventSource resumes
 * after its Last-Event-ID (or `?after=<seq>`) without gaps or duplicates. The stream ends after
 * `audit_completed` / `audit_error`; reconnecting after that gets HTTP 204, which tells
 * EventSource to stop retrying.
 *
 * The run lives in this server process's memory, so this only works where every request
 * reaches the same process (a single long-running server). On serverless hosts use the
 * stream form of POST /api/audits instead.
 */
export async function GET(req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!ID.test(id)) return apiError(404, "not_found", "No live audit with this id.");
  const resumeFrom = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("after");
  const afterSeq = Math.max(0, Number.parseInt(resumeFrom ?? "0", 10) || 0);

  const run = getRun(id);
  if (!run) {
    const report = reportStore().get(id);
    if (!report) return apiError(404, "not_found", "No live audit with this id.");
    if (afterSeq >= STORED_SEQ) return new Response(null, { status: 204 });
    // The run left memory (restart or retention window): end the stream with the stored outcome.
    const done = { ...completedEvent(report), seq: STORED_SEQ, ts: Math.round(report.totalDurationMs) } as AuditStreamEvent;
    return new Response(`retry: 3000\n\n${sseFrame(done)}`, { headers: SSE_HEADERS });
  }
  if (run.finished && afterSeq >= run.lastSeq) return new Response(null, { status: 204 });

  return new Response(runEventStream(run, { afterSeq, signal: req.signal, prelude: `retry: 3000\n\n` }), { headers: SSE_HEADERS });
}
