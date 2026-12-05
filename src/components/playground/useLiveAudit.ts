"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import { eventToTraceEntry, type AuditStreamEvent } from "@/lib/audit-events";
import type {
  AgentId,
  AgentStatus,
  AuditReport,
  AuditStage,
  GateId,
  GateStatus,
  TraceLogEntry,
} from "@/lib/types";

/**
 * Client side of the audit protocol: POST /api/audits, then follow
 * /api/audits/[id]/stream with EventSource (which resumes after a dropped connection
 * using Last-Event-ID) and fold every event into the state the playground renders.
 */

export interface AuditInput {
  presetId?: string;
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  prUrl?: string;
}

export type SqlField = "schemaSql" | "migrationSql" | "workloadSql";

/** A request the API refused before any audit started. */
export interface ApiProblem {
  status: number;
  code: string;
  message: string;
  field?: SqlField;
  line?: number | null;
  column?: number | null;
  retryAfterSec?: number;
  byokAvailable?: boolean;
}

export type AuditPhase = "idle" | "starting" | "queued" | "running" | "completed" | "error" | "cancelled";

export interface LiveAuditState {
  phase: AuditPhase;
  auditId: string | null;
  stage: AuditStage;
  agents: Record<AgentId, AgentStatus>;
  gates: Record<GateId, GateStatus>;
  iteration: number;
  maxIterations: number;
  rowsSeeded: number;
  activeModel: string;
  totalTokens: number;
  elapsedMs: number;
  rejectionBanner: string | null;
  traceLogs: TraceLogEntry[];
  queuePosition: number;
  mode: "llm" | "deterministic" | null;
  report: AuditReport | null;
  problem: ApiProblem | null;
  error: string | null;
  cancelling: boolean;
  reconnecting: boolean;
  lastSeq: number;
}

const IDLE_AGENTS: Record<AgentId, AgentStatus> = {
  profiler: "idle",
  seeder: "idle",
  lock_auditor: "idle",
  optimizer: "idle",
  synthesizer: "idle",
};

const IDLE_GATES: Record<GateId, GateStatus> = {
  lock_safety: "idle",
  semantic_equivalence: "idle",
  workload_benchmark: "idle",
};

const RUNNING_GATES: Record<GateId, GateStatus> = {
  lock_safety: "running",
  semantic_equivalence: "running",
  workload_benchmark: "running",
};

const GATE_SHORT: Record<GateId, string> = {
  lock_safety: "Gate 1",
  semantic_equivalence: "Gate 2",
  workload_benchmark: "Gate 3",
};

function idleState(): LiveAuditState {
  return {
    phase: "idle",
    auditId: null,
    stage: "idle",
    agents: IDLE_AGENTS,
    gates: IDLE_GATES,
    iteration: 0,
    maxIterations: 3,
    rowsSeeded: 0,
    activeModel: "—",
    totalTokens: 0,
    elapsedMs: 0,
    rejectionBanner: null,
    traceLogs: [],
    queuePosition: 0,
    mode: null,
    report: null,
    problem: null,
    error: null,
    cancelling: false,
    reconnecting: false,
    lastSeq: 0,
  };
}

const firstSentence = (text: string) => {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > 180 ? `${line.slice(0, 177)}…` : line;
};

type Action =
  | { type: "reset" }
  | { type: "starting" }
  | { type: "problem"; problem: ApiProblem }
  | { type: "accepted"; auditId: string; queued: boolean; queuePosition: number }
  | { type: "event"; event: AuditStreamEvent }
  | { type: "report"; report: AuditReport }
  | { type: "tick"; elapsedMs: number }
  | { type: "connection"; reconnecting: boolean }
  | { type: "cancelling" }
  | { type: "lost"; message: string; phase?: "error" | "cancelled" };

const ACTIVE: AuditPhase[] = ["starting", "queued", "running"];

function applyEvent(state: LiveAuditState, e: AuditStreamEvent): LiveAuditState {
  if (e.seq <= state.lastSeq) return state; // replayed after a reconnect
  const s: LiveAuditState = { ...state, lastSeq: e.seq, elapsedMs: Math.max(state.elapsedMs, e.ts) };
  const entry = eventToTraceEntry(e, state.stage);
  if (entry) s.traceLogs = [...state.traceLogs, entry];

  switch (e.type) {
    case "audit_started":
      s.phase = "running";
      s.mode = e.mode;
      s.maxIterations = e.maxIterations;
      s.queuePosition = 0;
      if (e.mode === "deterministic") s.activeModel = "deterministic-engine";
      break;
    case "queued":
      s.phase = "queued";
      s.queuePosition = e.position;
      break;
    case "stage_changed":
      s.phase = "running";
      s.stage = e.stage;
      if (e.stage === "optimizing") {
        s.iteration = state.iteration + 1;
        s.gates = IDLE_GATES;
      }
      if (e.stage === "verifying") s.gates = RUNNING_GATES;
      break;
    case "agent_status":
      s.agents = { ...state.agents, [e.agent]: e.status };
      break;
    case "gate_verdict":
      s.iteration = e.iteration;
      s.gates = { ...s.gates, [e.gate]: e.passed ? "passed" : "rejected" };
      if (e.passed && e.gate === "workload_benchmark" && Object.values(s.gates).every((g) => g === "passed")) s.rejectionBanner = null;
      break;
    case "retry_triggered":
      s.rejectionBanner = `Iteration ${e.iteration}/${state.maxIterations} rejected by ${e.failedGates.map((g) => GATE_SHORT[g]).join(" & ")} — ${firstSentence(e.feedbackToOptimizer)} Feeding the diagnostics back to OptimizerAgent…`;
      break;
    case "telemetry":
      if (e.rowsSeeded !== undefined) s.rowsSeeded = e.rowsSeeded;
      if (e.activeModel) s.activeModel = e.activeModel;
      if (e.totalTokens !== undefined) s.totalTokens = e.totalTokens;
      if (e.iteration !== undefined) s.iteration = e.iteration;
      break;
    case "audit_completed":
      s.phase = "completed";
      s.stage = "completed";
      s.cancelling = false;
      s.rejectionBanner = null;
      break;
    case "audit_error":
      s.phase = e.message.startsWith("Audit stopped") ? "cancelled" : "error";
      s.stage = "error";
      s.error = e.message;
      s.cancelling = false;
      break;
  }
  return s;
}

function reducer(state: LiveAuditState, action: Action): LiveAuditState {
  switch (action.type) {
    case "reset":
      return idleState();
    case "starting":
      return { ...idleState(), phase: "starting", stage: "profiling", agents: { ...IDLE_AGENTS, profiler: "running" }, activeModel: "…" };
    case "problem":
      return { ...idleState(), problem: action.problem };
    case "accepted":
      return { ...state, auditId: action.auditId, phase: action.queued ? "queued" : "running", queuePosition: action.queuePosition };
    case "event":
      return applyEvent(state, action.event);
    case "report":
      return { ...state, report: action.report, elapsedMs: Math.round(action.report.totalDurationMs) };
    case "tick":
      return ACTIVE.includes(state.phase) ? { ...state, elapsedMs: Math.max(state.elapsedMs, action.elapsedMs) } : state;
    case "connection":
      return state.reconnecting === action.reconnecting ? state : { ...state, reconnecting: action.reconnecting };
    case "cancelling":
      return ACTIVE.includes(state.phase) ? { ...state, cancelling: true } : state;
    case "lost":
      return { ...state, phase: action.phase ?? "error", stage: "error", error: action.message, reconnecting: false, cancelling: false };
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function useLiveAudit() {
  const [state, dispatch] = useReducer(reducer, undefined, idleState);
  const esRef = useRef<EventSource | null>(null);
  const tickRef = useRef<number | null>(null);
  const auditIdRef = useRef<string | null>(null);
  // Bumped on every start/reset so late responses of an abandoned run are ignored.
  const generationRef = useRef(0);

  const stopStream = useCallback(() => {
    esRef.current?.close();
    esRef.current = null;
    if (tickRef.current !== null) window.clearInterval(tickRef.current);
    tickRef.current = null;
  }, []);

  useEffect(() => stopStream, [stopStream]);

  const loadFinalState = useCallback(async (id: string, generation: number) => {
    const res = await fetch(`/api/audits/${encodeURIComponent(id)}`, { cache: "no-store" }).catch(() => null);
    if (generation !== generationRef.current) return;
    const body = res?.ok ? await readJson(res) : null;
    if (generation !== generationRef.current) return;
    if (body?.report) dispatch({ type: "report", report: body.report as AuditReport });
    else if (!res || res.status === 404) dispatch({ type: "lost", message: "The audit is no longer available on the server (it may have restarted). Run it again." });
    else if (typeof body?.error === "string") dispatch({ type: "lost", message: body.error });
  }, []);

  const start = useCallback(
    async (input: AuditInput, byokKey?: string): Promise<string | null> => {
      stopStream();
      const generation = ++generationRef.current;
      auditIdRef.current = null;
      dispatch({ type: "starting" });

      let res: Response;
      try {
        res = await fetch("/api/audits", {
          method: "POST",
          headers: { "content-type": "application/json", ...(byokKey ? { "x-byok-key": byokKey } : {}) },
          body: JSON.stringify(input),
        });
      } catch {
        if (generation === generationRef.current) {
          dispatch({ type: "problem", problem: { status: 0, code: "network", message: "Could not reach the SchemaPilot server. Check your connection and try again." } });
        }
        return null;
      }
      const body = await readJson(res);
      if (generation !== generationRef.current) {
        // Abandoned while the request was in flight: stop the audit the server just queued.
        if (res.ok && body?.auditId) void fetch(`/api/audits/${encodeURIComponent(String(body.auditId))}`, { method: "DELETE" }).catch(() => null);
        return null;
      }
      if (!res.ok || !body) {
        const err = (body?.error ?? {}) as Partial<ApiProblem>;
        dispatch({
          type: "problem",
          problem: { ...err, status: res.status, code: err.code ?? "http_error", message: err.message ?? `The server answered HTTP ${res.status}.` },
        });
        return null;
      }

      const id = String(body.auditId);
      auditIdRef.current = id;
      dispatch({ type: "accepted", auditId: id, queued: body.status === "queued", queuePosition: Number(body.queuePosition ?? 0) });

      const t0 = performance.now();
      tickRef.current = window.setInterval(() => dispatch({ type: "tick", elapsedMs: performance.now() - t0 }), 250);

      const es = new EventSource(String(body.streamUrl));
      esRef.current = es;
      es.onopen = () => dispatch({ type: "connection", reconnecting: false });
      es.onmessage = (m) => {
        if (generation !== generationRef.current) return;
        let event: AuditStreamEvent;
        try {
          event = JSON.parse(m.data) as AuditStreamEvent;
        } catch {
          return;
        }
        dispatch({ type: "event", event });
        if (event.type === "audit_completed" || event.type === "audit_error") {
          stopStream();
          if (event.type === "audit_completed") void loadFinalState(id, generation);
        }
      };
      es.onerror = () => {
        if (generation !== generationRef.current) return;
        if (es.readyState === EventSource.CLOSED) {
          // The server refused the stream (e.g. 404 after a restart): ask the API what happened.
          stopStream();
          void loadFinalState(id, generation);
        } else {
          dispatch({ type: "connection", reconnecting: true });
        }
      };
      return id;
    },
    [loadFinalState, stopStream]
  );

  const cancel = useCallback(async () => {
    const id = auditIdRef.current;
    if (!id) {
      // Still waiting for POST /api/audits: abandon it.
      generationRef.current++;
      stopStream();
      dispatch({ type: "lost", message: "Audit stopped before it started.", phase: "cancelled" });
      return;
    }
    dispatch({ type: "cancelling" });
    await fetch(`/api/audits/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
  }, [stopStream]);

  const reset = useCallback(() => {
    generationRef.current++;
    auditIdRef.current = null;
    stopStream();
    dispatch({ type: "reset" });
  }, [stopStream]);

  return { state, start, cancel, reset };
}
