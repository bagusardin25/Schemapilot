import { z } from "zod";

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

export interface LockHazard {
  id: string;
  statement: string;
  lockMode: "ACCESS EXCLUSIVE" | "SHARE" | "SHARE UPDATE EXCLUSIVE" | "ROW EXCLUSIVE";
  severity: "critical" | "high" | "medium";
  impact: string;
  remediation: string;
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
}

export interface PresetScenario {
  id: string;
  slug: string;
  title: string;
  shortTitle: string;
  category: "Lock Disaster" | "Analytics Bottleneck" | "Unsafe Migration" | "Index Strategy" | "JSONB Tuning" | "Enum Safety";
  severity: "CRITICAL" | "HIGH";
  featured: boolean;
  rowsCount: number;
  headlineMetric: string;
  description: string;
  tags: string[];
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  samplePrUrl: string;
  report: AuditReport;
}

export const AuditRequestSchema = z.object({
  presetId: z.string().optional(),
  schemaSql: z.string().min(10, "Schema DDL is required").max(50000),
  migrationSql: z.string().min(5, "Proposed migration SQL is required").max(50000),
  workloadSql: z.string().min(5, "Workload queries are required").max(50000),
  prUrl: z.string().url().optional().or(z.literal("")),
});

export type AuditRequestInput = z.infer<typeof AuditRequestSchema>;
