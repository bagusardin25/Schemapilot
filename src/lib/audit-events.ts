/**
 * SSE protocol shared by the backend (`/api/audits/[id]/stream`) and the playground UI.
 * Kept free of server-only imports so client components can use it.
 */
import type { AgentId, AgentStatus, AuditReport, AuditStage, GateId, TraceLogEntry } from "./types";

export type PipelineStage = Exclude<AuditStage, "idle" | "completed" | "error">;

export type ToolName =
  | "pglite_exec"
  | "pglite_explain"
  | "ast_lock_scan"
  | "rowset_hash"
  | "schema_introspect"
  | "migration_probe"
  | "rollback_test"
  | "write_benchmark";

export interface AuditSummaryLite {
  speedupMultiplier: number;
  beforeReadMs: number;
  afterReadMs: number;
  writeOverheadPct: number;
  allGatesPassed: boolean;
  iterations: number;
}

export type AuditEventBody =
  | {
      type: "audit_started";
      auditId: string;
      title: string;
      presetId?: string;
      mode: "llm" | "deterministic";
      maxIterations: number;
    }
  | { type: "queued"; position: number }
  | { type: "stage_changed"; stage: PipelineStage }
  | { type: "agent_status"; agent: AgentId; status: AgentStatus }
  | {
      type: "agent_thought";
      agent: string;
      agentId?: AgentId;
      message: string;
      model: string;
      latencyMs?: number;
      tokens?: number;
      detail?: string;
      /** Set when the primary model failed and a fallback (model or deterministic engine) answered. */
      fallback?: boolean;
    }
  | {
      type: "tool_executed";
      agent: string;
      tool: ToolName;
      durationMs: number;
      summary: string;
      ok: boolean;
      detail?: string;
    }
  | {
      type: "gate_verdict";
      iteration: number;
      gate: GateId;
      passed: boolean;
      metrics: Record<string, unknown>;
      reason?: string;
    }
  | { type: "retry_triggered"; iteration: number; failedGates: GateId[]; feedbackToOptimizer: string }
  | {
      type: "telemetry";
      rowsSeeded?: number;
      activeModel?: string;
      totalTokens?: number;
      iteration?: number;
    }
  | {
      type: "audit_completed";
      auditId: string;
      reportUrl: string;
      status: "verified" | "partial";
      summary: AuditSummaryLite;
      /** The full report, attached only by the stream form of POST /api/audits. */
      report?: AuditReport;
    }
  | { type: "audit_error"; message: string; recoverable: boolean };

/** Every streamed event carries a sequence number and its offset from the audit start. */
export type AuditStreamEvent = AuditEventBody & {
  seq: number;
  /** Milliseconds since the audit started. */
  ts: number;
};

export const AGENT_LABELS: Record<AgentId, string> = {
  profiler: "ProfilerAgent",
  seeder: "SeederAgent",
  lock_auditor: "LockAuditorAgent",
  optimizer: "OptimizerAgent",
  synthesizer: "SynthesisAgent",
};

export const GATE_LABELS: Record<GateId, string> = {
  lock_safety: "Gate 1 · Lock & Rollback",
  semantic_equivalence: "Gate 2 · SHA-256 Equivalence",
  workload_benchmark: "Gate 3 · Read/Write Benchmark",
};

/** `mm:ss.cc` offset label used by the trace log. */
export function formatOffset(ms: number): string {
  const totalCs = Math.max(0, Math.round(ms / 10));
  const minutes = Math.floor(totalCs / 6000);
  const seconds = Math.floor((totalCs % 6000) / 100);
  const cs = totalCs % 100;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function stageForTool(tool: ToolName): AuditStage {
  switch (tool) {
    case "schema_introspect":
      return "profiling";
    case "ast_lock_scan":
    case "migration_probe":
      return "lock_audit";
    case "rollback_test":
    case "rowset_hash":
      return "verifying";
    default:
      return "baseline";
  }
}

/**
 * Maps a stream event to a trace-log row (or null for state-only events).
 * `stage` is the pipeline stage that was active when the event was emitted.
 */
export function eventToTraceEntry(e: AuditStreamEvent, stage: AuditStage): TraceLogEntry | null {
  const base = { id: `ev-${e.seq}`, timestamp: formatOffset(e.ts) };
  switch (e.type) {
    case "agent_thought":
      return {
        ...base,
        stage,
        agent: e.agent,
        model: e.model,
        durationMs: e.latencyMs !== undefined ? Math.round(e.latencyMs) : undefined,
        tokens: e.tokens,
        status: e.fallback ? "fallback" : "info",
        message: e.message,
        detail: e.detail,
      };
    case "tool_executed":
      return {
        ...base,
        stage: stage === "idle" ? stageForTool(e.tool) : stage,
        agent: e.agent,
        tool: e.tool,
        durationMs: Math.round(e.durationMs),
        status: e.ok ? "ok" : "rejected",
        message: e.summary,
        detail: e.detail,
      };
    case "gate_verdict":
      return {
        ...base,
        stage: "verifying",
        agent: GATE_LABELS[e.gate],
        status: e.passed ? "ok" : "rejected",
        message: `${e.passed ? "PASS" : "REJECTED"} (Iter ${e.iteration}): ${e.reason ?? ""}`.trim(),
      };
    case "retry_triggered":
      return {
        ...base,
        stage: "verifying",
        agent: "Orchestrator",
        status: "retry",
        message: `Iteration ${e.iteration} rejected by ${e.failedGates.length} gate(s) — feeding diagnostics back to OptimizerAgent.`,
        detail: e.feedbackToOptimizer,
      };
    case "queued":
      return {
        ...base,
        stage,
        agent: "Orchestrator",
        status: "info",
        message: `Sandbox capacity is busy — queued at position ${e.position}.`,
      };
    case "audit_completed":
      return {
        ...base,
        stage: "synthesizing",
        agent: "SynthesisAgent",
        status: e.status === "verified" ? "ok" : "rejected",
        message:
          e.status === "verified"
            ? e.summary.speedupMultiplier > 0
              ? `VERIFIED PASS in ${e.summary.iterations} iteration(s): ${e.summary.speedupMultiplier}x read speedup, write ${e.summary.writeOverheadPct >= 0 ? "+" : ""}${e.summary.writeOverheadPct}%. Report: ${e.reportUrl}`
              : `VERIFIED PASS in ${e.summary.iterations} iteration(s): lock safety, migrated data and rollback verified; no READ query was benchmarked. Report: ${e.reportUrl}`
            : `PARTIAL PROOF after ${e.summary.iterations} iteration(s) — not every gate passed. Report: ${e.reportUrl}`,
      };
    case "audit_error":
      return {
        ...base,
        stage,
        agent: "Orchestrator",
        status: "rejected",
        message: e.message,
      };
    default:
      return null;
  }
}
