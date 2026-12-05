import { apiError } from "@/server/http";
import { cancelAudit } from "@/server/orchestrator/pipeline";
import { getRun, registry } from "@/server/orchestrator/registry";
import { reportStore } from "@/server/store";

export const runtime = "nodejs";

type Ctx = { params: Promise<{ id: string }> };

const ID = /^[A-Za-z0-9_-]{6,64}$/;
const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/audits/[id] — live state of a run, or the saved report of a finished one
 * (the permalink /reports/[id] reads the same store).
 */
export async function GET(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  if (!ID.test(id)) return apiError(404, "not_found", "No audit with this id.");

  const run = getRun(id);
  if (run) {
    return Response.json(
      {
        id,
        status: run.status,
        stage: run.stage,
        title: run.title,
        createdAt: run.createdAt,
        lastSeq: run.lastSeq,
        error: run.error,
        report: run.report,
      },
      { headers: NO_STORE }
    );
  }

  const report = reportStore().get(id);
  if (report) {
    return Response.json(
      { id, status: "completed", stage: "completed", title: report.title, createdAt: report.createdAt, lastSeq: null, error: null, report },
      { headers: NO_STORE }
    );
  }
  return apiError(404, "not_found", "No audit or saved report with this id.");
}

/** DELETE /api/audits/[id] — cancels a queued or running audit. */
export async function DELETE(_req: Request, ctx: Ctx) {
  const { id } = await ctx.params;
  const run = ID.test(id) ? getRun(id) : undefined;
  if (!run) return apiError(404, "not_found", "No live audit with this id.");
  if (run.finished) return apiError(409, "already_finished", `This audit already ended (${run.status}).`, { status: run.status });

  if (registry().queue.drop(run)) {
    // Never started: nothing else will emit its terminal event.
    run.error = "cancelled before it started";
    run.emit({ type: "audit_error", message: "Audit cancelled before it started.", recoverable: true });
    run.finish("cancelled");
    return Response.json({ id, status: "cancelled" }, { headers: NO_STORE });
  }
  cancelAudit(run);
  return Response.json({ id, status: "cancelling" }, { status: 202, headers: NO_STORE });
}
