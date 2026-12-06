import { AGENT_LABELS, type PipelineStage } from "@/lib/audit-events";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AgentId, AgentStatus, AuditReport } from "@/lib/types";
import { runLockAuditor, type LockAudit } from "../agents/lock-auditor";
import { proposeWithAgent, type OptimizerEnv, type OptimizerTurn } from "../agents/optimizer";
import { runProfiler } from "../agents/profiler";
import { runSeeder } from "../agents/seeder";
import { runSynthesizer } from "../agents/synthesizer";
import type { AgentRun } from "../agents/common";
import { config } from "../config";
import { AuditInputError, AuditLab } from "../engine/lab";
import { initialProposal, nextProposal, type OptimizerInputs } from "../engine/optimizer";
import type { ToolEvent } from "../engine/types";
import { createLlmContext, LlmAbortedError, redact, type LlmContext } from "../llm/providers";
import { SandboxClosedError, SandboxTimeoutError } from "../sandbox/client";
import { reportStore } from "../store";
import { buildReport, completedEvent, synthesisFacts, type IterationRun, type ReportContext } from "./report";
import type { AuditRun } from "./run";

export interface AuditRequest {
  presetId?: string;
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  prUrl?: string;
  /** This audit's Gate 3 write budget (percent); the server's budget when absent. */
  writeBudgetPct?: number;
}

class AuditCancelled extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "AuditCancelled";
  }
}

/** Stops a running audit at its next checkpoint (the sandbox is closed immediately). */
export function cancelAudit(run: AuditRun, reason = "cancelled by the user"): void {
  if (!run.abort.signal.aborted) run.abort.abort(new AuditCancelled(reason));
}

const FIELD_LABELS: Record<AuditInputError["field"], string> = {
  schemaSql: "Schema DDL",
  migrationSql: "Proposed migration",
  workloadSql: "Workload queries",
};

const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** The preset the request came from, only when its SQL was not edited. */
export function matchPreset(req: AuditRequest) {
  const p = PRESET_SCENARIOS.find((x) => x.id === req.presetId);
  if (!p) return undefined;
  const same = norm(p.schemaSql) === norm(req.schemaSql) && norm(p.migrationSql) === norm(req.migrationSql) && norm(p.workloadSql) === norm(req.workloadSql);
  return same ? p : undefined;
}

export function auditTitle(req: AuditRequest): string {
  const p = matchPreset(req);
  if (p) return p.title;
  const pr = req.prUrl?.match(/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/);
  if (pr) return `${pr[1]} · PR #${pr[2]}`;
  return "Custom migration audit";
}

/**
 * The closed loop of PRD §6: profiling → seeding → baseline → lock audit → (optimizing →
 * verifying) × ≤ 3 → synthesizing. Every step reports to the run's event log; the report is
 * persisted before `audit_completed` is emitted, so a client can fetch it immediately.
 */
export async function executeAudit(
  run: AuditRun,
  req: AuditRequest,
  byokKey: string | null,
  /** `llm` is the injection seam for tests (mock models); production builds the context from config + BYOK. */
  opts: { llm?: LlmContext; byokProvider?: string | null; onByokAuthFailed?: () => void } = {}
): Promise<void> {
  const signal = run.abort.signal;
  const llm = opts.llm ? { ...opts.llm, signal } : createLlmContext({ byokKey, byokProvider: opts.byokProvider, signal, onByokAuthFailed: opts.onByokAuthFailed });
  const startedAt = performance.now();
  const timer = setTimeout(() => run.abort.abort(new AuditCancelled(`the audit exceeded ${Math.round(config.auditTimeoutMs / 1000)} s`)), config.auditTimeoutMs);
  const checkpoint = () => {
    if (signal.aborted) throw signal.reason instanceof AuditCancelled ? signal.reason : new AuditCancelled("the audit was cancelled");
  };
  const stats = { tokens: 0, models: new Set<string>(), fallback: false, llmAnswers: 0, deterministicAnswers: 0 };
  const statuses = new Map<AgentId, AgentStatus>();
  const setStatus = (agent: AgentId, status: AgentStatus) => {
    statuses.set(agent, status);
    run.emit({ type: "agent_status", agent, status });
  };
  const stage = (s: PipelineStage) => run.emit({ type: "stage_changed", stage: s });
  const tool = (agent: string) => (e: ToolEvent) =>
    run.emit({ type: "tool_executed", agent, tool: e.tool, durationMs: e.durationMs, summary: e.summary, ok: e.ok, detail: e.detail });
  const thought = (agentId: AgentId, r: AgentRun<unknown>, message: string, detail?: string) => {
    stats.tokens += r.tokens;
    if (r.author === "llm") {
      stats.models.add(r.model);
      stats.llmAnswers++;
    } else stats.deterministicAnswers++;
    if (r.fallback) stats.fallback = true;
    const note = [
      r.note ? `${r.author === "llm" ? "Lead model did not answer, a backup model did" : "Deterministic fallback"}: ${r.note}` : "",
      r.leadSkipped ? `Lead model skipped, it is known to be unavailable: ${r.leadSkipped}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    run.emit({
      type: "agent_thought",
      agent: AGENT_LABELS[agentId],
      agentId,
      message,
      model: r.model,
      latencyMs: r.latencyMs || undefined,
      tokens: r.tokens || undefined,
      detail: [detail, note].filter(Boolean).join("\n\n") || undefined,
      fallback: r.fallback || undefined,
    });
    if (r.tokens || r.author === "llm") run.emit({ type: "telemetry", activeModel: r.model, totalTokens: stats.tokens });
  };

  let lab: AuditLab | null = null;
  const onAbort = () => lab?.close();
  signal.addEventListener("abort", onAbort);
  run.status = "running";
  const preset = matchPreset(req);
  // One set of thresholds for the whole audit: the optimizer plans against the same write
  // budget Gate 3 enforces and the report quotes.
  const gates = { ...config.gates, ...(req.writeBudgetPct ? { writeBudgetPct: req.writeBudgetPct } : {}) };
  try {
    run.emit({
      type: "audit_started",
      auditId: run.id,
      title: run.title,
      presetId: preset?.id,
      mode: llm.enabled ? "llm" : "deterministic",
      maxIterations: config.maxIterations,
    });

    // 1 · Profiling
    stage("profiling");
    setStatus("profiler", "running");
    lab = await AuditLab.open(
      { schemaSql: req.schemaSql, migrationSql: req.migrationSql, workloadSql: req.workloadSql, targetRows: preset?.rowsCount, gates },
      { onTool: tool(AGENT_LABELS.profiler), checkpoint }
    );
    checkpoint();
    const profile = await runProfiler(llm, lab);
    thought(
      "profiler",
      profile,
      `${profile.value.domain}: ${profile.value.summary}`,
      [
        `Workload: ${profile.value.workload.pattern}`,
        profile.value.criticalColumns.length ? `Critical columns: ${profile.value.criticalColumns.map((c) => `${c.table}.${c.column} (${c.why})`).join("; ")}` : "",
        profile.value.risks.length ? `Risks:\n- ${profile.value.risks.join("\n- ")}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    );
    setStatus("profiler", "passed");

    // 2 · Seeding
    checkpoint();
    stage("seeding");
    setStatus("seeder", "running");
    const targetRows = preset?.rowsCount ?? config.sandbox.defaultRows;
    const seeded = await runSeeder(llm, lab, targetRows, {
      thought: (r, m, d) => thought("seeder", r, m, d),
      tool: tool(AGENT_LABELS.seeder),
      checkpoint,
    });
    run.emit({ type: "telemetry", rowsSeeded: seeded.result.totalRows });
    setStatus("seeder", "passed");

    // 3 · Baseline benchmark + what-if evidence for the optimizer
    checkpoint();
    stage("baseline");
    const t0 = performance.now();
    const baseline = await lab.measureBaseline();
    const fmt = (n: number) => (n < 10 ? n.toFixed(2) : n.toFixed(1));
    tool("BenchmarkEngine")({
      tool: "pglite_explain",
      durationMs: performance.now() - t0,
      ok: baseline.reads.every((r) => r.ok),
      summary: `Baseline on ${seeded.result.totalRows.toLocaleString("en-US")} rows: ${baseline.reads
        .map((r) => (r.ok ? `${r.queryId} ${fmt(r.medianMs)} ms (${r.rootNodeType})` : `${r.queryId} failed`))
        .join(" · ")}${baseline.writes.length ? ` · ${baseline.writes.map((w) => (w.ok ? `${w.queryId} ${(w.perRowMs * 1000).toFixed(1)} µs/row` : `${w.queryId} failed`)).join(" · ")}` : ""}${baseline.targetQueryId ? ` · target ${baseline.targetQueryId}` : ""}`,
      detail: baseline.reads.map((r) => `${r.queryId}: ${r.shape} · ${r.buffers} buffers`).join("\n"),
    });
    const snap = await lab.takeSnapshot();
    tool("BenchmarkEngine")({
      tool: "pglite_exec",
      durationMs: snap.ms,
      ok: true,
      summary: `Snapshot of the seeded baseline (${(snap.bytes / 1048576).toFixed(1)} MB): every candidate patch is verified in a fresh sandbox restored from it`,
    });
    checkpoint();
    await lab.prepareOptimization({ onTool: tool("BenchmarkEngine"), checkpoint });

    // 4 · Lock audit of the migration as written
    checkpoint();
    stage("lock_audit");
    setStatus("lock_auditor", "running");
    const probe = await lab.probeOriginal({ onTool: tool(AGENT_LABELS.lock_auditor), checkpoint });
    checkpoint();
    const audit = await runLockAuditor(llm, lab, probe.findings);
    thought(
      "lock_auditor",
      audit,
      audit.value.summary,
      audit.value.findings.map((f) => `${f.rule} (${f.severity}${f.blocking ? ", blocking" : ""}): ${f.impact}`).join("\n") || undefined
    );
    setStatus("lock_auditor", "passed");

    // 5 · Closed loop
    const inputs: OptimizerInputs = {
      plan: lab.plan!,
      baseline: lab.baseline,
      workload: lab.workload,
      rewrites: lab.rewrites,
      candidates: lab.candidates,
      whatIf: lab.whatIf,
      targetQueryId: lab.targetQueryId,
      baselineReads: lab.baselineReads,
      hotTables: lab.hotTables,
      gates,
    };
    const env: OptimizerEnv = {
      target: lab.target,
      takenNames: new Set([
        ...lab.baseline.tables.flatMap((t) => t.indexes.map((i) => i.name)),
        ...lab.target.tables.flatMap((t) => t.indexes.map((i) => i.name)),
        ...lab.candidates.map((c) => c.name),
      ]),
      migrationSql: req.migrationSql,
      findings: probe.findings,
    };
    const iterations: IterationRun[] = [];
    let stopReason: string | undefined;
    let turn: OptimizerTurn = { iteration: 1, draft: initialProposal(inputs), history: [] };
    for (let k = 1; k <= config.maxIterations; k++) {
      checkpoint();
      stage("optimizing");
      setStatus("optimizer", k === 1 ? "running" : "retrying");
      const step = await proposeWithAgent(llm, inputs, env, turn);
      if ("stop" in step.value) {
        stopReason = step.value.stop;
        thought("optimizer", step, `No further remedy: ${stopReason}. Reporting the best attempt transparently.`);
        break;
      }
      const { proposal, state } = step.value;
      thought(
        "optimizer",
        step,
        `Iteration ${k}: ${proposal.strategy}${proposal.indexes.length ? ` · ${proposal.indexes.length} index${proposal.indexes.length === 1 ? "" : "es"} (${proposal.indexes.map((i) => i.name).join(", ")})` : ""}${proposal.optimizedQueries.length ? ` · ${proposal.optimizedQueries.length} query rewrite${proposal.optimizedQueries.length === 1 ? "" : "s"}` : ""}`,
        [proposal.rationale, step.notes.length ? `Validation notes:\n- ${step.notes.join("\n- ")}` : ""].filter(Boolean).join("\n\n")
      );

      checkpoint();
      stage("verifying");
      const v0 = performance.now();
      const result = await lab.verify(proposal, { onTool: tool(`Gates · Iter ${k}`), checkpoint, signal });
      iterations.push({ proposal, result, durationMs: performance.now() - v0 });
      for (const g of result.gates) run.emit({ type: "gate_verdict", iteration: k, gate: g.gate, passed: g.passed, metrics: g.metrics, reason: g.reason });
      run.emit({ type: "telemetry", iteration: k });
      if (result.passed) {
        setStatus("optimizer", "passed");
        break;
      }
      if (k === config.maxIterations) {
        stopReason = `reached the maximum of ${config.maxIterations} iterations`;
        break;
      }
      const next = nextProposal(inputs, state, { proposal, result });
      if ("stop" in next && !llm.enabled) {
        stopReason = next.stop;
        break;
      }
      run.emit({ type: "retry_triggered", iteration: k, failedGates: result.gates.filter((g) => !g.passed).map((g) => g.gate), feedbackToOptimizer: result.feedback });
      const history = [...turn.history, { proposal, result }];
      turn =
        "stop" in next
          ? { iteration: k + 1, draft: { proposal, state: { ...state, history } }, stopReason: next.stop, feedback: result.feedback, history }
          : { iteration: k + 1, draft: next, feedback: result.feedback, history };
    }
    const verified = iterations.some((i) => i.result.passed);
    if (!verified) setStatus("optimizer", "error");

    // 6 · Synthesis + report
    checkpoint();
    stage("synthesizing");
    setStatus("synthesizer", "running");
    const ctx: ReportContext = {
      auditId: run.id,
      presetId: preset?.id,
      title: run.title,
      createdAt: run.createdAt,
      prUrl: req.prUrl || undefined,
      lab,
      lockAudit: audit.value as LockAudit,
      iterations,
      maxIterations: config.maxIterations,
      writeBudgetPct: gates.writeBudgetPct,
      mode: "deterministic",
      modelsUsed: [],
      primaryModel: "deterministic-engine",
      fallbackTriggered: false,
      totalTokens: 0,
      totalDurationMs: 0,
      traceLogs: [],
      stopReason,
    };
    const synthesis = await runSynthesizer(llm, synthesisFacts(ctx));
    thought("synthesizer", synthesis, synthesis.value.executiveSummary, `Rollout:\n${synthesis.value.rolloutSteps.map((s, i) => `${i + 1}. ${s}`).join("\n")}`);
    setStatus("synthesizer", "passed");

    const modelsUsed = [...stats.models];
    ctx.mode = stats.llmAnswers === 0 ? "deterministic" : stats.deterministicAnswers === 0 ? "llm" : "hybrid";
    ctx.modelsUsed = modelsUsed.length ? modelsUsed : ["deterministic-engine"];
    ctx.primaryModel = modelsUsed[0] ?? "deterministic-engine";
    ctx.fallbackTriggered = stats.fallback;
    ctx.totalTokens = stats.tokens;
    ctx.totalDurationMs = performance.now() - startedAt;
    ctx.traceLogs = run.traceLogs();
    const report: AuditReport = buildReport(ctx, synthesis.value);
    const completed = completedEvent(report);
    const last = run.traceEntryFor(run.preview(completed));
    if (last) report.traceLogs.push(last);
    reportStore().save(report);
    run.report = report;
    run.emit(completed);
    run.finish("completed");
  } catch (e) {
    const cancelled = e instanceof AuditCancelled || e instanceof LlmAbortedError || (signal.aborted && (e instanceof SandboxClosedError || e instanceof AuditCancelled));
    for (const [agent, s] of statuses) if (s === "running" || s === "retrying") run.emit({ type: "agent_status", agent, status: "error" });
    if (cancelled || signal.aborted) {
      const reason = signal.reason instanceof AuditCancelled ? signal.reason.reason : e instanceof AuditCancelled ? e.reason : "the audit was cancelled";
      run.error = reason;
      run.emit({ type: "audit_error", message: `Audit stopped: ${reason}.`, recoverable: true });
      run.finish("cancelled");
    } else if (e instanceof AuditInputError) {
      const where = e.position?.line ? ` (line ${e.position.line}${e.position.column ? `, column ${e.position.column}` : ""})` : "";
      run.error = `${FIELD_LABELS[e.field]}${where}: ${e.message}`;
      run.emit({ type: "audit_error", message: run.error, recoverable: true });
      run.finish("error");
    } else if (e instanceof SandboxTimeoutError) {
      run.error = `A statement exceeded the sandbox time limit: ${redact(e.message)}`;
      run.emit({ type: "audit_error", message: run.error, recoverable: true });
      run.finish("error");
    } else {
      const msg = redact((e as Error)?.message ?? String(e)).slice(0, 300);
      console.error(`[schemapilot] audit ${run.id} failed:`, msg);
      run.error = `Internal error: ${msg}`;
      run.emit({ type: "audit_error", message: run.error, recoverable: false });
      run.finish("error");
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    lab?.close();
  }
}
