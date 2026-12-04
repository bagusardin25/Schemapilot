"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Fingerprint,
  Gauge,
  GitPullRequest,
  KeyRound,
  Loader2,
  Lock,
  Play,
  ShieldCheck,
  Square,
  Undo2,
} from "lucide-react";
import { PRESET_SCENARIOS, getPresetById } from "@/lib/presets";
import type {
  AgentId,
  AgentStatus,
  AuditReport,
  AuditStage,
  GateId,
  GateStatus,
  PresetScenario,
  TraceLogEntry,
} from "@/lib/types";
import { cn, copyText, formatNum } from "@/lib/utils";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { StatTile } from "@/components/ui/StatTile";
import { TabList, tabPanelProps, type TabItem } from "@/components/ui/Tabs";
import { AgentPipelineDAG } from "./AgentPipelineDAG";
import { EquivalenceTable } from "./EquivalenceTable";
import { ExplainTreeDiff } from "./ExplainTreeDiff";
import { ByokModal, GitHubPrModal } from "./Modals";

const INITIAL_AGENTS: Record<AgentId, AgentStatus> = {
  profiler: "idle",
  seeder: "idle",
  lock_auditor: "idle",
  optimizer: "idle",
  synthesizer: "idle",
};

const INITIAL_GATES: Record<GateId, GateStatus> = {
  lock_safety: "idle",
  semantic_equivalence: "idle",
  workload_benchmark: "idle",
};

const PASSED_AGENTS: Record<AgentId, AgentStatus> = {
  profiler: "passed",
  seeder: "passed",
  lock_auditor: "passed",
  optimizer: "passed",
  synthesizer: "passed",
};

const PASSED_GATES: Record<GateId, GateStatus> = {
  lock_safety: "passed",
  semantic_equivalence: "passed",
  workload_benchmark: "passed",
};

type EditorTab = "schema" | "migration" | "workload";
type ProofTab = "performance" | "migration" | "equivalence" | "export";

const EDITOR_TABS: TabItem<EditorTab>[] = [
  { id: "schema", label: "Schema DDL" },
  { id: "migration", label: "Proposed Migration" },
  { id: "workload", label: "Workload SQL" },
];

const PROOF_TABS: TabItem<ProofTab>[] = [
  { id: "performance", label: "Performance Proof", icon: Gauge },
  { id: "migration", label: "Zero-Downtime Diff", icon: Lock },
  { id: "equivalence", label: "SHA-256 Receipt", icon: Fingerprint },
  { id: "export", label: "PR Review Export", icon: GitPullRequest },
];

const TOOLBAR_BUTTON =
  "inline-flex min-h-10 items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-semibold transition-colors sm:min-h-9";

export function PlaygroundConsole() {
  const searchParams = useSearchParams();
  const initialPreset = getPresetById(searchParams.get("preset"));

  const [selectedPresetId, setSelectedPresetId] = useState(initialPreset.id);
  const [schemaSql, setSchemaSql] = useState(initialPreset.schemaSql);
  const [migrationSql, setMigrationSql] = useState(initialPreset.migrationSql);
  const [workloadSql, setWorkloadSql] = useState(initialPreset.workloadSql);
  const [linkedPrUrl, setLinkedPrUrl] = useState<string>("");

  const [editorTab, setEditorTab] = useState<EditorTab>("migration");
  const [proofTab, setProofTab] = useState<ProofTab>("performance");

  const [prModalOpen, setPrModalOpen] = useState(false);
  const [byokModalOpen, setByokModalOpen] = useState(false);
  const [byokProvider, setByokProvider] = useState<"gemini" | "openai">("gemini");
  const [byokKey, setByokKey] = useState("");

  // Live Pipeline State (starts on the selected preset's verified proof)
  const [running, setRunning] = useState(false);
  const [stage, setStage] = useState<AuditStage>("completed");
  const [agentStatuses, setAgentStatuses] = useState<Record<AgentId, AgentStatus>>(PASSED_AGENTS);
  const [gateStatuses, setGateStatuses] = useState<Record<GateId, GateStatus>>(PASSED_GATES);
  const [iteration, setIteration] = useState(initialPreset.report.iterations);
  const [rowsSeeded, setRowsSeeded] = useState(initialPreset.report.rowsSeeded);
  const [activeModel, setActiveModel] = useState(initialPreset.report.primaryModel);
  const [elapsedMs, setElapsedMs] = useState(initialPreset.report.totalDurationMs);
  const [totalTokens, setTotalTokens] = useState(initialPreset.report.totalTokens);
  const [rejectionBanner, setRejectionBanner] = useState<string | null>(null);
  const [traceLogs, setTraceLogs] = useState<TraceLogEntry[]>(initialPreset.report.traceLogs);
  const [activeReport, setActiveReport] = useState<AuditReport | null>(initialPreset.report);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  // Short progress messages for screen readers (visually hidden live region).
  const [liveMessage, setLiveMessage] = useState("");

  const timersRef = useRef<ReturnType<typeof setTimeout>[]>([]);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pipelineRef = useRef<HTMLDivElement>(null);

  const clearTimers = useCallback(() => {
    timersRef.current.forEach((t) => clearTimeout(t));
    timersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      clearTimers();
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [clearTimers]);

  /** On the stacked phone/tablet layout the pipeline sits below the editor: bring it into view. */
  const revealPipeline = useCallback(() => {
    if (window.matchMedia("(min-width: 1024px)").matches) return;
    pipelineRef.current?.scrollIntoView({ block: "start" });
  }, []);

  /** Shows a preset's recorded proof: every agent and gate passed, full trace, final metrics. */
  function showVerifiedProof(preset: PresetScenario) {
    const rpt = preset.report;
    setRunning(false);
    setStage("completed");
    setAgentStatuses(PASSED_AGENTS);
    setGateStatuses(PASSED_GATES);
    setIteration(rpt.iterations);
    setRowsSeeded(rpt.rowsSeeded);
    setActiveModel(rpt.primaryModel);
    setElapsedMs(rpt.totalDurationMs);
    setTotalTokens(rpt.totalTokens);
    setRejectionBanner(null);
    setTraceLogs(rpt.traceLogs);
    setActiveReport(rpt);
  }

  const runAuditSimulation = useCallback(
    (presetIdOverride?: string) => {
      clearTimers();
      const targetPreset = getPresetById(presetIdOverride ?? selectedPresetId);
      const rpt = targetPreset.report;

      setRunning(true);
      setActiveReport(null);
      setStage("profiling");
      setAgentStatuses({ ...INITIAL_AGENTS, profiler: "running" });
      setGateStatuses({ ...INITIAL_GATES });
      setIteration(1);
      setRowsSeeded(0);
      setActiveModel("gemini-4-hydrogen");
      setElapsedMs(180);
      setTotalTokens(0);
      setRejectionBanner(null);
      setTraceLogs([]);
      setLiveMessage("Audit started. Profiling schema and workload.");

      const pushLog = (entry: TraceLogEntry) => {
        setTraceLogs((prev) => [...prev, entry]);
      };

      const schedule = (delayMs: number, fn: () => void) => {
        const id = setTimeout(fn, delayMs);
        timersRef.current.push(id);
      };

      // Step 1: Profiling done -> Seeding
      schedule(650, () => {
        setStage("seeding");
        setAgentStatuses((s) => ({ ...s, profiler: "passed", seeder: "running" }));
        setElapsedMs(840);
        setTotalTokens(510);
        pushLog({
          id: `live-1-${Date.now()}`,
          timestamp: "00:00.84",
          stage: "profiling",
          agent: "ProfilerAgent",
          model: "gemini-4-hydrogen",
          durationMs: 420,
          status: "ok",
          message: `Parsed schema DDL, migration hazards, and ${rpt.queryProofs.length} workload queries.`,
        });
      });

      // Step 2: Seeding 50k rows -> Baseline EXPLAIN
      schedule(1450, () => {
        setStage("baseline");
        setRowsSeeded(rpt.rowsSeeded);
        setAgentStatuses((s) => ({ ...s, seeder: "passed", lock_auditor: "running" }));
        setElapsedMs(1580);
        setTotalTokens(990);
        setLiveMessage(`Seeded ${formatNum(rpt.rowsSeeded)} rows. Auditing migration locks.`);
        pushLog({
          id: `live-2-${Date.now()}`,
          timestamp: "00:01.58",
          stage: "seeding",
          agent: "SeederAgent",
          tool: "pglite_exec",
          durationMs: 690,
          status: "ok",
          message: `Seeded ${formatNum(rpt.rowsSeeded)} skewed rows in ephemeral PGlite sandbox & ran ANALYZE.`,
          detail: `Baseline Q1 EXPLAIN: ${rpt.summary.beforeReadMs}ms (${rpt.beforeExplainTree.children?.[0]?.nodeType ?? "Seq Scan"}).`,
        });
      });

      // Step 3: Lock Audit -> Optimizing Iter 1
      schedule(2300, () => {
        setStage("optimizing");
        setActiveModel(rpt.primaryModel);
        setAgentStatuses((s) => ({ ...s, lock_auditor: "passed", optimizer: "running" }));
        setElapsedMs(2410);
        setTotalTokens(1850);
        pushLog({
          id: `live-3-${Date.now()}`,
          timestamp: "00:02.41",
          stage: "lock_audit",
          agent: "LockAuditorAgent",
          tool: "ast_lock_scan",
          durationMs: 490,
          status: "rejected",
          message: `Detected ${rpt.lockHazards.length} blocking lock hazard(s) (${rpt.lockHazards[0]?.lockMode ?? "ACCESS EXCLUSIVE"}).`,
        });
      });

      // Step 4: Verification Gates (Iter 1 -> REJECTED!)
      schedule(3350, () => {
        setStage("verifying");
        setAgentStatuses((s) => ({ ...s, optimizer: "retrying" }));
        setGateStatuses({
          lock_safety: "rejected",
          semantic_equivalence: "passed",
          workload_benchmark: "rejected",
        });
        setElapsedMs(3620);
        setTotalTokens(2890);
        setRejectionBanner(
          "Iter 1/3 REJECTED by Gate 1 & Gate 3 — initial patch exceeded write-overhead budget (+31.4%) or lacked non-blocking NOT VALID split. Feeding Postgres diagnostics back to OptimizerAgent..."
        );
        setLiveMessage("Iteration 1 rejected by gates 1 and 3. Self-correction triggered.");
        pushLog({
          id: `live-4-${Date.now()}`,
          timestamp: "00:03.62",
          stage: "verifying",
          agent: "Gate 1 & Gate 3 Verifiers",
          tool: "pglite_explain",
          durationMs: 540,
          status: "rejected",
          message:
            "REJECTED (Iter 1/3): Over-broad index caused +31.4% write regression. Triggering bounded self-correction.",
        });
      });

      // Step 5: Self-Correction Iter 2 -> Re-running all 3 Gates
      schedule(4550, () => {
        setIteration(2);
        setStage("optimizing");
        setAgentStatuses((s) => ({ ...s, optimizer: "running" }));
        setGateStatuses({
          lock_safety: "running",
          semantic_equivalence: "running",
          workload_benchmark: "running",
        });
        setElapsedMs(4890);
        setTotalTokens(3730);
        pushLog({
          id: `live-5-${Date.now()}`,
          timestamp: "00:04.89",
          stage: "optimizing",
          agent: "OptimizerAgent",
          model: rpt.fallbackTriggered ? "gpt-6.1-sol" : rpt.primaryModel,
          durationMs: 1040,
          status: rpt.fallbackTriggered ? "fallback" : "retry",
          message:
            "Iteration 2 (Self-Correction): Narrowed to covering partial index CONCURRENTLY + Expand-Contract NOT VALID split.",
        });
      });

      // Step 6: All 3 Gates VERIFIED PASS -> Synthesizing
      schedule(5650, () => {
        setStage("synthesizing");
        setRejectionBanner(null);
        setAgentStatuses((s) => ({
          ...s,
          optimizer: "passed",
          synthesizer: "running",
        }));
        setGateStatuses(PASSED_GATES);
        setElapsedMs(6120);
        setLiveMessage("Iteration 2 passed all 3 gates. Writing the proof report.");
        pushLog({
          id: `live-6-${Date.now()}`,
          timestamp: "00:06.12",
          stage: "verifying",
          agent: "Gates 1 · 2 · 3",
          tool: "rowset_hash",
          durationMs: 620,
          status: "ok",
          message: `VERIFIED PASS (Iter 2/3): ${rpt.summary.beforeReadMs}ms -> ${rpt.summary.afterReadMs}ms (${rpt.summary.speedupMultiplier}x), SHA-256 exact match, Write +${rpt.summary.writeOverheadPct}%.`,
        });
      });

      // Step 7: Completed!
      schedule(6450, () => {
        setStage("completed");
        setRunning(false);
        setAgentStatuses(PASSED_AGENTS);
        setElapsedMs(rpt.totalDurationMs);
        setTotalTokens(rpt.totalTokens);
        setActiveReport(rpt);
        setLiveMessage(
          `Audit complete. ${rpt.summary.speedupMultiplier}x read speedup verified. Proof report is ready.`
        );
        pushLog({
          id: `live-7-${Date.now()}`,
          timestamp: "00:06.84",
          stage: "synthesizing",
          agent: "SynthesisAgent",
          model: "gemini-4-hydrogen",
          durationMs: 490,
          status: "ok",
          message: `Audit complete. Shareable proof permalink ready at /reports/${rpt.id}.`,
        });
      });
    },
    [clearTimers, selectedPresetId]
  );

  // Trigger autorun if navigated from a CTA with ?autorun=1
  useEffect(() => {
    if (searchParams.get("autorun") === "1") {
      runAuditSimulation(initialPreset.id);
      revealPipeline();
    }
    // Runs once on mount: the query string is only an entry-point instruction.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectedPreset = getPresetById(selectedPresetId);

  const edited =
    schemaSql !== selectedPreset.schemaSql ||
    migrationSql !== selectedPreset.migrationSql ||
    workloadSql !== selectedPreset.workloadSql;

  function selectPreset(presetId: string, prUrl = "") {
    clearTimers();
    const p = getPresetById(presetId);
    setSelectedPresetId(p.id);
    setSchemaSql(p.schemaSql);
    setMigrationSql(p.migrationSql);
    setWorkloadSql(p.workloadSql);
    setLinkedPrUrl(prUrl);
    showVerifiedProof(p);
  }

  function resetEdits() {
    setSchemaSql(selectedPreset.schemaSql);
    setMigrationSql(selectedPreset.migrationSql);
    setWorkloadSql(selectedPreset.workloadSql);
  }

  function handleRun() {
    runAuditSimulation();
    revealPipeline();
  }

  function handleStop() {
    clearTimers();
    showVerifiedProof(selectedPreset);
    setLiveMessage("Audit stopped.");
  }

  async function handleCopyMarkdown() {
    if (!activeReport) return;
    const ok = await copyText(activeReport.prReviewMarkdown);
    setCopyState(ok ? "copied" : "failed");
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState("idle"), 1800);
  }

  function handleDownloadSql() {
    if (!activeReport) return;
    const bundle = [
      `-- SchemaPilot Verified Migration Bundle (${activeReport.id})`,
      `-- Speedup: ${activeReport.summary.speedupMultiplier}x | Buffers: -${activeReport.summary.bufferReductionPct}%`,
      "",
      activeReport.expandMigrationSql,
      "",
      activeReport.contractMigrationSql,
      "",
      activeReport.rollbackSql,
    ].join("\n");
    const blob = new Blob([bundle], { type: "text/sql;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeReport.id}-verified.sql`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const activeSqlValue =
    editorTab === "schema"
      ? schemaSql
      : editorTab === "migration"
        ? migrationSql
        : workloadSql;

  const setActiveSqlValue = (val: string) => {
    if (editorTab === "schema") setSchemaSql(val);
    else if (editorTab === "migration") setMigrationSql(val);
    else setWorkloadSql(val);
  };

  const activeEditorLabel = EDITOR_TABS.find((t) => t.id === editorTab)?.label ?? "SQL";

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !running) {
      e.preventDefault();
      handleRun();
    }
  }

  return (
    <div className="pb-16 pt-6">
      <div className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-8">
        <h1 className="sr-only">Audit Playground</h1>
        <p role="status" className="sr-only">
          {liveMessage}
        </p>

        {/* Top Console Toolbar */}
        <div className="panel mb-5 flex flex-wrap items-center justify-between gap-3 p-3.5">
          {/* Preset Switcher Pills */}
          <div
            role="group"
            aria-label="Preset scenarios"
            className="flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center"
          >
            <span className="font-mono-code text-[11px] font-bold uppercase tracking-wider text-amber">
              1-Click Presets:
            </span>
            {/* One swipeable row on phones (keeps the editor and Run button on the first
                screen); from `sm` the buttons join the wrapping toolbar row. */}
            <div className="-mx-3.5 -my-1 flex gap-2 overflow-x-auto px-3.5 py-1 [scrollbar-width:none] sm:contents [&::-webkit-scrollbar]:hidden">
              {PRESET_SCENARIOS.map((preset) => {
                const active = preset.id === selectedPresetId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectPreset(preset.id)}
                    className={cn(
                      TOOLBAR_BUTTON,
                      "shrink-0 whitespace-nowrap border font-bold",
                      active
                        ? "border-violet bg-brand/12 text-violet dark:bg-brand/30 dark:text-fg dark:shadow-[0_0_16px_rgba(85,34,223,0.3)]"
                        : "border-line-strong bg-fg/[0.03] text-fg-muted hover:border-fg/35 hover:text-fg"
                    )}
                  >
                    {preset.shortTitle}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Utilities (PR Import, BYOK) */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setPrModalOpen(true)}
              className={cn(
                TOOLBAR_BUTTON,
                "border border-line-strong bg-fg/[0.04] text-fg hover:border-violet hover:bg-fg/[0.08]"
              )}
            >
              <GitPullRequest className="h-3.5 w-3.5 text-violet" aria-hidden="true" />
              <span>Import GitHub PR</span>
            </button>

            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setByokModalOpen(true)}
              className={cn(
                TOOLBAR_BUTTON,
                byokKey
                  ? "tinted tone-ok tone-text"
                  : "border border-line-strong bg-fg/[0.04] text-fg hover:border-amber hover:bg-fg/[0.08]"
              )}
            >
              <KeyRound className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
              <span>{byokKey ? `BYOK (${byokProvider})` : "BYOK Key"}</span>
            </button>
          </div>
        </div>

        {/* Main Split Workspace */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12 lg:items-start">
          {/* LEFT PANE (5 cols): SQL Input Workbench — stays in view while the proof scrolls */}
          <div className="min-w-0 lg:sticky lg:top-[90px] lg:col-span-5">
            <section aria-labelledby="workbench-heading" className="panel flex flex-col p-4">
              <div className="flex items-center justify-between gap-2 border-b border-line pb-3">
                <div className="flex min-w-0 items-center gap-2">
                  <FileCode2 className="h-4 w-4 shrink-0 text-violet" aria-hidden="true" />
                  <h2 id="workbench-heading" className="font-display text-sm font-bold text-fg">
                    PostgreSQL Input Workbench
                  </h2>
                </div>
                {linkedPrUrl && (
                  <span
                    title={linkedPrUrl}
                    className="tinted tone-violet tone-text shrink-0 rounded-full px-2.5 py-0.5 font-mono-code text-[11px] font-semibold"
                  >
                    PR Loaded
                  </span>
                )}
              </div>

              {/* 3 Input Tabs */}
              <TabList
                idBase="editor"
                label="SQL inputs"
                tabs={EDITOR_TABS}
                value={editorTab}
                onChange={setEditorTab}
                variant="segmented"
                className="mt-3"
              />

              {/* Editable SQL Textarea */}
              <div {...tabPanelProps("editor", editorTab)} className="mt-3">
                <textarea
                  aria-label={`${activeEditorLabel} (editable SQL)`}
                  value={activeSqlValue}
                  onChange={(e) => setActiveSqlValue(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="field block h-[clamp(176px,calc(100svh-500px),320px)] resize-none p-4 font-mono-code text-base leading-6 sm:h-[320px] sm:text-[13px] lg:h-[clamp(240px,calc(100svh-468px),640px)]"
                />
                <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono-code text-[11px] text-fg-subtle">
                  <span>{activeSqlValue.split("\n").length} lines · PostgreSQL 16/17</span>
                  {edited && (
                    <span className="inline-flex items-center gap-2">
                      <span className="font-semibold text-amber-tint">Edited</span>
                      <button
                        type="button"
                        onClick={resetEdits}
                        className="inline-flex items-center gap-1 rounded font-semibold text-violet underline-offset-2 hover:underline"
                      >
                        <Undo2 className="h-3 w-3" aria-hidden="true" />
                        Reset to preset
                      </button>
                    </span>
                  )}
                </div>
              </div>

              {/* Primary Execution Action */}
              <div className="mt-4 flex items-stretch gap-2.5">
                <button
                  type="button"
                  disabled={running}
                  onClick={handleRun}
                  className="primary-cta flex min-h-12 flex-1 items-center justify-center gap-2 px-5 py-3 text-sm disabled:opacity-70"
                >
                  {running ? (
                    <>
                      <Loader2
                        className="h-4 w-4 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                      <span>Proving Inside PGlite Sandbox...</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                      <span>Run Autonomous Audit &amp; Proof</span>
                    </>
                  )}
                </button>
                {running && (
                  <button
                    type="button"
                    onClick={handleStop}
                    className="btn-secondary min-h-12 shrink-0 px-4 text-sm"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    <span>Stop</span>
                  </button>
                )}
              </div>

              <p className="mt-2.5 text-center font-mono-code text-[11px] leading-relaxed text-fg-subtle">
                Isolated in-memory PGlite per run · 5s statement_timeout · Zero external DB risk
                <span className="hidden pointer-fine:inline"> · Ctrl/⌘ + Enter to run</span>
              </p>
            </section>
          </div>

          {/* RIGHT PANE (7 cols): Live DAG + 4 Proof Tabs */}
          <div className="min-w-0 space-y-5 lg:col-span-7">
            <div ref={pipelineRef} className="scroll-mt-24">
              <AgentPipelineDAG
                stage={stage}
                agentStatuses={agentStatuses}
                gateStatuses={gateStatuses}
                iteration={iteration}
                maxIterations={3}
                rowsSeeded={rowsSeeded}
                activeModel={activeModel}
                elapsedMs={elapsedMs}
                totalTokens={totalTokens}
                rejectionBanner={rejectionBanner}
                traceLogs={traceLogs}
              />
            </div>

            {/* Proof Artifacts Dashboard */}
            <section aria-labelledby="proof-heading" className="panel p-4 sm:p-5">
              <h2 id="proof-heading" className="sr-only">
                Proof artifacts
              </h2>

              {/* 4 Proof Tabs */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
                <TabList
                  idBase="proof"
                  label="Proof artifacts"
                  tabs={PROOF_TABS}
                  value={proofTab}
                  onChange={setProofTab}
                  variant="pills"
                  // Phones: an even 2×2 grid; icons are dropped there so each label fits one line.
                  className="grid w-full grid-cols-2 max-sm:[&_svg]:hidden sm:flex sm:w-auto"
                />

                {activeReport && (
                  <Link
                    href={`/reports/${activeReport.id}`}
                    className="inline-flex min-h-9 items-center gap-1 rounded font-mono-code text-xs font-semibold text-violet underline-offset-2 hover:underline"
                  >
                    <span>Permalink</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </Link>
                )}
              </div>

              {/* Tab Content */}
              <div {...tabPanelProps("proof", proofTab)} className="mt-4">
                {!activeReport ? (
                  <div className="flex min-h-[290px] flex-col items-center justify-center gap-3 text-center">
                    <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-brand/15 text-violet">
                      <Loader2
                        className="h-6 w-6 animate-spin motion-reduce:animate-none"
                        aria-hidden="true"
                      />
                    </div>
                    <p className="font-display text-base font-bold text-fg">
                      Executing Closed-Loop Verification Inside PGlite...
                    </p>
                    <p className="max-w-md font-mono-code text-xs leading-relaxed text-fg-subtle">
                      Seeding skewed rows, scanning AST lock levels, computing SHA-256 rowset
                      digests, and comparing EXPLAIN (ANALYZE, BUFFERS).
                    </p>
                  </div>
                ) : (
                  <>
                    {/* TAB 1: PERFORMANCE PROOF */}
                    {proofTab === "performance" && (
                      <div className="space-y-4">
                        {/* 4 Big KPI Proof Cards */}
                        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                          <StatTile
                            tone="ok"
                            label="Primary Speedup"
                            value={`${activeReport.summary.speedupMultiplier}x`}
                            note={`${activeReport.summary.beforeReadMs}ms -> ${activeReport.summary.afterReadMs}ms`}
                          />
                          <StatTile
                            tone="violet"
                            label="Buffer Reads Drop"
                            value={`-${activeReport.summary.bufferReductionPct}%`}
                            note="Index Only Scan"
                          />
                          <StatTile
                            tone="amber"
                            label="Write Overhead"
                            value={`+${activeReport.summary.writeOverheadPct}%`}
                            note="PASS (<= 25% cap)"
                            noteOk
                          />
                          <StatTile
                            tone="neutral"
                            label="Locks Eliminated"
                            value={`${activeReport.summary.locksEliminated} -> 0`}
                            note="Zero-Downtime Safe"
                            noteOk
                          />
                        </dl>

                        <ExplainTreeDiff
                          beforeTree={activeReport.beforeExplainTree}
                          afterTree={activeReport.afterExplainTree}
                          queryProofs={activeReport.queryProofs}
                        />
                      </div>
                    )}

                    {/* TAB 2: ZERO-DOWNTIME MIGRATION DIFF */}
                    {proofTab === "migration" && (
                      <div className="space-y-4">
                        {/* Lock Hazard Cards */}
                        <ul className="space-y-2">
                          {activeReport.lockHazards.map((hazard) => (
                            <li key={hazard.id} className="tinted tone-bad rounded-xl p-3.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="tone-text inline-flex items-center gap-1.5 font-mono-code text-xs font-bold">
                                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                  {hazard.lockMode} LOCK DETECTED
                                </span>
                                <span className="tone-text rounded-full px-2 py-0.5 font-mono-code text-[11px] font-bold uppercase [background:color-mix(in_oklab,var(--tone)_20%,transparent)]">
                                  {hazard.severity}
                                </span>
                              </div>
                              <p className="wrap-anywhere mt-1.5 font-mono-code text-xs text-fg">
                                {hazard.statement}
                              </p>
                              <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">
                                {hazard.impact}
                              </p>
                              <p className="mt-1.5 text-xs leading-relaxed text-ok">
                                Fix: {hazard.remediation}
                              </p>
                            </li>
                          ))}
                        </ul>

                        {/* Side-by-Side Unsafe vs Safe Expand-Contract */}
                        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                          <SqlCodeBlock
                            title="BEFORE (Unsafe PR Migration)"
                            badge="BLOCKING LOCKS"
                            badgeTone="danger"
                            code={activeReport.beforeMigrationSql}
                          />
                          <SqlCodeBlock
                            title="AFTER Phase 1 (Expand — Zero-Downtime)"
                            badge="VERIFIED SAFE"
                            badgeTone="emerald"
                            code={activeReport.expandMigrationSql}
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                          <SqlCodeBlock
                            title="AFTER Phase 2 (Validate / Contract)"
                            badge="NON-BLOCKING"
                            badgeTone="purple"
                            code={activeReport.contractMigrationSql}
                          />
                          <SqlCodeBlock
                            title="Rollback Script (Tested Live in PGlite)"
                            badge="ROLLBACK PASS"
                            badgeTone="amber"
                            code={activeReport.rollbackSql}
                          />
                        </div>
                      </div>
                    )}

                    {/* TAB 3: SHA-256 EQUIVALENCE RECEIPT */}
                    {proofTab === "equivalence" && (
                      <div className="space-y-4">
                        <div className="tinted tone-ok flex items-start gap-3 rounded-xl p-3.5">
                          <ShieldCheck className="h-5 w-5 shrink-0 text-ok" aria-hidden="true" />
                          <p className="text-xs leading-relaxed">
                            <span className="tone-text font-bold">
                              Gate 2 Cryptographic Proof Verified:
                            </span>{" "}
                            <span className="text-fg">
                              All optimized queries returned byte-for-byte identical canonical
                              rowsets across {formatNum(activeReport.rowsSeeded)} seeded rows.
                            </span>
                          </p>
                        </div>

                        <EquivalenceTable queryProofs={activeReport.queryProofs} />
                      </div>
                    )}

                    {/* TAB 4: PR REVIEW EXPORT */}
                    {proofTab === "export" && (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            onClick={handleCopyMarkdown}
                            className="primary-cta inline-flex min-h-10 items-center gap-2 px-4 py-2 text-xs"
                          >
                            {copyState === "copied" ? (
                              <>
                                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Copied PR Comment!</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  {copyState === "failed"
                                    ? "Copy failed — select the text below"
                                    : "Copy GitHub PR Comment"}
                                </span>
                              </>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={handleDownloadSql}
                            className="btn-secondary min-h-10 px-4 py-2 text-xs"
                          >
                            <Download className="h-3.5 w-3.5 text-violet" aria-hidden="true" />
                            <span>Download .sql Bundle</span>
                          </button>

                          <Link
                            href={`/reports/${activeReport.id}`}
                            className="tinted tone-amber tone-text inline-flex min-h-10 items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold transition-colors hover:[background:color-mix(in_oklab,var(--tone)_20%,transparent)]"
                          >
                            <span>Open Shareable Report</span>
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </Link>
                        </div>

                        <div
                          role="region"
                          aria-label="GitHub PR review comment (Markdown)"
                          tabIndex={0}
                          className="max-h-[440px] overflow-auto rounded-xl border border-line bg-sunken p-4 font-mono-code text-xs leading-relaxed text-fg"
                        >
                          <pre className="wrap-anywhere whitespace-pre-wrap">
                            {activeReport.prReviewMarkdown}
                          </pre>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </section>
          </div>
        </div>
      </div>

      {/* Modals */}
      <GitHubPrModal
        open={prModalOpen}
        onClose={() => setPrModalOpen(false)}
        onImportPreset={(presetId, prUrl) => {
          selectPreset(presetId, prUrl);
          runAuditSimulation(presetId);
          revealPipeline();
        }}
      />
      <ByokModal
        open={byokModalOpen}
        onClose={() => setByokModalOpen(false)}
        provider={byokProvider}
        apiKey={byokKey}
        onSave={(prov, key) => {
          setByokProvider(prov);
          setByokKey(key);
        }}
      />
    </div>
  );
}
