import type { ExplainPlanNode, GateVerdictRecord, QueryEquivalence } from "@/lib/types";
import type { ToolName } from "@/lib/audit-events";
import type { ReadMeasurement, WriteMeasurement } from "./explain";
import type { LockFinding } from "./locks";
import type { Cutover } from "./rewrite";

/** A sandbox tool call, reported to the orchestrator for the live trace. */
export interface ToolEvent {
  tool: ToolName;
  durationMs: number;
  summary: string;
  ok: boolean;
  detail?: string;
}

export interface EngineHooks {
  onTool?: (e: ToolEvent) => void;
  /** Throws when the audit was cancelled; checked between expensive steps. */
  checkpoint?: () => void;
  /** Terminates any active verification sandbox immediately when the audit is cancelled. */
  signal?: AbortSignal;
}

export interface ProposedIndex {
  name: string;
  /** Qualified table name. */
  table: string;
  /** Every column the index touches (keys, INCLUDE, predicate). */
  columns: string[];
  /** Key columns in order when the index is a plain btree (no predicate, no expression key): it can then stand in for a foreign-key index. */
  plainKeys?: string[];
  /** CREATE INDEX CONCURRENTLY IF NOT EXISTS ... */
  sql: string;
  rollback: string;
  origin: "user" | "advisor" | "agent";
  /** A UNIQUE index decides which rows the table accepts: it is never traded for write cost. */
  unique?: boolean;
  reason: string;
  /** Advisor candidate key (absent for user indexes). */
  candidateKey?: string;
}

export interface OptimizedQuery {
  queryId: string;
  sql: string;
  note?: string;
}

/** What an optimizer (LLM or deterministic) hands to the gates. */
export interface PatchProposal {
  iteration: number;
  author: "llm" | "deterministic";
  model: string;
  strategy: string;
  expandSql: string;
  contractSql: string;
  rollbackSql: string;
  optimizedQueries: OptimizedQuery[];
  indexes: ProposedIndex[];
  droppedIndexes: { name: string; reason: string }[];
  rationale: string;
  notes: string[];
  /** Extra columns the patch is allowed to leave behind (`table.column`), e.g. swap legacy columns. */
  allowedExtraColumns: string[];
  /** Columns the patch swaps; Gate 1 rolls back rows written after each swap. */
  cutovers?: Cutover[];
  irreversible: string[];
  unresolved: string[];
  tokens?: number;
  latencyMs?: number;
}

export interface WhatIfResult {
  /** "user" for the migration's own indexes, otherwise the candidate key. */
  id: string;
  label: string;
  indexes: string[];
  buildMs: number;
  ok: boolean;
  error?: string;
  perQuery: Record<string, { ms: number; buffers: number; indexesUsed: string[]; shape: string }>;
  /** Measured per-row write cost increase of the set (null: no writes, or not comparable). */
  writeOverheadPct: number | null;
}

export interface GateDiagnostics {
  lock: {
    parseError: string | null;
    blocking: { rule: string; severity: string; statement: string; remediation: string; phase: "expand" | "contract" | "rollback" }[];
    executionError: { phase: "expand" | "contract"; statement: string; error: string } | null;
    rewrites: { statement: string; tables: string[] }[];
    missingIntent: string[];
    unexpectedChanges: string[];
    replacedIndexes: string[];
    rollback: { ok: boolean; error?: string; statement?: string; schemaMatches: boolean; schemaDiff: string[]; dataMismatches: string[] } | null;
  };
  equivalence: {
    evaluated: boolean;
    dataMismatches: { table: string; detail: string }[];
    queryMismatches: { queryId: string; reason: string; firstDiff?: string; rewriteAtFault: boolean }[];
    writeErrors: { queryId: string; error: string }[];
  };
  benchmark: {
    evaluated: boolean;
    targetQueryId: string | null;
    beforeMs: number | null;
    afterMs: number | null;
    speedup: number | null;
    bufferReductionPct: number | null;
    readOk: boolean;
    alreadyOptimal: boolean;
    regressions: { queryId: string; beforeMs: number; afterMs: number; pct: number }[];
    writeOverheadPct: number | null;
    writeOk: boolean;
    perWrite: { queryId: string; beforePerRowMs: number; afterPerRowMs: number; pct: number; mode: string }[];
    /** Indexes the patch creates that no workload READ plan uses. */
    unusedIndexes: string[];
    newIndexes: string[];
    indexUsage: Record<string, string[]>;
  };
}

export interface ReadPair {
  queryId: string;
  before: ReadMeasurement;
  after: ReadMeasurement | null;
}

export interface WritePair {
  queryId: string;
  before: WriteMeasurement | null;
  after: WriteMeasurement | null;
}

export interface VerificationResult {
  iteration: number;
  passed: boolean;
  gates: GateVerdictRecord[];
  diagnostics: GateDiagnostics;
  /** Plain-text GateFailureDiagnostic handed back to the optimizer. */
  feedback: string;
  lockFindings: LockFinding[];
  reads: ReadPair[];
  writes: WritePair[];
  proofs: QueryEquivalence[];
  targetQueryId: string | null;
  beforeTree: ExplainPlanNode | null;
  afterTree: ExplainPlanNode | null;
  summary: {
    beforeReadMs: number;
    afterReadMs: number;
    speedupMultiplier: number;
    bufferReductionPct: number;
    writeOverheadPct: number;
  };
  /** Blocking lock hazards still present in the patch. */
  remainingHazards: number;
  durationMs: number;
}
