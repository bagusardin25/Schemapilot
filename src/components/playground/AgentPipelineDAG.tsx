"use client";

import React, { useEffect, useRef, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import { Check, ChevronDown, Loader2, RotateCcw, ShieldAlert, X } from "lucide-react";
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

const AGENTS: { id: AgentId; label: string; role: string }[] = [
  { id: "profiler", label: "Profiler", role: "Schema and workload" },
  { id: "seeder", label: "Seeder", role: "Synthetic rows" },
  { id: "lock_auditor", label: "Lock audit", role: "AST lock rules" },
  { id: "optimizer", label: "Optimizer", role: "Writes the patch" },
  { id: "synthesizer", label: "Synthesizer", role: "Proof report" },
];

const GATES: { id: GateId; label: string; sub: string }[] = [
  { id: "lock_safety", label: "Lock and rollback", sub: "Expand, contract and rollback replayed" },
  { id: "semantic_equivalence", label: "SHA-256 match", sub: "Result sets hashed before and after" },
  { id: "workload_benchmark", label: "EXPLAIN benchmark", sub: "Read speedup against the write budget" },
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

/** Progress rail above each agent. */
const AGENT_RAIL: Record<AgentStatus, string> = {
  running: "bg-accent",
  retrying: "bg-amber",
  passed: "bg-ok-solid",
  error: "bg-bad-solid",
  idle: "bg-line-strong",
};

const AGENT_STATUS_TEXT: Record<AgentStatus, string> = {
  running: "running",
  retrying: "retrying",
  passed: "passed",
  error: "failed",
  idle: "waiting",
};

const GATE_TONE: Record<GateStatus, string> = {
  passed: "tone-ok",
  rejected: "tone-bad",
  running: "tone-accent",
  idle: "tone-neutral",
};

const GATE_VERDICT: Record<GateStatus, string> = {
  passed: "Pass",
  rejected: "Rejected",
  running: "Checking",
  idle: "Waiting",
};

/** Left rule of a trace row: only verdicts that need attention are marked. */
const TRACE_RULE: Record<TraceLogEntry["status"], string> = {
  rejected: "border-bad-solid",
  retry: "border-amber",
  fallback: "border-amber",
  ok: "border-transparent",
  info: "border-transparent",
};

function TraceGlyph({ status }: { status: TraceLogEntry["status"] }) {
  if (status === "rejected") {
    return (
      <>
        <X className="h-3.5 w-3.5 text-bad" aria-hidden="true" />
        <span className="sr-only">Rejected</span>
      </>
    );
  }
  if (status === "ok") return <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />;
  if (status === "retry" || status === "fallback") {
    return <RotateCcw className="h-3.5 w-3.5 text-amber" aria-hidden="true" />;
  }
  return <span aria-hidden="true" className="h-1 w-1 rounded-full bg-fg-faint" />;
}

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

  const stageTone = stage === "completed" ? "tone-ok" : stage === "error" ? "tone-bad" : live ? "tone-accent" : "";

  return (
    <section aria-labelledby="pipeline-heading" className="panel overflow-hidden">
      {/* Run header */}
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-3">
          <h2 id="pipeline-heading" className="text-sm font-medium text-fg">
            Audit run
          </h2>
          <span className={cn("badge", stageTone && "tinted", stageTone)}>
            <span aria-hidden="true" className={cn("dot", stageTone, live && "dot-live")} />
            {STAGE_LABEL[stage]}
          </span>
        </div>

        <dl className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-fg-subtle">
          <div className="flex items-center gap-1.5">
            <dt className="sr-only">Rows seeded</dt>
            <dd className="font-mono-code text-fg-muted">
              {rowsSeeded > 0 ? `${formatNum(rowsSeeded)} rows` : "No rows yet"}
            </dd>
          </div>
          <div className="flex items-center gap-1.5">
            <dt>Iteration</dt>
            <dd className={cn("font-mono-code", iteration > 1 ? "text-amber-tint" : "text-fg-muted")}>
              {iteration}/{maxIterations}
            </dd>
          </div>
          <div className="flex items-center gap-1.5">
            <dt className="sr-only">Elapsed</dt>
            <dd className="font-mono-code text-fg-muted">{(elapsedMs / 1000).toFixed(2)} s</dd>
          </div>
          <div className="flex items-center gap-1.5">
            <dt className="sr-only">Model</dt>
            <dd className="font-mono-code text-fg-muted">{activeModel}</dd>
          </div>
          {totalTokens > 0 && (
            <div className="flex items-center gap-1.5">
              <dt className="sr-only">Tokens</dt>
              <dd className="font-mono-code text-fg-muted">{formatNum(totalTokens)} tokens</dd>
            </div>
          )}
        </dl>
      </div>

      {/* Agents */}
      <ol aria-label="Agents" className="grid grid-cols-2 gap-x-3 gap-y-4 px-4 py-4 sm:grid-cols-5 sm:px-5">
        {AGENTS.map((agent, i) => {
          const st = agentStatuses[agent.id];
          return (
            <li key={agent.id} className="min-w-0">
              <span
                aria-hidden="true"
                className={cn(
                  "block h-0.5 rounded-full transition-colors duration-300",
                  AGENT_RAIL[st],
                  st === "running" && "dot-live"
                )}
              />
              <div className="mt-2.5 flex min-h-4 items-center justify-between gap-2">
                <span aria-hidden="true" className="font-mono-code text-[11px] leading-none text-fg-subtle">
                  0{i + 1}
                </span>
                {st === "running" && (
                  <Loader2
                    className="h-3.5 w-3.5 shrink-0 animate-spin text-accent motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {st === "retrying" && (
                  <RotateCcw
                    className="h-3.5 w-3.5 shrink-0 animate-spin text-amber motion-reduce:animate-none"
                    aria-hidden="true"
                  />
                )}
                {st === "passed" && <Check className="h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />}
                {st === "error" && <X className="h-3.5 w-3.5 shrink-0 text-bad" aria-hidden="true" />}
              </div>
              <p className="mt-1 text-[13px] font-medium leading-snug text-fg">
                {agent.label}
                <span className="sr-only">: {AGENT_STATUS_TEXT[st]}</span>
              </p>
              <p className="mt-0.5 text-xs leading-snug text-fg-subtle">{agent.role}</p>
            </li>
          );
        })}
      </ol>

      {/* Deterministic gates */}
      <ul
        aria-label="Verification gates"
        className="grid grid-cols-1 divide-y divide-line border-t border-line sm:grid-cols-3 sm:divide-x sm:divide-y-0"
      >
        {GATES.map((gate, i) => {
          const gs = gateStatuses[gate.id];
          return (
            <li key={gate.id} className="min-w-0 px-4 py-3.5 sm:px-5">
              <div className="flex items-center justify-between gap-3">
                <span className="font-mono-code text-[11px] text-fg-subtle">Gate {i + 1}</span>
                <span className={cn("badge shrink-0", gs !== "idle" && "tinted", GATE_TONE[gs])}>
                  {gs === "passed" && <Check className="h-3 w-3" aria-hidden="true" />}
                  {gs === "rejected" && <X className="h-3 w-3" aria-hidden="true" />}
                  {gs === "running" && (
                    <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  )}
                  {GATE_VERDICT[gs]}
                </span>
              </div>
              <p className="mt-2 text-[13px] font-medium leading-snug text-fg">{gate.label}</p>
              <p className="mt-0.5 text-xs leading-snug text-fg-subtle">{gate.sub}</p>
            </li>
          );
        })}
      </ul>

      {/* Self-correction notice when a gate rejects an iteration */}
      <AnimatePresence>
        {rejectionBanner && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="tinted tone-amber mx-4 mb-4 mt-1 flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-[13px] sm:mx-5">
              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
              <p className="leading-relaxed text-fg">
                <span className="tone-text font-medium">Self-correction triggered.</span> {rejectionBanner}
              </p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Tool trace */}
      <div className="border-t border-line bg-sunken">
        <button
          type="button"
          onClick={() => setTraceExpanded((v) => !v)}
          aria-expanded={traceExpanded}
          aria-controls="trace-log"
          className="flex min-h-10 w-full items-center justify-between gap-3 px-4 py-2 text-left transition-colors hover:bg-fg/[0.03] sm:px-5"
        >
          <span className="inline-flex items-center gap-2 text-xs text-fg-muted">
            <span className="font-medium text-fg">Tool trace</span>
            <span className="font-mono-code text-fg-subtle">{traceLogs.length} events</span>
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
            className="max-h-[248px] overflow-y-auto border-t border-line py-1.5 text-[12.5px]"
          >
            {traceLogs.length === 0 ? (
              <p className="px-4 py-3 text-fg-subtle sm:px-5">
                {live
                  ? "Waiting for the first agent event…"
                  : "Run the audit to stream agent events, sandbox tool calls and gate verdicts here."}
              </p>
            ) : (
              traceLogs.map((entry) => (
                <div
                  key={entry.id}
                  className={cn("border-l-2 px-4 py-1.5 sm:px-5", TRACE_RULE[entry.status])}
                >
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                      <TraceGlyph status={entry.status} />
                    </span>
                    <span className="shrink-0 font-mono-code text-[11px] text-fg-subtle">{entry.timestamp}</span>
                    <span className="min-w-0 truncate font-mono-code text-[11.5px] text-fg-muted">
                      {entry.agent}
                      {entry.tool && <span className="text-fg-subtle"> · {entry.tool}</span>}
                    </span>
                    {entry.model && entry.model !== "deterministic-engine" && (
                      <span className="shrink-0 rounded border border-line bg-surface px-1.5 py-0.5 font-mono-code text-[10.5px] text-fg-subtle">
                        {entry.model}
                        {entry.tokens ? ` · ${formatNum(entry.tokens)} tok` : ""}
                      </span>
                    )}
                    {entry.durationMs !== undefined && (
                      <span className="ml-auto shrink-0 font-mono-code text-[11px] text-fg-subtle">
                        {entry.durationMs} ms
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 pl-6 leading-relaxed text-fg">{entry.message}</p>
                  {entry.detail && (
                    <p className="mt-0.5 pl-6 text-xs leading-relaxed text-fg-muted">{entry.detail}</p>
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
