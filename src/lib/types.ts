import { z } from "zod";
import { WRITE_BUDGET_MAX_PCT, WRITE_BUDGET_MIN_PCT } from "./write-budget";

export type AuditStage =
  | "idle"
  | "profiling"
  | "seeding"
  | "baseline"
  | "lock_audit"
  | "optimizing"
  | "verifying"
  | "synthesizing"
  | "completed"
  | "error";

export type GateId =
  | "lock_safety"
  | "semantic_equivalence"
  | "workload_benchmark";

export type AgentId =
  | "profiler"
  | "seeder"
  | "lock_auditor"
  | "optimizer"
  | "synthesizer";

export type AgentStatus =
  | "idle"
  | "running"
  | "passed"
  | "retrying"
  | "error";

export type GateStatus = "idle" | "running" | "passed" | "rejected";

export interface ExplainPlanNode {
  nodeType: string;
  relation?: string;
  indexName?: string;
  actualTimeMs: number;
  actualRows: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  filter?: string;
  severity: "danger" | "warning" | "optimal";
  children?: ExplainPlanNode[];
}

export type LockMode =
  | "ACCESS EXCLUSIVE"
  | "EXCLUSIVE"
  | "SHARE ROW EXCLUSIVE"
  | "SHARE"
  | "SHARE UPDATE EXCLUSIVE"
  | "ROW EXCLUSIVE";

export interface LockHazard {
  id: string;
  statement: string;
  lockMode: LockMode;
  severity: "critical" | "high" | "medium";
  impact: string;
  remediation: string;
  /** Deterministic rule that fired (e.g. INDEX_NOT_CONCURRENT). */
  rule?: string;
  /** Measured evidence from replaying the original migration in the sandbox. */
  evidence?: string;
}

export interface QueryEquivalence {
  queryId: string;
  label: string;
  type: "READ" | "WRITE";
  beforeRows: number;
  afterRows: number;
  beforeHash: string;
  afterHash: string;
  matched: boolean;
  beforeMs: number;
  afterMs: number;
  beforeBuffers: number;
  afterBuffers: number;
  /** How the latency was measured (READ: median EXPLAIN ANALYZE; WRITE: batched replay). */
  method?: string;
  /** Extra context, e.g. "row order differs among ORDER BY ties". */
  note?: string;
  /** Optimized SQL actually executed for the "after" side, when it was rewritten. */
  optimizedSql?: string;
}

/** Result of one deterministic gate for one iteration. */
export interface GateVerdictRecord {
  gate: GateId;
  passed: boolean;
  reason?: string;
  metrics: Record<string, unknown>;
}

/** One pass of the closed loop: what the optimizer proposed and what the gates said. */
export interface IterationRecord {
  iteration: number;
  author: "llm" | "deterministic";
  model: string;
  strategy: string;
  passed: boolean;
  gates: GateVerdictRecord[];
  feedback?: string;
  durationMs: number;
}

export interface TraceLogEntry {
  id: string;
  timestamp: string;
  stage: AuditStage;
  agent: string;
  tool?: string;
  status: "info" | "ok" | "rejected" | "retry" | "fallback";
  durationMs?: number;
  tokens?: number;
  model?: string;
  message: string;
  detail?: string;
}

export interface AuditReport {
  id: string;
  presetId: string;
  title: string;
  createdAt: string;
  rowsSeeded: number;
  iterations: number;
  maxIterations: number;
  primaryModel: string;
  fallbackTriggered: boolean;
  totalDurationMs: number;
  totalTokens: number;
  summary: {
    beforeReadMs: number;
    afterReadMs: number;
    speedupMultiplier: number;
    bufferReductionPct: number;
    writeOverheadPct: number;
    locksEliminated: number;
    allGatesPassed: boolean;
  };
  lockHazards: LockHazard[];
  beforeMigrationSql: string;
  expandMigrationSql: string;
  contractMigrationSql: string;
  rollbackSql: string;
  beforeExplainTree: ExplainPlanNode;
  afterExplainTree: ExplainPlanNode;
  queryProofs: QueryEquivalence[];
  prReviewMarkdown: string;
  traceLogs: TraceLogEntry[];

  /* ---- Fields produced by the live backend (optional so recorded showcases still fit) ---- */
  /** verified = all 3 gates passed; partial = best attempt after max iterations. */
  status?: "verified" | "partial";
  /** Whether agents ran on an LLM or on the deterministic engine only. */
  mode?: "llm" | "deterministic" | "hybrid";
  /** Write-overhead budget Gate 3 enforced, in percent. */
  writeBudgetPct?: number;
  /** Workload query whose EXPLAIN trees are shown (the slowest baseline READ). */
  targetQueryId?: string;
  rowsByTable?: Record<string, number>;
  modelsUsed?: string[];
  prUrl?: string;
  executiveSummary?: string;
  rationale?: string;
  /** Final gate verdicts of the reported iteration. */
  gates?: GateVerdictRecord[];
  iterationHistory?: IterationRecord[];
  /** Blocking hazards still present in the final patch (0 when verified). */
  remainingHazards?: number;
  optimizedQueries?: { queryId: string; label: string; originalSql: string; optimizedSql: string }[];
  droppedIndexes?: { name: string; reason: string }[];
  inputs?: { schemaSql: string; migrationSql: string; workloadSql: string };
}

export interface PresetScenario {
  id: string;
  slug: string;
  title: string;
  shortTitle: string;
  category: "Lock Disaster" | "Analytics Bottleneck" | "Unsafe Migration" | "Index Strategy" | "JSONB Tuning" | "Enum Safety";
  severity: "CRITICAL" | "HIGH";
  featured: boolean;
  /** Seeding target: rows in the largest table of the sandbox (the recorded run's `rowsSeeded` adds the smaller tables). */
  rowsCount: number;
  headlineMetric: string;
  description: string;
  tags: string[];
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  /** Fictional PR the recorded run is filed under; the importer answers it from the bundled SQL. */
  samplePrUrl: string;
  /** Open pull request with this scenario in the public demo repository; imported from GitHub like any other PR. */
  livePrUrl: string;
  report: AuditReport;
}

export const AuditRequestSchema = z.object({
  presetId: z.string().max(80).optional(),
  schemaSql: z.string({ error: "Schema DDL is required" }).min(10, "Schema DDL is required").max(50000, "Schema DDL exceeds 50 KB"),
  migrationSql: z
    .string({ error: "Proposed migration SQL is required" })
    .min(5, "Proposed migration SQL is required")
    .max(50000, "Migration SQL exceeds 50 KB"),
  // Optional: without a workload the audit covers lock safety, the migrated data and the rollback.
  workloadSql: z.string().max(50000, "Workload SQL exceeds 50 KB").default(""),
  prUrl: z.string().url().optional().or(z.literal("")),
  // Optional: this audit's Gate 3 write budget, in percent of the per-row write cost. Without it
  // the server's own budget applies.
  writeBudgetPct: z.number().int().min(WRITE_BUDGET_MIN_PCT).max(WRITE_BUDGET_MAX_PCT).optional(),
});

export type AuditRequestInput = z.infer<typeof AuditRequestSchema>;
