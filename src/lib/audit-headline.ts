import type { AuditReport } from "@/lib/types";

/** One headline tile: what was measured, or a dash and the reason nothing was. */
export interface HeadlineFigure {
  label: string;
  value: string;
  note: string;
  /** False when the audit had nothing to measure here (no workload, no READ, patch not applied). */
  measured: boolean;
}

const NOT_MEASURED = "—";

function benchmarkMetrics(report: AuditReport): Record<string, unknown> {
  return report.gates?.find((g) => g.gate === "workload_benchmark")?.metrics ?? {};
}

/** "No workload supplied" for a lock-only audit, else why this kind of query has no figure. */
function absent(report: AuditReport, kind: "READ" | "WRITE"): string {
  return report.queryProofs.length === 0 ? "No workload supplied" : `No ${kind} query in the workload`;
}

/**
 * The read tile. A speedup is only shown when Gate 3 measured one on a query slow enough for
 * the ratio to mean something: a target that was already fast shows its latencies instead, and
 * an audit without a READ query shows a dash, never "0×".
 */
export function readHeadline(report: AuditReport): HeadlineFigure {
  const s = report.summary;
  const reads = report.queryProofs.filter((q) => q.type !== "WRITE");
  if (reads.length === 0) return { label: "Read speedup", value: NOT_MEASURED, note: absent(report, "READ"), measured: false };
  if (!s.speedupMultiplier) return { label: "Read speedup", value: NOT_MEASURED, note: "Target query not measured", measured: false };
  const span = `${s.beforeReadMs} ms → ${s.afterReadMs} ms`;
  const m = benchmarkMetrics(report);
  if (m.alreadyFast === true) {
    const under = typeof m.fastQueryMs === "number" ? `Already under ${m.fastQueryMs} ms` : "Already fast";
    return { label: "Target read", value: `${s.afterReadMs} ms`, note: `${under} · was ${s.beforeReadMs} ms`, measured: true };
  }
  return { label: "Read speedup", value: `${s.speedupMultiplier}×`, note: span, measured: true };
}

/** Shared buffers touched by the target query; signed, since a patch can also touch more. */
export function bufferHeadline(report: AuditReport): HeadlineFigure {
  const read = readHeadline(report);
  if (!read.measured) return { label: "Buffers touched", value: NOT_MEASURED, note: "Not measured", measured: false };
  const pct = report.summary.bufferReductionPct;
  return {
    label: "Buffers touched",
    value: pct >= 0 ? `−${pct}%` : `+${Math.abs(pct)}%`,
    note: "Shared buffer blocks",
    measured: true,
  };
}

/** Per-row write cost against the budget Gate 3 enforced. `ok` colours the note. */
export function writeHeadline(report: AuditReport): HeadlineFigure & { ok: boolean } {
  const pct = report.summary.writeOverheadPct;
  const budget = report.writeBudgetPct;
  if (!report.queryProofs.some((q) => q.type === "WRITE")) {
    return { label: "Write overhead", value: NOT_MEASURED, note: absent(report, "WRITE"), measured: false, ok: false };
  }
  return {
    label: "Write overhead",
    value: `${pct >= 0 ? "+" : "−"}${Math.abs(pct)}%`,
    note: budget === undefined ? "Per-row write cost" : pct <= budget ? `Within the ${budget}% budget` : `Over the ${budget}% budget`,
    measured: true,
    ok: budget === undefined || pct <= budget,
  };
}

/** "21.8x read speedup" or the latencies of an already-fast target; null when nothing was measured. */
export function readPhrase(report: AuditReport): string | null {
  const h = readHeadline(report);
  if (!h.measured) return null;
  return h.label === "Read speedup"
    ? `${report.summary.speedupMultiplier}x read speedup`
    : `target read ${report.summary.beforeReadMs} → ${report.summary.afterReadMs} ms`;
}
