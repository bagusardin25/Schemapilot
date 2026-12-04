"use client";

import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  CheckCircle2,
  ChevronDown,
  Cpu,
  Database,
  Fingerprint,
  Gauge,
  Loader2,
  Lock,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  XCircle,
} from "lucide-react";
import type {
  AgentId,
  AgentStatus,
  AuditStage,
  GateId,
  GateStatus,
  TraceLogEntry,
} from "@/lib/types";
import { cn, formatNum } from "@/lib/utils";

interface AgentPipelineDAGProps {
  stage: AuditStage;
  agentStatuses: Record<AgentId, AgentStatus>;
  gateStatuses: Record<GateId, GateStatus>;
  iteration: number;
  maxIterations: number;
  rowsSeeded: number;
  activeModel: string;
  elapsedMs: number;
  totalTokens: number;
  rejectionBanner: string | null;
  traceLogs: TraceLogEntry[];
}

const AGENTS: { id: AgentId; label: string; short: string; role: string }[] = [
  { id: "profiler", label: "Profiler", short: "01", role: "DDL & Workload" },
  { id: "seeder", label: "Seeder", short: "02", role: "50k Rows" },
  { id: "lock_auditor", label: "Lock Audit", short: "03", role: "AST Rules" },
  { id: "optimizer", label: "Optimizer", short: "04", role: "Patch Author" },
  { id: "synthesizer", label: "Synthesizer", short: "05", role: "PR Proof" },
];

const GATES: { id: GateId; label: string; sub: string; icon: typeof Lock }[] = [
  { id: "lock_safety", label: "Gate 1 · Lock & Rollback", sub: "Zero-Downtime AST", icon: Lock },
  { id: "semantic_equivalence", label: "Gate 2 · SHA-256 Match", sub: "0% Semantic Drift", icon: Fingerprint },
  { id: "workload_benchmark", label: "Gate 3 · EXPLAIN Plan", sub: "Read vs Write Budget", icon: Gauge },
];

const STAGE_LABEL: Record<AuditStage, string> = {
  idle: "Idle",
  profiling: "Profiling",
  seeding: "Seeding",
  baseline: "Baseline",
  lock_audit: "Lock audit",
  optimizing: "Optimizing",
  verifying: "Verifying",
  synthesizing: "Synthesizing",
  completed: "Completed",
  error: "Error",
};

const AGENT_SURFACE: Record<AgentStatus, string> = {
  running: "tinted tone-violet border-brand-bright dark:shadow-[0_0_24px_rgba(85,34,223,0.35)]",
  retrying: "tinted tone-amber border-amber dark:shadow-[0_0_20px_rgba(244,166,11,0.3)]",
  passed: "tinted tone-ok",
  error: "tinted tone-bad",
  idle: "border border-line bg-surface-2",
};

const AGENT_STATUS_TEXT: Record<AgentStatus, string> = {
  running: "running",
  retrying: "retrying",
  passed: "passed",
  error: "failed",
  idle: "waiting",
};

const GATE_SURFACE: Record<GateStatus, string> = {
  passed: "tinted tone-ok",
  rejected: "tinted tone-bad dark:shadow-[0_0_20px_rgba(239,68,68,0.22)]",
  running: "tinted tone-amber",
  idle: "tone-neutral border border-line bg-surface-2",
};

const GATE_VERDICT: Record<GateStatus, string> = {
  passed: "PASS",
  rejected: "REJECTED",
  running: "VERIFY",
  idle: "WAIT",
};

const TRACE_SURFACE: Record<TraceLogEntry["status"], string> = {
  rejected: "tinted tone-bad",
  retry: "tinted tone-amber",
  fallback: "tinted tone-amber",
  ok: "tinted tone-ok",
  info: "border border-line bg-fg/[0.02]",
};

const CHIP_CLASS =
  "inline-flex items-center gap-1.5 rounded-full border border-line bg-fg/[0.04] px-2.5 py-1 text-fg-muted";

export function AgentPipelineDAG({
  stage,
  agentStatuses,
  gateStatuses,
  iteration,
  maxIterations,
  rowsSeeded,
  activeModel,
  elapsedMs,
  totalTokens,
  rejectionBanner,
  traceLogs,
}: AgentPipelineDAGProps) {
  const [traceExpanded, setTraceExpanded] = useState(true);
  const logRef = useRef<HTMLDivElement>(null);
  const wasLiveRef = useRef(false);

  const live = stage !== "idle" && stage !== "completed" && stage !== "error";

  // Follow the newest event during a live run (including the final "complete" entry).
  useEffect(() => {
    const el = logRef.current;
    if (el && (live || wasLiveRef.current)) {
      el.scrollTop = el.scrollHeight;
    }
    wasLiveRef.current = live;
  }, [traceLogs.length, live, traceExpanded]);

  return (
    <section aria-labelledby="pipeline-heading" className="panel p-4 sm:p-5">
      {/* Top Telemetry Strip */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand/15 text-violet ring-1 ring-brand/40">
            <Cpu className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 id="pipeline-heading" className="font-display text-sm font-bold tracking-tight text-fg">
              Live Multi-Agent Orchestrator &amp; Proof Gates
            </h2>
            <p className="font-mono-code text-xs text-fg-subtle">
              Stage:{" "}
              <span className="font-semibold uppercase text-violet">{STAGE_LABEL[stage]}</span>
              {" · "}Model: <span className="text-amber">{activeModel}</span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono-code text-xs">
          <span className={CHIP_CLASS}>
            <Database className="h-3 w-3 text-violet" aria-hidden="true" />
            {rowsSeeded > 0 ? `${formatNum(rowsSeeded)} rows` : "Standby"}
          </span>
          <span
            className={cn(
              iteration > 1 ? "tinted tone-amber tone-text rounded-full px-2.5 py-1" : CHIP_CLASS
            )}
          >
            Iter {iteration}/{maxIterations}
          </span>
          <span className={CHIP_CLASS}>{(elapsedMs / 1000).toFixed(2)}s</span>
          {totalTokens > 0 && (
            <span className={cn(CHIP_CLASS, "hidden sm:inline-flex")}>
              {formatNum(totalTokens)} tok
            </span>
          )}
        </div>
      </div>

      {/* 5-Agent Node Pipeline */}
      <ol aria-label="Agents" className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        {AGENTS.map((agent) => {
          const st = agentStatuses[agent.id];
          return (
            <motion.li
              key={agent.id}
              animate={st === "running" ? { scale: [1, 1.025, 1] } : { scale: 1 }}
              transition={{ duration: 1.2, repeat: st === "running" ? Infinity : 0 }}
              className={cn(
                "relative rounded-xl p-2.5 transition-colors duration-300",
                AGENT_SURFACE[st]
              )}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono-code text-[11px] font-bold text-violet">
                  {agent.short}
                </span>
                {st === "running" && (
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin text-violet motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {st === "retrying" && (
                  <RotateCcw
                    className="h-3.5 w-3.5 animate-spin text-amber motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {st === "passed" && (
                  <CheckCircle2 className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                )}
                {st === "error" && <XCircle className="h-3.5 w-3.5 text-bad" aria-hidden="true" />}
                {st === "idle" && (
                  <span aria-hidden="true" className="h-2 w-2 rounded-full bg-fg/25" />
                )}
              </div>
              <div className="mt-1.5 text-xs font-bold text-fg">
                {agent.label}
                <span className="sr-only">: {AGENT_STATUS_TEXT[st]}</span>
              </div>
              <div className="font-mono-code text-[11px] text-fg-muted">{agent.role}</div>
            </motion.li>
          );
        })}
      </ol>

      {/* 3 Deterministic Verification Gate Badges */}
      <ul aria-label="Verification gates" className="mt-3 grid gap-2.5 sm:grid-cols-3">
        {GATES.map((gate) => {
          const Icon = gate.icon;
          const gs = gateStatuses[gate.id];
          return (
            <li
              key={gate.id}
              className={cn(
                "flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 transition-colors duration-300",
                GATE_SURFACE[gs]
              )}
            >
              <div className="tone-text flex min-w-0 items-center gap-2.5">
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <div className="min-w-0">
                  <div className="text-xs font-bold leading-tight">{gate.label}</div>
                  <div className="font-mono-code text-[11px] text-fg-muted">{gate.sub}</div>
                </div>
              </div>

              <span className="tone-text shrink-0 rounded-full px-2 py-0.5 font-mono-code text-[11px] font-bold uppercase [background:color-mix(in_oklab,var(--tone)_20%,transparent)]">
                {GATE_VERDICT[gs]}
              </span>
            </li>
          );
        })}
      </ul>

      {/* Live Self-Correction Banner when a Gate Rejects Iteration 1 */}
      <AnimatePresence>
        {rejectionBanner && (
          <motion.div
            initial={{ opacity: 0, y: -8, height: 0 }}
            animate={{ opacity: 1, y: 0, height: "auto" }}
            exit={{ opacity: 0, y: -8, height: 0 }}
            className="overflow-hidden"
          >
            <div className="tinted tone-amber mt-3 flex items-start gap-2.5 rounded-xl px-3.5 py-2.5 text-xs">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
              <p className="leading-relaxed">
                <span className="tone-text font-mono-code font-bold uppercase">
                  Closed-Loop Self-Correction Triggered:
                </span>{" "}
                <span className="text-fg">{rejectionBanner}</span>
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Expandable Live SSE Tool Trace Log */}
      <div className="mt-3.5 overflow-hidden rounded-xl border border-line bg-sunken">
        <button
          type="button"
          onClick={() => setTraceExpanded((v) => !v)}
          aria-expanded={traceExpanded}
          aria-controls="trace-log"
          className="flex min-h-10 w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-fg-muted transition-colors hover:bg-fg/[0.04] hover:text-fg"
        >
          <span className="inline-flex items-center gap-2 font-mono-code text-xs font-semibold">
            <Terminal className="h-3.5 w-3.5 shrink-0 text-violet" aria-hidden="true" />
            SSE Execution &amp; Tool Trace ({traceLogs.length} events)
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "h-4 w-4 shrink-0 text-fg-subtle transition-transform duration-200",
              traceExpanded && "rotate-180"
            )}
          />
        </button>

        {traceExpanded && (
          <div
            id="trace-log"
            ref={logRef}
            role="region"
            aria-label="Execution trace"
            tabIndex={0}
            className="max-h-[230px] space-y-1.5 overflow-y-auto border-t border-line p-3 font-mono-code text-xs"
          >
            {traceLogs.length === 0 ? (
              <div className="flex items-center gap-2 py-2 text-fg-subtle">
                <Sparkles className="h-3.5 w-3.5 shrink-0 text-violet" aria-hidden="true" />
                <span>
                  {live
                    ? "Waiting for the first agent event..."
                    : "Click \"Run Autonomous Audit & Proof\" to stream real-time agent events, PGlite tool calls, and gate verdicts."}
                </span>
              </div>
            ) : (
              traceLogs.map((entry) => (
                <div
                  key={entry.id}
                  className={cn("rounded-lg px-2.5 py-1.5", TRACE_SURFACE[entry.status])}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] text-fg-subtle">[{entry.timestamp}]</span>
                      <span className="font-bold text-violet">{entry.agent}</span>
                      {entry.tool && (
                        <span className="rounded bg-brand/15 px-1.5 py-0.5 text-[11px] text-violet">
                          {entry.tool}
                        </span>
                      )}
                      {entry.status === "rejected" && (
                        <>
                          <XCircle className="h-3 w-3 text-bad" aria-hidden="true" />
                          <span className="sr-only">Rejected</span>
                        </>
                      )}
                    </div>
                    {entry.durationMs !== undefined && (
                      <span className="text-[11px] text-fg-subtle">{entry.durationMs}ms</span>
                    )}
                  </div>
                  <p className="mt-1 leading-relaxed text-fg">{entry.message}</p>
                  {entry.detail && (
                    <p className="mt-0.5 text-[11px] leading-relaxed text-fg-muted">
                      {entry.detail}
                    </p>
                  )}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </section>
  );
}
