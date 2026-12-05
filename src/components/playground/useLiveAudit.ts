"use client";

import { useCallback, useEffect, useReducer, useRef } from "react";
import { eventToTraceEntry, type AuditStreamEvent } from "@/lib/audit-events";
import { saveLocalReport } from "@/lib/local-reports";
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
 * Client side of the audit protocol: POST /api/audits in its stream form and fold every
 * Server-Sent Event of the response body into the state the playground renders. The audit
 * lives exactly as long as that one request (which is what makes it work on serverless
 * hosts): aborting the fetch stops it on the server, and the final event carries the full
 * report, which is also kept in this browser (see local-reports).
 */

export interface AuditInput {
  presetId?: string;
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  prUrl?: string;
  /** Gate 3 write budget for this audit (percent); the server's default when absent. */
  writeBudgetPct?: number;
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
  | { type: "lost"; message: string; phase?: "error" | "cancelled" };

const ACTIVE: AuditPhase[] = ["starting", "queued", "running"];

function applyEvent(state: LiveAuditState, e: AuditStreamEvent): LiveAuditState {
  if (e.seq <= state.lastSeq) return state; // never applied twice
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
        // On retries keep the previous iteration's red Rejected gate(s) visible while the
        // optimizer works; verifying switches them to Checking when the new patch is tested.
        if (state.iteration === 0) s.gates = IDLE_GATES;
      }
      if (e.stage === "verifying") s.gates = RUNNING_GATES;
      break;
    case "agent_status":
      s.agents = { ...state.agents, [e.agent]: e.status };
      break;
    case "gate_verdict":
      s.iteration = e.iteration;
      s.gates = { ...s.gates, [e.gate]: e.passed ? "passed" : "rejected" };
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
      if (s.rejectionBanner) {
        const suffix =
          e.status === "verified"
            ? `Resolved in iteration ${s.iteration}/${s.maxIterations}.`
            : `Stopped after ${s.iteration}/${s.maxIterations} iterations (partial proof).`;
        s.rejectionBanner = s.rejectionBanner.replace(/Feeding the diagnostics back to OptimizerAgent…$/, suffix);
      }
      break;
    case "audit_error":
      s.phase = e.message.startsWith("Audit stopped") ? "cancelled" : "error";
      s.stage = "error";
      s.error = e.message;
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
    case "lost":
      return { ...state, phase: action.phase ?? "error", stage: "error", error: action.message };
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** One Server-Sent Events frame: `event:` name (default "message") and its joined `data:` lines. */
function parseFrame(text: string): { event: string; data: string } | null {
  let event = "message";
  const data: string[] = [];
  for (const line of text.split("\n")) {
    if (!line || line.startsWith(":")) continue; // comment (keep-alive)
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
  }
  return data.length ? { event, data: data.join("\n") } : null;
}

export function useLiveAudit() {
  const [state, dispatch] = useReducer(reducer, undefined, idleState);
  const abortRef = useRef<AbortController | null>(null);
  const tickRef = useRef<number | null>(null);
  const auditIdRef = useRef<string | null>(null);
  const mountedRef = useRef(false);
  // Bumped on every start/cancel/reset so late events of an abandoned run are ignored.
  const generationRef = useRef(0);

  const stopStream = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (tickRef.current !== null) window.clearInterval(tickRef.current);
    tickRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Deferred: React's development double-mount runs this cleanup and remounts at once,
      // which must not abort an audit that an entry point (?autorun=1) just started.
      window.setTimeout(() => {
        if (!mountedRef.current) stopStream();
      }, 0);
    };
  }, [stopStream]);

  const acceptReport = useCallback((report: AuditReport) => {
    dispatch({ type: "report", report });
    saveLocalReport(report);
  }, []);

  /** Fallback when the final event came without the report: ask the API for it. */
  const loadFinalState = useCallback(
    async (id: string, generation: number) => {
      const res = await fetch(`/api/audits/${encodeURIComponent(id)}`, { cache: "no-store" }).catch(() => null);
      if (generation !== generationRef.current) return;
      const body = res?.ok ? await readJson(res) : null;
      if (generation !== generationRef.current) return;
      if (body?.report) acceptReport(body.report as AuditReport);
      else dispatch({ type: "lost", message: "The audit finished, but its report could not be loaded. Run it again." });
    },
    [acceptReport]
  );

  const start = useCallback(
    async (input: AuditInput, byokKey?: string, byokProvider?: string): Promise<string | null> => {
      stopStream();
      const generation = ++generationRef.current;
      const live = () => generation === generationRef.current;
      auditIdRef.current = null;
      dispatch({ type: "starting" });

      const ctrl = new AbortController();
      abortRef.current = ctrl;
      let res: Response;
      try {
        res = await fetch("/api/audits", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            // The provider is named explicitly: OpenAI and DeepSeek keys share the "sk-" prefix.
            ...(byokKey ? { "x-byok-key": byokKey, ...(byokProvider ? { "x-byok-provider": byokProvider } : {}) } : {}),
          },
          body: JSON.stringify(input),
          signal: ctrl.signal,
          cache: "no-store",
        });
      } catch {
        if (live() && !ctrl.signal.aborted) {
          dispatch({ type: "problem", problem: { status: 0, code: "network", message: "Could not reach the SchemaPilot server. Check your connection and try again." } });
        }
        return null;
      }
      if (!live()) {
        ctrl.abort();
        return null;
      }
      if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        const body = await readJson(res);
        if (!live()) return null;
        const err = (body?.error ?? {}) as Partial<ApiProblem>;
        dispatch({
          type: "problem",
          problem: { ...err, status: res.status, code: err.code ?? "http_error", message: err.message ?? `The server answered HTTP ${res.status}.` },
        });
        return null;
      }

      const t0 = performance.now();
      tickRef.current = window.setInterval(() => dispatch({ type: "tick", elapsedMs: performance.now() - t0 }), 250);

      let ended = false;
      const handleFrame = (text: string) => {
        const frame = parseFrame(text);
        if (!frame) return;
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          return;
        }
        if (frame.event === "accepted") {
          auditIdRef.current = String(data.auditId);
          dispatch({ type: "accepted", auditId: auditIdRef.current, queued: data.status === "queued", queuePosition: Number(data.queuePosition ?? 0) });
          return;
        }
        if (frame.event !== "message") return;
        const event = data as unknown as AuditStreamEvent;
        dispatch({ type: "event", event });
        if (event.type === "audit_completed") {
          ended = true;
          if (event.report) acceptReport(event.report);
          else void loadFinalState(event.auditId, generation);
        } else if (event.type === "audit_error") {
          ended = true;
        }
      };

      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done || !live()) break;
          buffer += value.replace(/\r/g, "");
          let cut: number;
          while ((cut = buffer.indexOf("\n\n")) >= 0) {
            const text = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            handleFrame(text);
          }
        }
      } catch {
        // aborted by cancel/reset/unmount, or the connection dropped (handled below)
      } finally {
        reader.releaseLock();
        if (live()) stopStream();
      }
      if (live() && !ended) {
        dispatch({ type: "lost", message: "The connection to the audit dropped before it finished, so the server stopped it. Run it again." });
      }
      return auditIdRef.current;
    },
    [acceptReport, loadFinalState, stopStream]
  );

  /** Closing the request is the cancellation: the server stops the audit when its client leaves. */
  const cancel = useCallback(async () => {
    const started = auditIdRef.current !== null;
    generationRef.current++;
    stopStream();
    dispatch({
      type: "lost",
      message: started ? "Audit stopped: cancelled by the user." : "Audit stopped before it started.",
      phase: "cancelled",
    });
  }, [stopStream]);

  const reset = useCallback(() => {
    generationRef.current++;
    auditIdRef.current = null;
    stopStream();
    dispatch({ type: "reset" });
  }, [stopStream]);

  return { state, start, cancel, reset };
}
