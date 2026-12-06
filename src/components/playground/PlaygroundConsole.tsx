"use client";

import React, { useEffect, useRef, useState } from "react";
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
  GitPullRequest,
  History,
  Info,
  KeyRound,
  Loader2,
  Play,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Undo2,
  XCircle,
} from "lucide-react";
import { PRESET_SCENARIOS, getPresetById } from "@/lib/presets";
import type { AgentId, AgentStatus, AuditReport, GateId, GateStatus } from "@/lib/types";
import type { PrDiffResult } from "@/server/github";
import { cn, copyText, formatNum } from "@/lib/utils";
import { WRITE_BUDGET_CHOICES, WRITE_BUDGET_DEFAULT_PCT } from "@/lib/write-budget";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { StatTile } from "@/components/ui/StatTile";
import { TabList, tabPanelProps, type TabItem } from "@/components/ui/Tabs";
import { AgentPipelineDAG } from "./AgentPipelineDAG";
import { EquivalenceTable } from "./EquivalenceTable";
import { ExplainTreeDiff } from "./ExplainTreeDiff";
import { ByokModal, GitHubPrModal, type ByokProvider } from "./Modals";
import { useLiveAudit, type SqlField } from "./useLiveAudit";
import { loadLocalReport } from "@/lib/local-reports";
import { contractPhaseLabel, expandPhaseLabel, sqlBundle } from "@/components/report/patch-sql";
import { bufferHeadline, readHeadline, writeHeadline } from "@/components/report/headline";
import { LoopEvidence } from "@/components/report/LoopEvidence";

const PASSED_AGENTS: Record<AgentId, AgentStatus> = {
  profiler: "passed",
  seeder: "passed",
  lock_auditor: "passed",
  optimizer: "passed",
  synthesizer: "passed",
};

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

type EditorTab = "schema" | "migration" | "workload";
type ProofTab = "performance" | "migration" | "equivalence" | "export";

const EDITOR_TABS: TabItem<EditorTab>[] = [
  { id: "schema", label: "Schema" },
  { id: "migration", label: "Migration" },
  { id: "workload", label: "Workload" },
];

const FIELD_TAB: Record<SqlField, EditorTab> = {
  schemaSql: "schema",
  migrationSql: "migration",
  workloadSql: "workload",
};

const PROOF_TABS: TabItem<ProofTab>[] = [
  { id: "performance", label: "Performance" },
  { id: "migration", label: "Migration" },
  { id: "equivalence", label: "Equivalence" },
  { id: "export", label: "PR review" },
];

const TOOLBAR_BUTTON =
  "inline-flex min-h-10 items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors sm:min-h-9";

const EDITOR_LINE_HEIGHT_PX = 24;

/** Gate lights of a finished report (recorded showcases without per-gate records passed all three). */
function gateStatusesOf(report: AuditReport): Record<GateId, GateStatus> {
  if (!report.gates?.length) {
    return report.status === "partial"
      ? IDLE_GATES
      : { lock_safety: "passed", semantic_equivalence: "passed", workload_benchmark: "passed" };
  }
  const out = { ...IDLE_GATES };
  for (const g of report.gates) out[g.gate] = g.passed ? "passed" : "rejected";
  return out;
}

function gatePassed(report: AuditReport, gate: GateId): boolean {
  const g = report.gates?.find((x) => x.gate === gate);
  return g ? g.passed : report.status !== "partial";
}

/** The four headline figures of a proof. A figure the audit could not measure shows a dash and why. */
function HeadlineTiles({ report, remainingHazards }: { report: AuditReport; remainingHazards: number | undefined }) {
  const read = readHeadline(report);
  const buffers = bufferHeadline(report);
  const write = writeHeadline(report);
  const lockSafe = gatePassed(report, "lock_safety");
  const foundLocks = remainingHazards !== undefined ? report.summary.locksEliminated + remainingHazards : report.summary.locksEliminated;
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <StatTile tone={read.measured ? "ok" : "neutral"} label={read.label} value={read.value} note={read.note} />
      <StatTile tone="violet" label={buffers.label} value={buffers.value} note={buffers.note} />
      <StatTile
        tone={write.measured ? "amber" : "neutral"}
        label={write.label}
        value={write.value}
        note={write.note}
        noteOk={write.ok}
      />
      <StatTile
        tone={lockSafe && remainingHazards === 0 ? "neutral" : "bad"}
        label="Blocking locks"
        value={`${foundLocks} → ${remainingHazards ?? "?"}`}
        note={lockSafe ? "Zero-downtime safe" : remainingHazards === 0 ? "Gate 1 rejected" : "Blocking hazards remain"}
        noteOk={lockSafe && remainingHazards === 0}
      />
    </dl>
  );
}

/** Concise self-correction summary for a recorded run that rejected an earlier iteration. */
function recordedRetryBanner(report: AuditReport): string | null {
  const rejected = report.iterationHistory?.find((h) => !h.passed);
  if (!rejected) return null;
  const failedGate = rejected.gates.find((g) => !g.passed);
  const reason = failedGate?.reason ? ` — ${failedGate.reason}.` : ".";
  const final = report.iterationHistory?.[report.iterationHistory.length - 1];
  const outcome = final?.passed ? ` Resolved in iteration ${final.iteration}/${report.maxIterations}.` : "";
  return `Iteration ${rejected.iteration}/${report.maxIterations} rejected${reason}${outcome}`;
}

interface PrImportSummary {
  title: string;
  ref: string;
  source: PrDiffResult["source"];
  schemaSource: PrDiffResult["schemaSource"];
  migrationFiles: number;
  warnings: string[];
}

const SCHEMA_SOURCE_LABEL: Record<PrDiffResult["schemaSource"], string> = {
  pr_file: "schema snapshot in the PR (base revision)",
  repo_snapshot: "schema snapshot in the repository",
  migration_history: "earlier migrations replayed in order",
  preset: "bundled preset",
  none: "not found",
};

export function PlaygroundConsole() {
  const searchParams = useSearchParams();
  const initialPreset = getPresetById(searchParams.get("preset"));

  const [selectedPresetId, setSelectedPresetId] = useState(initialPreset.id);
  const [schemaSql, setSchemaSql] = useState(initialPreset.schemaSql);
  const [migrationSql, setMigrationSql] = useState(initialPreset.migrationSql);
  const [workloadSql, setWorkloadSql] = useState(initialPreset.workloadSql);
  const [linkedPrUrl, setLinkedPrUrl] = useState<string>("");
  const [prImport, setPrImport] = useState<PrImportSummary | null>(null);
  const [loadedFromReport, setLoadedFromReport] = useState<string | null>(null);

  const [editorTab, setEditorTab] = useState<EditorTab>("migration");
  const [proofTab, setProofTab] = useState<ProofTab>("performance");

  const [prModalOpen, setPrModalOpen] = useState(false);
  const [byokModalOpen, setByokModalOpen] = useState(false);
  const [byokProvider, setByokProvider] = useState<ByokProvider>("gemini");
  const [byokKey, setByokKey] = useState("");
  // Gate 3's write budget for the next run; the default is not sent, so the server's applies.
  const [writeBudget, setWriteBudget] = useState<number>(WRITE_BUDGET_DEFAULT_PCT);

  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  // Short progress messages for screen readers (visually hidden live region).
  const [liveMessage, setLiveMessage] = useState("");

  const { state: audit, start, cancel, reset } = useLiveAudit();

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pipelineRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const autorunRef = useRef(false);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const selectedPreset = getPresetById(selectedPresetId);
  const recorded = selectedPreset.report;
  const live = audit.phase !== "idle";
  const running = audit.phase === "starting" || audit.phase === "queued" || audit.phase === "running";

  const edited =
    schemaSql !== selectedPreset.schemaSql ||
    migrationSql !== selectedPreset.migrationSql ||
    workloadSql !== selectedPreset.workloadSql;
  // The recorded run only stands for the unedited preset: edited SQL or an imported PR shows an
  // idle pipeline until it has been proven by a run of its own.
  const showRecorded = !live && !edited;
  const activeReport: AuditReport | null = live ? audit.report : showRecorded ? recorded : null;
  // Inputs the current live run was started with: editing afterwards makes its results stale.
  const [runInputs, setRunInputs] = useState<{ schemaSql: string; migrationSql: string; workloadSql: string } | null>(null);
  const staleRun =
    live &&
    runInputs !== null &&
    (runInputs.schemaSql !== schemaSql || runInputs.migrationSql !== migrationSql || runInputs.workloadSql !== workloadSql);

  /** On the stacked phone/tablet layout the pipeline sits below the editor: bring it into view. */
  function revealPipeline() {
    if (window.matchMedia("(min-width: 1024px)").matches) return;
    pipelineRef.current?.scrollIntoView({ block: "start" });
  }

  function runAudit(input?: { presetId?: string; schemaSql: string; migrationSql: string; workloadSql: string; prUrl?: string }) {
    const body = input ?? {
      presetId: selectedPresetId,
      schemaSql,
      migrationSql,
      workloadSql,
      prUrl: linkedPrUrl || undefined,
    };
    setRunInputs({ schemaSql: body.schemaSql, migrationSql: body.migrationSql, workloadSql: body.workloadSql });
    const budget = writeBudget === WRITE_BUDGET_DEFAULT_PCT ? {} : { writeBudgetPct: writeBudget };
    void start({ ...body, ...budget }, byokKey || undefined, byokKey ? byokProvider : undefined);
    revealPipeline();
  }

  // Entry points: ?report=<id> loads a saved audit's inputs (from the server's store, else the
  // copy this browser kept); ?autorun=1 starts right away.
  useEffect(() => {
    if (autorunRef.current) return;
    autorunRef.current = true;
    const reportId = searchParams.get("report");
    const autorun = searchParams.get("autorun") === "1";
    const openImport = searchParams.get("import") === "1";
    if (openImport) setPrModalOpen(true);
    if (reportId) {
      void (async () => {
        const res = await fetch(`/api/audits/${encodeURIComponent(reportId)}`, { cache: "no-store" }).catch(() => null);
        const body = res?.ok ? ((await res.json().catch(() => null)) as { report?: AuditReport | null } | null) : null;
        const report = body?.report ?? loadLocalReport(reportId);
        const inputs = report?.inputs;
        if (!inputs) return;
        const preset = PRESET_SCENARIOS.find((p) => p.id === report?.presetId);
        if (preset) setSelectedPresetId(preset.id);
        setSchemaSql(inputs.schemaSql);
        setMigrationSql(inputs.migrationSql);
        setWorkloadSql(inputs.workloadSql);
        setLinkedPrUrl(report?.prUrl ?? "");
        setLoadedFromReport(reportId);
        if (autorun) {
          setRunInputs({ schemaSql: inputs.schemaSql, migrationSql: inputs.migrationSql, workloadSql: inputs.workloadSql });
          void start({ presetId: preset?.id, ...inputs, prUrl: report?.prUrl || undefined }, undefined);
          revealPipeline();
        }
      })();
    } else if (autorun) {
      runAudit({
        presetId: initialPreset.id,
        schemaSql: initialPreset.schemaSql,
        migrationSql: initialPreset.migrationSql,
        workloadSql: initialPreset.workloadSql,
      });
    }
    // Runs once on mount: the query string is only an entry-point instruction.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Screen-reader progress announcements.
  useEffect(() => {
    if (audit.phase === "starting") setLiveMessage("Audit started.");
    else if (audit.phase === "queued") setLiveMessage(`Sandboxes are busy. Queued at position ${audit.queuePosition}.`);
    else if (audit.phase === "completed")
      setLiveMessage(audit.report?.status === "partial" ? "Audit finished with a partial proof." : "Audit complete. All three gates passed.");
    else if (audit.phase === "error" || audit.phase === "cancelled") setLiveMessage(audit.error ?? "Audit stopped.");
    else if (audit.problem) setLiveMessage(audit.problem.message);
  }, [audit.phase, audit.queuePosition, audit.report, audit.error, audit.problem]);

  useEffect(() => {
    if (audit.rejectionBanner) setLiveMessage(audit.rejectionBanner);
  }, [audit.rejectionBanner]);

  function selectPreset(presetId: string, prUrl = "") {
    const p = getPresetById(presetId);
    reset();
    setSelectedPresetId(p.id);
    setSchemaSql(p.schemaSql);
    setMigrationSql(p.migrationSql);
    setWorkloadSql(p.workloadSql);
    setLinkedPrUrl(prUrl);
    setPrImport(null);
    setLoadedFromReport(null);
  }

  function resetEdits() {
    setSchemaSql(selectedPreset.schemaSql);
    setMigrationSql(selectedPreset.migrationSql);
    setWorkloadSql(selectedPreset.workloadSql);
    setPrImport(null);
    setLoadedFromReport(null);
  }

  function handlePrImported(r: PrDiffResult) {
    if (r.source === "sample" && r.presetId) {
      const p = getPresetById(r.presetId);
      selectPreset(p.id, r.prUrl);
      setPrImport({ title: r.pr.title, ref: `${r.pr.repo}#${r.pr.number}`, source: r.source, schemaSource: r.schemaSource, migrationFiles: 0, warnings: r.warnings });
      runAudit({ presetId: p.id, schemaSql: p.schemaSql, migrationSql: p.migrationSql, workloadSql: p.workloadSql, prUrl: r.prUrl });
      return;
    }
    reset();
    setLoadedFromReport(null);
    setSchemaSql(r.schemaSql || "-- The schema before this PR could not be reconstructed.\n-- Paste the CREATE TABLE statements of the tables the migration touches.\n");
    setMigrationSql(r.migrationSql || "-- No .sql migration file was found in this PR.\n");
    setWorkloadSql(
      r.workloadSql ||
        "-- Add the hot queries this migration should serve (up to 8 statements), e.g.\n-- SELECT id, status FROM orders WHERE customer_id = 42 ORDER BY created_at DESC LIMIT 20;\n"
    );
    setLinkedPrUrl(r.prUrl);
    setPrImport({
      title: r.pr.title,
      ref: `${r.pr.repo}#${r.pr.number}`,
      source: r.source,
      schemaSource: r.schemaSource,
      migrationFiles: r.files.filter((f) => f.role === "migration").length,
      warnings: r.warnings,
    });
    setEditorTab(!r.workloadSql ? "workload" : !r.schemaSql ? "schema" : "migration");
  }

  /** Opens the editor tab of a rejected field and selects the offending line. */
  function showProblemLine(field: SqlField, line?: number | null) {
    setEditorTab(FIELD_TAB[field]);
    requestAnimationFrame(() => {
      const el = editorRef.current;
      if (!el) return;
      el.focus();
      if (!line) return;
      const lines = el.value.split("\n");
      const startIdx = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
      el.setSelectionRange(startIdx, startIdx + (lines[line - 1]?.length ?? 0));
      el.scrollTop = Math.max(0, (line - 3) * EDITOR_LINE_HEIGHT_PX);
    });
  }

  async function handleCopyMarkdown() {
    if (!activeReport) return;
    const ok = await copyText(activeReport.prReviewMarkdown);
    setCopyState(ok ? "copied" : "failed");
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState("idle"), 1800);
  }

  /** One file: the forward scripts as runnable SQL, the rollback commented out (see sqlBundle). */
  function handleDownloadSql() {
    if (!activeReport) return;
    const blob = new Blob([sqlBundle(activeReport)], { type: "text/sql;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeReport.id}-${activeReport.status === "partial" ? "partial" : "verified"}.sql`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const activeSqlValue = editorTab === "schema" ? schemaSql : editorTab === "migration" ? migrationSql : workloadSql;

  const setActiveSqlValue = (val: string) => {
    if (editorTab === "schema") setSchemaSql(val);
    else if (editorTab === "migration") setMigrationSql(val);
    else setWorkloadSql(val);
  };

  const activeEditorLabel = EDITOR_TABS.find((t) => t.id === editorTab)?.label ?? "SQL";

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !running) {
      e.preventDefault();
      runAudit();
    }
  }

  // What the pipeline panel shows: the live run, the selected preset's recorded run, or (edited
  // inputs, imported PR) an idle pipeline waiting for its first run.
  const view = live
    ? {
        stage: audit.stage,
        agents: audit.agents,
        gates: audit.gates,
        iteration: audit.iteration,
        maxIterations: audit.maxIterations,
        rowsSeeded: audit.rowsSeeded,
        activeModel: audit.activeModel,
        elapsedMs: audit.elapsedMs,
        totalTokens: audit.totalTokens,
        rejectionBanner: audit.rejectionBanner,
        traceLogs: audit.traceLogs,
      }
    : showRecorded
      ? {
          stage: "completed" as const,
          agents: recorded.status === "partial" ? { ...PASSED_AGENTS, optimizer: "error" as const } : PASSED_AGENTS,
          gates: gateStatusesOf(recorded),
          iteration: recorded.iterations,
          maxIterations: recorded.maxIterations,
          rowsSeeded: recorded.rowsSeeded,
          activeModel: recorded.primaryModel,
          elapsedMs: recorded.totalDurationMs,
          totalTokens: recorded.totalTokens,
          rejectionBanner: recordedRetryBanner(recorded),
          traceLogs: recorded.traceLogs,
        }
      : {
          stage: "idle" as const,
          agents: IDLE_AGENTS,
          gates: IDLE_GATES,
          iteration: 0,
          maxIterations: recorded.maxIterations,
          rowsSeeded: 0,
          activeModel: "—",
          elapsedMs: 0,
          totalTokens: 0,
          rejectionBanner: null,
          traceLogs: [],
        };

  const problem = audit.problem;
  const remainingHazards = activeReport?.remainingHazards ?? (activeReport?.status === "partial" ? undefined : 0);
  const readProofs = activeReport?.queryProofs.filter((q) => q.type !== "WRITE") ?? [];
  const allReadsMatched = readProofs.every((q) => q.matched && q.beforeHash !== "error");
  // Gate 2 also compares table fingerprints and WRITE receipts, so its banner follows the gate's
  // own verdict; matching READ hashes alone do not make it pass.
  const gate2 = activeReport?.gates?.find((g) => g.gate === "semantic_equivalence");
  const gate2Passed = activeReport ? gatePassed(activeReport, "semantic_equivalence") : false;
  const anyProofFailed = activeReport?.queryProofs.some((q) => !q.matched) ?? false;
  // Recorded gate reasons carry no closing full stop; add one when a sentence follows.
  const asSentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

  return (
    <div className="pb-16 pt-6">
      <div className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-8">
        <p role="status" className="sr-only">
          {liveMessage}
        </p>

        {/* Top Console Toolbar */}
        <div className="mb-5 flex flex-wrap items-end justify-between gap-x-6 gap-y-3 border-b border-line pb-5">
          <div className="order-1 min-w-0">
            <h1 className="text-xl font-semibold tracking-[-0.02em] text-fg">Audit playground</h1>
            <p className="mt-1 hidden text-sm text-fg-muted sm:block">
              Pick a recorded scenario or paste your own SQL, then run the audit in a fresh sandbox.
            </p>
          </div>

          {/* Preset Switcher Pills */}
          <div
            role="group"
            aria-label="Preset scenarios"
            className="order-3 flex w-full min-w-0 basis-full flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center"
          >
            <span className="text-xs text-fg-subtle sm:mr-1">Scenario</span>
            {/* One swipeable row on phones (keeps the editor and Run button on the first
                screen); from `sm` the buttons join the wrapping toolbar row. */}
            <div className="-mx-3.5 -my-1 flex gap-2 overflow-x-auto px-3.5 py-1 [scrollbar-width:none] sm:contents [&::-webkit-scrollbar]:hidden">
              {PRESET_SCENARIOS.map((preset) => {
                const active = !prImport && !loadedFromReport && preset.id === selectedPresetId;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    aria-pressed={active}
                    disabled={running}
                    title={running ? "Stop the running audit to switch presets" : undefined}
                    onClick={() => selectPreset(preset.id)}
                    className={cn(
                      TOOLBAR_BUTTON,
                      "shrink-0 whitespace-nowrap border disabled:cursor-not-allowed disabled:opacity-60",
                      active
                        ? "border-fg/25 bg-fg/[0.07] text-fg"
                        : "border-line bg-transparent text-fg-muted hover:border-line-strong hover:text-fg"
                    )}
                  >
                    {preset.shortTitle}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Utilities (PR Import, BYOK) */}
          <div className="order-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-haspopup="dialog"
              disabled={running}
              title={running ? "Stop the running audit to import a PR" : undefined}
              onClick={() => setPrModalOpen(true)}
              className={cn(
                TOOLBAR_BUTTON,
                "btn-secondary disabled:cursor-not-allowed"
              )}
            >
              <GitPullRequest className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
              <span>Import pull request</span>
            </button>

            <button
              type="button"
              aria-haspopup="dialog"
              onClick={() => setByokModalOpen(true)}
              className={cn(
                TOOLBAR_BUTTON,
                byokKey
                  ? "tinted tone-ok tone-text"
                  : "btn-secondary"
              )}
            >
              <KeyRound className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
              <span>{byokKey ? `Own key · ${byokProvider}` : "Use your own key"}</span>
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
                  <h2 id="workbench-heading" className="text-sm font-medium text-fg">
                    SQL inputs
                  </h2>
                </div>
                {linkedPrUrl && (
                  <span
                    title={linkedPrUrl}
                    className="badge shrink-0"
                  >
                    PR loaded
                  </span>
                )}
              </div>

              {prImport && (
                <div className="mt-3 rounded-lg border border-line bg-surface-2 p-3 text-xs leading-relaxed text-fg">
                  <p className="font-semibold">
                    <span className="font-mono-code text-fg-muted">{prImport.ref}</span> · {prImport.title}
                  </p>
                  {prImport.source === "github" && (
                    <p className="mt-1 text-fg-muted">
                      {prImport.migrationFiles} migration file{prImport.migrationFiles === 1 ? "" : "s"} imported · schema from{" "}
                      {SCHEMA_SOURCE_LABEL[prImport.schemaSource]}
                    </p>
                  )}
                  {prImport.warnings.length > 0 && (
                    <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-fg-muted">
                      {prImport.warnings.map((w) => (
                        <li key={w}>{w}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {loadedFromReport && !prImport && (
                <p className="mt-3 flex items-start gap-2 rounded-lg border border-line bg-surface-2 p-3 text-xs text-fg">
                  <History className="mt-0.5 h-3.5 w-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
                  <span>
                    Inputs loaded from report <code className="font-mono-code font-semibold">{loadedFromReport}</code>.
                  </span>
                </p>
              )}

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
                  ref={editorRef}
                  aria-label={`${activeEditorLabel} (editable SQL)`}
                  value={activeSqlValue}
                  onChange={(e) => setActiveSqlValue(e.target.value)}
                  onKeyDown={handleEditorKeyDown}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  className="field block h-[clamp(176px,calc(100svh-544px),320px)] resize-none p-4 font-mono-code text-base leading-6 sm:h-[320px] sm:text-[13px] lg:h-[clamp(240px,calc(100svh-512px),640px)]"
                />
                <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono-code text-[11px] text-fg-subtle">
                  <span>
                    {activeSqlValue.split("\n").length} lines · {(new Blob([activeSqlValue]).size / 1000).toFixed(1)} / 50 KB
                  </span>
                  {edited && (
                    <span className="inline-flex items-center gap-2">
                      <span className="font-medium text-amber-tint">Edited</span>
                      <button
                        type="button"
                        onClick={resetEdits}
                        className="inline-flex items-center gap-1 rounded font-medium text-fg underline decoration-line-strong underline-offset-2 hover:decoration-current"
                      >
                        <Undo2 className="h-3 w-3" aria-hidden="true" />
                        Reset to preset
                      </button>
                    </span>
                  )}
                </div>
              </div>

              {/* Gate 3 write budget for the next run */}
              <div className="mt-3 flex items-center justify-between gap-3">
                <p id="write-budget-label" className="min-w-0 text-xs leading-relaxed text-fg-subtle">
                  <span className="font-medium text-fg">Write budget</span>
                  <span> · Gate 3 limit</span>
                  <span className="sr-only">: a patch that raises the per-row write cost by more than this is rejected</span>
                </p>
                <div role="group" aria-labelledby="write-budget-label" className="flex shrink-0 gap-1.5">
                  {WRITE_BUDGET_CHOICES.map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      aria-pressed={writeBudget === pct}
                      disabled={running}
                      onClick={() => setWriteBudget(pct)}
                      className={cn(
                        "min-h-9 rounded-lg border px-2.5 py-1.5 font-mono-code text-xs transition-colors disabled:opacity-60",
                        writeBudget === pct
                          ? "border-fg/25 bg-fg/[0.07] text-fg"
                          : "border-line text-fg-muted hover:border-line-strong hover:text-fg"
                      )}
                    >
                      +{pct}%
                    </button>
                  ))}
                </div>
              </div>

              {/* Primary Execution Action */}
              <div className="mt-3 flex items-stretch gap-2.5">
                <button
                  type="button"
                  disabled={running}
                  onClick={() => runAudit()}
                  className="primary-cta flex min-h-12 flex-1 items-center justify-center gap-2 px-5 py-3 text-sm disabled:opacity-70"
                >
                  {running ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      <span>
                        {audit.phase === "queued"
                          ? `Queued · position ${audit.queuePosition}`
                          : "Running in the sandbox…"}
                      </span>
                    </>
                  ) : (
                    <>
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                      <span>Run audit</span>
                    </>
                  )}
                </button>
                {running && (
                  <button
                    type="button"
                    onClick={() => void cancel()}
                    className="btn-secondary min-h-12 shrink-0 px-4 text-sm disabled:opacity-60"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    <span>Stop</span>
                  </button>
                )}
              </div>

              {problem && (
                <div role="alert" className="tinted tone-bad mt-3 rounded-xl p-3.5 text-xs leading-relaxed">
                  <p className="flex items-start gap-2 text-fg">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-bad" aria-hidden="true" />
                    <span className="wrap-anywhere">{problem.message}</span>
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-2 pl-6">
                    {problem.field && (
                      <button
                        type="button"
                        onClick={() => showProblemLine(problem.field!, problem.line)}
                        className="btn-secondary min-h-9 px-3 py-1.5 text-xs"
                      >
                        {problem.line ? `Show line ${problem.line}` : "Open in editor"}
                      </button>
                    )}
                    {problem.status === 429 && problem.byokAvailable && (
                      <button
                        type="button"
                        onClick={() => setByokModalOpen(true)}
                        className="primary-cta inline-flex min-h-9 items-center gap-1.5 px-3 py-1.5 text-xs"
                      >
                        <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                        Use your own model key
                      </button>
                    )}
                    {(problem.status === 503 || problem.status === 0) && (
                      <button type="button" onClick={() => runAudit()} className="btn-secondary min-h-9 px-3 py-1.5 text-xs">
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        Try again
                      </button>
                    )}
                  </div>
                </div>
              )}

              <p className="mt-3 text-center text-xs leading-relaxed text-fg-subtle">
                Fresh in-memory PGlite sandbox per run · nothing touches your database
                <span className="hidden pointer-fine:inline"> · Ctrl/⌘ + Enter to run</span>
              </p>
            </section>
          </div>

          {/* RIGHT PANE (7 cols): Live DAG + 4 Proof Tabs */}
          <div className="min-w-0 space-y-5 lg:col-span-7">
            <div ref={pipelineRef} className="scroll-mt-24">
              <AgentPipelineDAG
                stage={view.stage}
                agentStatuses={view.agents}
                gateStatuses={view.gates}
                iteration={view.iteration}
                maxIterations={view.maxIterations}
                rowsSeeded={view.rowsSeeded}
                activeModel={view.activeModel}
                elapsedMs={view.elapsedMs}
                totalTokens={view.totalTokens}
                rejectionBanner={view.rejectionBanner}
                traceLogs={view.traceLogs}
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
                    className="inline-flex min-h-9 items-center gap-1.5 rounded text-[13px] font-medium text-fg-muted transition-colors hover:text-fg"
                  >
                    <span>Open report</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </Link>
                )}
              </div>

              {activeReport && (
                <div className="mt-3 flex flex-wrap items-center gap-2.5 text-xs">
                  {activeReport.status === "partial" ? (
                    <span className="badge tinted tone-amber">
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      Partial proof · not every gate passed
                    </span>
                  ) : (
                    <span className="badge tinted tone-ok">
                      <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                      Verified · 3 of 3 gates passed
                    </span>
                  )}
                  <span className="text-fg-subtle">
                    {live
                      ? `Live run · ${activeReport.mode === "deterministic" ? "deterministic engine" : activeReport.mode === "hybrid" ? "LLM + deterministic fallback" : "LLM agents"}`
                      : "Recorded run of this preset"}
                  </span>
                  {staleRun && (
                    <span className="badge tinted tone-amber">
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                      Inputs edited since this run · run again to prove them
                    </span>
                  )}
                </div>
              )}

              {/* Tab Content */}
              <div {...tabPanelProps("proof", proofTab)} className="mt-4">
                {!activeReport ? (
                  audit.phase === "idle" ? (
                    <div className="flex min-h-[290px] flex-col items-center justify-center gap-3 text-center">
                      <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-surface-2 text-fg-muted">
                        {prImport ? (
                          <GitPullRequest className="h-5 w-5" aria-hidden="true" />
                        ) : (
                          <FileCode2 className="h-5 w-5" aria-hidden="true" />
                        )}
                      </div>
                      <p className="text-[15px] font-medium text-fg">
                        {prImport ? `Ready to prove ${prImport.ref}` : "Ready to prove your edited SQL"}
                      </p>
                      <p className="max-w-md text-[13px] leading-relaxed text-fg-muted">
                        {prImport
                          ? "No proof exists for this pull request yet. Run the audit to seed a fresh PGlite sandbox, scan its lock levels and benchmark the patch through all three gates."
                          : "The preset's recorded run no longer matches these inputs, so it is hidden. Run the audit to measure your schema, migration and workload in a fresh PGlite sandbox."}
                      </p>
                      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
                        <button type="button" onClick={() => runAudit()} className="primary-cta inline-flex min-h-10 items-center gap-2 px-4 py-2 text-[13px]">
                          <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                          Run audit
                        </button>
                        {!prImport && (
                          <button type="button" onClick={resetEdits} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
                            <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                            Restore preset &amp; its recorded run
                          </button>
                        )}
                      </div>
                    </div>
                  ) : audit.phase === "error" || audit.phase === "cancelled" ? (
                    <div className="flex min-h-[290px] flex-col items-center justify-center gap-3 text-center">
                      <div
                        className={cn(
                          "flex h-11 w-11 items-center justify-center rounded-xl",
                          audit.phase === "cancelled" ? "bg-fg/[0.06] text-fg-muted" : "tinted tone-bad text-bad"
                        )}
                      >
                        {audit.phase === "cancelled" ? (
                          <Square className="h-5 w-5" aria-hidden="true" />
                        ) : (
                          <XCircle className="h-6 w-6" aria-hidden="true" />
                        )}
                      </div>
                      <p className="text-[15px] font-medium text-fg">
                        {audit.phase === "cancelled" ? "Audit stopped" : "The audit could not finish"}
                      </p>
                      <p className="wrap-anywhere max-w-lg font-mono-code text-xs leading-relaxed text-fg-muted">{audit.error}</p>
                      <button type="button" onClick={() => runAudit()} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        Run again
                      </button>
                    </div>
                  ) : (
                    <div className="flex min-h-[290px] flex-col items-center justify-center gap-3 text-center">
                      <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-line bg-surface-2 text-fg-muted">
                        <Loader2 className="h-6 w-6 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                      </div>
                      <p className="text-[15px] font-medium text-fg">
                        {audit.phase === "queued"
                          ? `Queued at position ${audit.queuePosition}`
                          : audit.phase === "completed"
                            ? "Loading the proof report…"
                            : "Verifying in the sandbox…"}
                      </p>
                      <p className="max-w-md text-[13px] leading-relaxed text-fg-muted">
                        {audit.phase === "queued"
                          ? "Every sandbox is busy with another audit. Yours starts automatically when one frees up."
                          : "Seeding skewed rows, scanning AST lock levels, computing SHA-256 rowset digests, and comparing EXPLAIN (ANALYZE, BUFFERS)."}
                      </p>
                    </div>
                  )
                ) : (
                  <>
                    {/* TAB 1: PERFORMANCE PROOF */}
                    {proofTab === "performance" && (
                      <div className="space-y-4">
                        {/* 4 Big KPI Proof Cards */}
                        <HeadlineTiles report={activeReport} remainingHazards={remainingHazards} />

                        {activeReport.executiveSummary && (
                          <p className="rounded-lg border border-line bg-surface-2 p-4 text-[13px] leading-relaxed text-fg-muted">
                            {activeReport.executiveSummary}
                          </p>
                        )}

                        <LoopEvidence report={activeReport} className="rounded-lg border border-line bg-surface p-4" />

                        {activeReport.queryProofs.length > 0 ? (
                          <ExplainTreeDiff
                            beforeTree={activeReport.beforeExplainTree}
                            afterTree={activeReport.afterExplainTree}
                            queryProofs={activeReport.queryProofs}
                            targetQueryId={activeReport.targetQueryId}
                          />
                        ) : (
                          <p className="flex items-start gap-2.5 rounded-lg border border-line bg-surface p-4 text-[13px] leading-relaxed text-fg-muted">
                            <Info className="mt-0.5 h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
                            <span>
                              This audit ran without a workload, so there is no execution plan or latency to compare. It covers
                              lock safety, the migrated data and the rollback. Add queries on the Workload tab to benchmark reads
                              and writes.
                            </span>
                          </p>
                        )}
                      </div>
                    )}

                    {/* TAB 2: ZERO-DOWNTIME MIGRATION DIFF */}
                    {proofTab === "migration" && (
                      <div className="space-y-4">
                        {/* Lock Hazard Cards */}
                        {activeReport.lockHazards.length === 0 ? (
                          <p className="tinted tone-ok flex items-start gap-2 rounded-lg p-3.5 text-[13px] text-fg">
                            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
                            No blocking lock hazard in the migration as written.
                          </p>
                        ) : (
                          <ul className="space-y-2">
                            {activeReport.lockHazards.map((hazard) => (
                              <li key={hazard.id} className="tone-bad rounded-lg border border-line bg-surface p-4">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="tone-text inline-flex items-center gap-1.5 font-mono-code text-xs font-medium">
                                    <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                    {hazard.lockMode} lock{hazard.rule ? ` · ${hazard.rule}` : ""}
                                  </span>
                                  <span className="badge tinted capitalize">
                                    {hazard.severity}
                                  </span>
                                </div>
                                <p className="wrap-anywhere mt-1.5 font-mono-code text-xs text-fg">{hazard.statement}</p>
                                <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">{hazard.impact}</p>
                                {hazard.evidence && (
                                  <p className="mt-1.5 font-mono-code text-[11px] leading-relaxed text-fg-subtle">Evidence: {hazard.evidence}</p>
                                )}
                                <p className="mt-1.5 text-xs leading-relaxed text-ok">Fix: {hazard.remediation}</p>
                              </li>
                            ))}
                          </ul>
                        )}

                        {/* Side-by-Side Unsafe vs Safe Expand-Contract */}
                        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                          <SqlCodeBlock
                            title="Before · migration as written"
                            badge={activeReport.lockHazards.length ? "Blocking locks" : "No blocking locks"}
                            badgeTone={activeReport.lockHazards.length ? "danger" : "emerald"}
                            code={activeReport.beforeMigrationSql}
                          />
                          <SqlCodeBlock
                            title={`After · ${expandPhaseLabel(activeReport.expandMigrationSql)}`}
                            badge={gatePassed(activeReport, "lock_safety") ? "Verified safe" : "Not verified"}
                            badgeTone={gatePassed(activeReport, "lock_safety") ? "emerald" : "danger"}
                            code={activeReport.expandMigrationSql}
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                          <SqlCodeBlock
                            title={`After · ${contractPhaseLabel(activeReport.contractMigrationSql)}`}
                            badge="Non-blocking"
                            badgeTone="neutral"
                            code={activeReport.contractMigrationSql}
                          />
                          <SqlCodeBlock
                            title="Rollback · replayed in the sandbox"
                            badge={gatePassed(activeReport, "lock_safety") ? "Rollback verified" : "Rollback unverified"}
                            badgeTone={gatePassed(activeReport, "lock_safety") ? "emerald" : "danger"}
                            code={activeReport.rollbackSql}
                          />
                        </div>
                      </div>
                    )}

                    {/* TAB 3: SHA-256 EQUIVALENCE RECEIPT */}
                    {proofTab === "equivalence" && (
                      <div className="space-y-4">
                        {gate2Passed ? (
                          <div className="tinted tone-ok flex items-start gap-3 rounded-xl p-3.5">
                            <ShieldCheck className="h-5 w-5 shrink-0 text-ok" aria-hidden="true" />
                            <p className="text-[13px] leading-relaxed">
                              <span className="tone-text font-medium">Gate 2 passed.</span>{" "}
                              <span className="text-fg">
                                {readProofs.length > 0 && allReadsMatched ? (
                                  <>
                                    {readProofs.length === 1 ? "The READ query returned" : `All ${readProofs.length} READ queries returned`}{" "}
                                    byte-for-byte identical canonical rowsets across {formatNum(activeReport.rowsSeeded)} seeded rows.
                                  </>
                                ) : (
                                  asSentence(gate2?.reason ?? "The patch is equivalent to the migration as written.")
                                )}
                              </span>
                            </p>
                          </div>
                        ) : (
                          <div className="tinted tone-bad flex items-start gap-3 rounded-xl p-3.5">
                            <XCircle className="h-5 w-5 shrink-0 text-bad" aria-hidden="true" />
                            <p className="wrap-anywhere text-[13px] leading-relaxed text-fg">
                              <span className="tone-text font-medium">
                                {gate2 ? "Gate 2 rejected this patch." : "Gate 2 has no recorded verdict for this run."}
                              </span>{" "}
                              {gate2
                                ? asSentence(gate2.reason ?? "The patch is not equivalent to the migration as written.")
                                : "Treat the receipts below as unproven."}
                              {anyProofFailed && " See the rows marked Mismatch or Incompatible."}
                            </p>
                          </div>
                        )}

                        {activeReport.queryProofs.length > 0 ? (
                          <EquivalenceTable queryProofs={activeReport.queryProofs} />
                        ) : (
                          <p className="rounded-lg border border-line bg-surface p-4 text-[13px] leading-relaxed text-fg-muted">
                            No query receipts: the audit ran without a workload. The table fingerprints above compare the
                            migrated data with the migration as written.
                          </p>
                        )}
                      </div>
                    )}

                    {/* TAB 4: PR REVIEW EXPORT */}
                    {proofTab === "export" && (
                      <div className="space-y-4">
                        <div className="flex flex-wrap items-center gap-2.5">
                          <button
                            type="button"
                            onClick={handleCopyMarkdown}
                            className="primary-cta inline-flex min-h-10 items-center gap-2 px-4 py-2 text-[13px]"
                          >
                            {copyState === "copied" ? (
                              <>
                                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>
                                  {copyState === "failed" ? "Copy failed — select the text below" : "Copy PR comment"}
                                </span>
                              </>
                            )}
                          </button>

                          <button type="button" onClick={handleDownloadSql} className="btn-secondary min-h-10 px-4 py-2 text-[13px]">
                            <Download className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
                            <span>Download .sql bundle</span>
                          </button>

                          <Link
                            href={`/reports/${activeReport.id}`}
                            className="btn-secondary min-h-10 px-4 py-2 text-[13px]"
                          >
                            <span>Open report</span>
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </Link>
                        </div>

                        <div
                          role="region"
                          aria-label="GitHub PR review comment (Markdown)"
                          tabIndex={0}
                          className="max-h-[440px] overflow-auto rounded-lg border border-line bg-sunken p-4 font-mono-code text-xs leading-relaxed text-fg"
                        >
                          <pre className="wrap-anywhere whitespace-pre-wrap">{activeReport.prReviewMarkdown}</pre>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>

              {!live && (
                <p className="mt-4 flex items-start gap-2 border-t border-line pt-3 text-xs leading-relaxed text-fg-subtle">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Press <strong className="text-fg-muted">Run audit</strong> to execute the whole closed loop live in a fresh
                    PGlite sandbox — every number on this panel is then measured again from scratch.
                  </span>
                </p>
              )}
            </section>
          </div>
        </div>
      </div>

      {/* Modals */}
      <GitHubPrModal open={prModalOpen} onClose={() => setPrModalOpen(false)} onImported={handlePrImported} />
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
