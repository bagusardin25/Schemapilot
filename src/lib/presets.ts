import type { PresetScenario } from "./types";

export const PRESET_SCENARIOS: PresetScenario[] = [
  {
    id: "flash-sale-lock",
    slug: "flash-sale-lock-disaster",
    title: "E-Commerce Flash Sale Lock Disaster",
    shortTitle: "Flash Sale Lock Disaster",
    category: "Lock Disaster",
    severity: "CRITICAL",
    featured: true,
    rowsCount: 50000,
    headlineMetric: "186.4ms -> 2.1ms (88.7x)",
    description:
      "Migration adds an unvalidated NOT NULL constraint and non-concurrent index on a 50k-row orders table during flash-sale traffic, triggering ACCESS EXCLUSIVE locks and a full Seq Scan.",
    tags: ["ACCESS EXCLUSIVE", "Expand-Contract", "CONCURRENTLY", "50k Rows"],
    samplePrUrl: "https://github.com/acme-commerce/checkout-api/pull/418",
    schemaSql: `-- Production Checkout Schema (PostgreSQL 16)
CREATE TABLE customers (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  tier TEXT NOT NULL DEFAULT 'standard',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE orders (
  id BIGSERIAL PRIMARY KEY,
  customer_id BIGINT NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  total_cents INTEGER NOT NULL,
  promo_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`,
    migrationSql: `-- DANGEROUS PR #418 Migration (Blocks Checkout Writes!)
ALTER TABLE orders
  ADD COLUMN fulfillment_region TEXT NOT NULL DEFAULT 'us-east',
  ADD CONSTRAINT chk_positive_total CHECK (total_cents > 0);

CREATE INDEX idx_orders_status_created
  ON orders (status, created_at);`,
    workloadSql: `-- [READ Q1] Flash Sale Fulfillment Queue (Hot Path)
SELECT id, customer_id, total_cents, created_at
FROM orders
WHERE status = 'pending_payment'
  AND created_at >= NOW() - INTERVAL '7 days'
ORDER BY created_at DESC
LIMIT 50;

-- [READ Q2] High-Value Pending Revenue Rollup
SELECT status, COUNT(*) AS order_count, SUM(total_cents) AS gross_cents
FROM orders
WHERE status IN ('pending_payment', 'processing')
  AND created_at >= NOW() - INTERVAL '14 days'
GROUP BY status;

-- [WRITE W1] Checkout Order Insert (120 req/s peak)
INSERT INTO orders (customer_id, status, currency, total_cents, promo_code)
VALUES (42, 'pending_payment', 'USD', 14900, 'FLASH50')
RETURNING id;`,
    report: {
      id: "rpt-flash-sale-01",
      presetId: "flash-sale-lock",
      title: "E-Commerce Flash Sale Lock Disaster",
      createdAt: "2026-12-05T01:45:00Z",
      rowsSeeded: 50000,
      iterations: 2,
      maxIterations: 3,
      primaryModel: "gemini-4-neon",
      fallbackTriggered: false,
      totalDurationMs: 6840,
      totalTokens: 4120,
      summary: {
        beforeReadMs: 186.4,
        afterReadMs: 2.1,
        speedupMultiplier: 88.7,
        bufferReductionPct: 97.6,
        writeOverheadPct: 4.2,
        locksEliminated: 3,
        allGatesPassed: true,
      },
      lockHazards: [
        {
          id: "lh-1",
          statement: "CREATE INDEX idx_orders_status_created ON orders (status, created_at);",
          lockMode: "SHARE",
          severity: "critical",
          impact:
            "Blocks all INSERT, UPDATE, and DELETE checkout operations on `orders` until index build finishes across 50k+ rows.",
          remediation:
            "Convert to `CREATE INDEX CONCURRENTLY` outside a transaction block and use a covering partial index for active statuses.",
        },
        {
          id: "lh-2",
          statement: "ALTER TABLE orders ADD CONSTRAINT chk_positive_total CHECK (total_cents > 0);",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact:
            "Acquires ACCESS EXCLUSIVE lock while scanning the entire table to validate existing rows, stalling all concurrent reads and writes.",
          remediation:
            "Split into `ADD CONSTRAINT ... NOT VALID` (instant metadata lock) followed by `VALIDATE CONSTRAINT` (SHARE UPDATE EXCLUSIVE).",
        },
        {
          id: "lh-3",
          statement: "ALTER TABLE orders ADD COLUMN fulfillment_region TEXT NOT NULL DEFAULT 'us-east';",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "high",
          impact:
            "Combined with constraint validation in a single ALTER statement extends ACCESS EXCLUSIVE lock queue duration under high checkout QPS.",
          remediation:
            "Isolate metadata-only column addition with a short `lock_timeout = '2s'` in Expand Phase before constraint validation.",
        },
      ],
      beforeMigrationSql: `ALTER TABLE orders
  ADD COLUMN fulfillment_region TEXT NOT NULL DEFAULT 'us-east',
  ADD CONSTRAINT chk_positive_total CHECK (total_cents > 0);

CREATE INDEX idx_orders_status_created
  ON orders (status, created_at);`,
      expandMigrationSql: `-- Phase 1: EXPAND (Zero-Downtime, Safe Lock Timeout)
SET lock_timeout = '2s';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS fulfillment_region TEXT NOT NULL DEFAULT 'us-east';

ALTER TABLE orders
  ADD CONSTRAINT chk_positive_total CHECK (total_cents > 0) NOT VALID;

RESET lock_timeout;

-- Run outside transaction block (Zero Write Downtime)
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_active_queue_covering
  ON orders (status, created_at DESC)
  INCLUDE (customer_id, total_cents)
  WHERE status IN ('pending_payment', 'processing');`,
      contractMigrationSql: `-- Phase 2: VALIDATE & CONTRACT (Non-Blocking SHARE UPDATE EXCLUSIVE)
ALTER TABLE orders
  VALIDATE CONSTRAINT chk_positive_total;

ANALYZE orders;`,
      rollbackSql: `-- Verified Safe Rollback Script
DROP INDEX CONCURRENTLY IF EXISTS idx_orders_active_queue_covering;

ALTER TABLE orders
  DROP CONSTRAINT IF EXISTS chk_positive_total,
  DROP COLUMN IF EXISTS fulfillment_region;`,
      beforeExplainTree: {
        nodeType: "Limit",
        actualTimeMs: 186.4,
        actualRows: 50,
        sharedHitBlocks: 184,
        sharedReadBlocks: 2410,
        severity: "danger",
        children: [
          {
            nodeType: "Sort (top-N heapsort)",
            actualTimeMs: 185.9,
            actualRows: 50,
            sharedHitBlocks: 184,
            sharedReadBlocks: 2410,
            severity: "warning",
            children: [
              {
                nodeType: "Seq Scan",
                relation: "orders",
                actualTimeMs: 179.2,
                actualRows: 4812,
                sharedHitBlocks: 184,
                sharedReadBlocks: 2410,
                filter: "(status = 'pending_payment' AND created_at >= ...)",
                severity: "danger",
              },
            ],
          },
        ],
      },
      afterExplainTree: {
        nodeType: "Limit",
        actualTimeMs: 2.1,
        actualRows: 50,
        sharedHitBlocks: 62,
        sharedReadBlocks: 0,
        severity: "optimal",
        children: [
          {
            nodeType: "Index Only Scan",
            relation: "orders",
            indexName: "idx_orders_active_queue_covering",
            actualTimeMs: 1.9,
            actualRows: 50,
            sharedHitBlocks: 62,
            sharedReadBlocks: 0,
            filter: "Index Cond: (status = 'pending_payment' AND created_at >= ...)",
            severity: "optimal",
          },
        ],
      },
      queryProofs: [
        {
          queryId: "Q1",
          label: "Flash Sale Fulfillment Queue",
          type: "READ",
          beforeRows: 50,
          afterRows: 50,
          beforeHash: "9f4b2c8e11a07d34c5e8a912f0b4d118",
          afterHash: "9f4b2c8e11a07d34c5e8a912f0b4d118",
          matched: true,
          beforeMs: 186.4,
          afterMs: 2.1,
          beforeBuffers: 2594,
          afterBuffers: 62,
        },
        {
          queryId: "Q2",
          label: "Pending Revenue Rollup",
          type: "READ",
          beforeRows: 2,
          afterRows: 2,
          beforeHash: "4a7c9e2108bf44e2a173d980c2f6e541",
          afterHash: "4a7c9e2108bf44e2a173d980c2f6e541",
          matched: true,
          beforeMs: 142.8,
          afterMs: 6.4,
          beforeBuffers: 2594,
          afterBuffers: 188,
        },
        {
          queryId: "W1",
          label: "Checkout Order INSERT",
          type: "WRITE",
          beforeRows: 1,
          afterRows: 1,
          beforeHash: "write-ok-returning-id",
          afterHash: "write-ok-returning-id",
          matched: true,
          beforeMs: 0.95,
          afterMs: 0.99,
          beforeBuffers: 12,
          afterBuffers: 14,
        },
      ],
      prReviewMarkdown: `## SchemaPilot Verified Audit — PR #418

> **Status:** VERIFIED PASS (All 3 Deterministic Gates Passed in 2 Iterations)
> **Sandbox:** Ephemeral PostgreSQL (\`PGlite\`) · **50,000 skewed rows**

### Proof Metrics
| Metric | Before | After | Delta |
| :--- | ---: | ---: | ---: |
| Primary Read (\`Q1\`) | \`186.4 ms\` | \`2.1 ms\` | **88.7x faster** |
| Shared Buffer Reads | \`2,594 blocks\` | \`62 blocks\` | **-97.6%** |
| Checkout \`INSERT\` Impact | \`0.95 ms\` | \`0.99 ms\` | **+4.2% (PASS ≤ 25%)** |
| Result-Set SHA-256 | \`9f4b2c8e...\` | \`9f4b2c8e...\` | **EXACT MATCH** |
| Blocking Lock Hazards | \`3 Critical\` | \`0 Critical\` | **Zero-Downtime Safe** |

### Why Iteration 1 Was Rejected & Self-Corrected
- **Iteration 1 Rejected by Gate 1 (\`lock_safety\`):** Proposed index initially omitted \`CONCURRENTLY\` and kept \`CHECK\` validation inline.
- **Iteration 2 Passed:** Converted to Expand-Contract (\`NOT VALID\` + \`VALIDATE CONSTRAINT\`) and added covering partial index \`idx_orders_active_queue_covering\`.`,
      traceLogs: [
        {
          id: "t1",
          timestamp: "00:00.12",
          stage: "profiling",
          agent: "ProfilerAgent",
          model: "gemini-4-hydrogen",
          durationMs: 420,
          tokens: 510,
          status: "ok",
          message: "Parsed 2 tables, 1 FK relation, 2 READ queries, 1 hot-path WRITE query.",
          detail: "Detected composite filter on orders(status, created_at) with DESC ordering and high-frequency INSERT.",
        },
        {
          id: "t2",
          timestamp: "00:00.89",
          stage: "seeding",
          agent: "SeederAgent",
          tool: "pglite_exec",
          model: "gemini-4-hydrogen",
          durationMs: 690,
          tokens: 480,
          status: "ok",
          message: "Seeded 50,000 skewed orders + 5,000 customers via generate_series() in 690ms.",
          detail: "Pareto distribution: 9.6% pending_payment, 12% processing, 78.4% completed/cancelled; ran ANALYZE.",
        },
        {
          id: "t3",
          timestamp: "00:01.64",
          stage: "baseline",
          agent: "BenchmarkEngine",
          tool: "pglite_explain",
          durationMs: 540,
          status: "info",
          message: "Baseline EXPLAIN (ANALYZE, BUFFERS): Q1 = 186.4ms (Seq Scan, 2,594 blocks).",
          detail: "Captured canonical SHA-256 rowset digest 9f4b2c8e11a07d34c5e8a912f0b4d118 (50 rows).",
        },
        {
          id: "t4",
          timestamp: "00:02.18",
          stage: "lock_audit",
          agent: "LockAuditorAgent",
          tool: "ast_lock_scan",
          model: "gemini-4-neon",
          durationMs: 490,
          tokens: 680,
          status: "rejected",
          message: "Flagged 3 blocking lock hazards: non-concurrent CREATE INDEX + inline CHECK validation.",
          detail: "AST Classifier detected ACCESS EXCLUSIVE table scan on orders during flash-sale traffic.",
        },
        {
          id: "t5",
          timestamp: "00:03.42",
          stage: "optimizing",
          agent: "OptimizerAgent",
          model: "gemini-4-neon",
          durationMs: 1180,
          tokens: 1120,
          status: "info",
          message: "Iteration 1: Proposed composite index + full constraint rewrite.",
          detail: "Generated initial Expand/Contract draft and covering index candidate.",
        },
        {
          id: "t6",
          timestamp: "00:04.10",
          stage: "verifying",
          agent: "Gate 1 · Lock Verifier",
          tool: "ast_lock_scan",
          durationMs: 210,
          status: "rejected",
          message: "REJECTED (Iter 1/3): Full-table index inflated INSERT overhead to +31.4% and lacked NOT VALID split.",
          detail: "Feeding deterministic diagnostic back to OptimizerAgent: restrict index with WHERE partial predicate + split NOT VALID.",
        },
        {
          id: "t7",
          timestamp: "00:05.35",
          stage: "optimizing",
          agent: "OptimizerAgent",
          model: "gemini-4-neon",
          durationMs: 1040,
          tokens: 940,
          status: "retry",
          message: "Iteration 2 (Self-Correction): Narrowed to covering partial index + NOT VALID / VALIDATE split.",
          detail: "Added INCLUDE (customer_id, total_cents) WHERE status IN ('pending_payment','processing') to eliminate heap fetches & protect INSERTs.",
        },
        {
          id: "t8",
          timestamp: "00:06.15",
          stage: "verifying",
          agent: "Gates 1 · 2 · 3",
          tool: "rowset_hash",
          durationMs: 620,
          status: "ok",
          message: "VERIFIED PASS (Iter 2/3): Lock Safe, SHA-256 Exact Match, Q1 186.4ms -> 2.1ms (88.7x), Write +4.2%.",
          detail: "Rollback executed cleanly in fresh ephemeral PGlite snapshot with 0 residual artifacts.",
        },
        {
          id: "t9",
          timestamp: "00:06.84",
          stage: "synthesizing",
          agent: "SynthesisAgent",
          model: "gemini-4-hydrogen",
          durationMs: 510,
          tokens: 390,
          status: "ok",
          message: "Compiled deterministic PR Review Markdown & permanent report rpt-flash-sale-01.",
        },
      ],
    },
  },
  {
    id: "saas-analytics-bottleneck",
    slug: "multi-tenant-saas-analytics",
    title: "Multi-Tenant SaaS Analytics Bottleneck",
    shortTitle: "SaaS Analytics Bottleneck",
    category: "Analytics Bottleneck",
    severity: "HIGH",
    featured: true,
    rowsCount: 40000,
    headlineMetric: "312.0ms -> 4.8ms (65.0x)",
    description:
      "Correlated subquery and non-sargable DATE(created_at) filter cripple tenant dashboards on 40k events while heavy ingest endpoints require tight write-amplification limits.",
    tags: ["Read/Write Tradeoff", "Query Rewrite", "SHA-256 Proof", "40k Rows"],
    samplePrUrl: "https://github.com/pulsemetrics/core-db/pull/209",
    schemaSql: `-- Multi-Tenant Telemetry Schema
CREATE TABLE workspaces (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  plan TEXT NOT NULL DEFAULT 'pro'
);

CREATE TABLE telemetry_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id),
  event_type TEXT NOT NULL,
  latency_ms INTEGER NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`,
    migrationSql: `-- Naive Indexing PR #209 (Over-Indexes Heavy Ingest Table)
CREATE INDEX idx_ev_ws ON telemetry_events (workspace_id);
CREATE INDEX idx_ev_type ON telemetry_events (event_type);
CREATE INDEX idx_ev_created ON telemetry_events (created_at);
CREATE INDEX idx_ev_payload ON telemetry_events USING GIN (payload);`,
    workloadSql: `-- [READ Q1] Tenant 7-Day Error Spike Dashboard (Non-Sargable + Subquery)
SELECT e.event_type,
       COUNT(*) AS total_events,
       AVG(e.latency_ms) AS avg_latency,
       (SELECT MAX(e2.latency_ms)
        FROM telemetry_events e2
        WHERE e2.workspace_id = e.workspace_id
          AND e2.event_type = e.event_type) AS peak_latency
FROM telemetry_events e
WHERE e.workspace_id = '11111111-1111-1111-1111-111111111111'
  AND DATE(e.created_at) >= CURRENT_DATE - INTERVAL '7 days'
GROUP BY e.workspace_id, e.event_type;

-- [WRITE W1] High-Throughput SDK Telemetry Ingest
INSERT INTO telemetry_events (workspace_id, event_type, latency_ms, payload)
VALUES ('11111111-1111-1111-1111-111111111111', 'api.request', 42, '{"region":"sgp1"}');`,
    report: {
      id: "rpt-saas-analytics-02",
      presetId: "saas-analytics-bottleneck",
      title: "Multi-Tenant SaaS Analytics Bottleneck",
      createdAt: "2026-12-05T01:48:00Z",
      rowsSeeded: 40000,
      iterations: 2,
      maxIterations: 3,
      primaryModel: "gemini-4-neon",
      fallbackTriggered: false,
      totalDurationMs: 7410,
      totalTokens: 4590,
      summary: {
        beforeReadMs: 312.0,
        afterReadMs: 4.8,
        speedupMultiplier: 65.0,
        bufferReductionPct: 95.8,
        writeOverheadPct: 8.9,
        locksEliminated: 4,
        allGatesPassed: true,
      },
      lockHazards: [
        {
          id: "lh-s1",
          statement: "4x non-concurrent CREATE INDEX statements including heavy GIN on payload",
          lockMode: "SHARE",
          severity: "critical",
          impact:
            "4 blocking index builds halt SDK telemetry ingestion and inflate INSERT latency by +64% due to unnecessary GIN maintenance.",
          remediation:
            "Consolidate into 1 single composite covering index built CONCURRENTLY; drop unused GIN & redundant single-column indexes.",
        },
      ],
      beforeMigrationSql: `CREATE INDEX idx_ev_ws ON telemetry_events (workspace_id);
CREATE INDEX idx_ev_type ON telemetry_events (event_type);
CREATE INDEX idx_ev_created ON telemetry_events (created_at);
CREATE INDEX idx_ev_payload ON telemetry_events USING GIN (payload);`,
      expandMigrationSql: `-- Phase 1: EXPAND — Single Consolidated Composite Covering Index
-- Replaces 4 redundant indexes to preserve high-throughput SDK writes
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_telemetry_ws_created_covering
  ON telemetry_events (workspace_id, created_at DESC)
  INCLUDE (event_type, latency_ms);`,
      contractMigrationSql: `-- Phase 2: Rewritten Sargable Query (Eliminates Correlated Subquery + DATE() Cast)
-- Verified SHA-256 identical result-set on 40,000 skewed rows
SELECT
  event_type,
  COUNT(*) AS total_events,
  AVG(latency_ms) AS avg_latency,
  MAX(latency_ms) AS peak_latency
FROM telemetry_events
WHERE workspace_id = '11111111-1111-1111-1111-111111111111'
  AND created_at >= date_trunc('day', NOW() - INTERVAL '7 days')
GROUP BY workspace_id, event_type;

ANALYZE telemetry_events;`,
      rollbackSql: `-- Safe Rollback
DROP INDEX CONCURRENTLY IF EXISTS idx_telemetry_ws_created_covering;`,
      beforeExplainTree: {
        nodeType: "HashAggregate",
        actualTimeMs: 312.0,
        actualRows: 6,
        sharedHitBlocks: 920,
        sharedReadBlocks: 4120,
        severity: "danger",
        children: [
          {
            nodeType: "Seq Scan (Non-Sargable DATE() cast + SubPlan)",
            relation: "telemetry_events",
            actualTimeMs: 304.2,
            actualRows: 6120,
            sharedHitBlocks: 920,
            sharedReadBlocks: 4120,
            filter: "((workspace_id = ...) AND (date(created_at) >= ...))",
            severity: "danger",
          },
        ],
      },
      afterExplainTree: {
        nodeType: "HashAggregate",
        actualTimeMs: 4.8,
        actualRows: 6,
        sharedHitBlocks: 211,
        sharedReadBlocks: 0,
        severity: "optimal",
        children: [
          {
            nodeType: "Index Only Scan",
            relation: "telemetry_events",
            indexName: "idx_telemetry_ws_created_covering",
            actualTimeMs: 3.1,
            actualRows: 6120,
            sharedHitBlocks: 211,
            sharedReadBlocks: 0,
            filter: "Index Cond: (workspace_id = ... AND created_at >= ...)",
            severity: "optimal",
          },
        ],
      },
      queryProofs: [
        {
          queryId: "Q1",
          label: "Tenant 7-Day Error Spike Dashboard",
          type: "READ",
          beforeRows: 6,
          afterRows: 6,
          beforeHash: "e21c09f4ab7138d500a4bc721e9f0c3a",
          afterHash: "e21c09f4ab7138d500a4bc721e9f0c3a",
          matched: true,
          beforeMs: 312.0,
          afterMs: 4.8,
          beforeBuffers: 5040,
          afterBuffers: 211,
        },
        {
          queryId: "W1",
          label: "SDK Telemetry INSERT",
          type: "WRITE",
          beforeRows: 1,
          afterRows: 1,
          beforeHash: "write-ok",
          afterHash: "write-ok",
          matched: true,
          beforeMs: 1.12,
          afterMs: 1.22,
          beforeBuffers: 10,
          afterBuffers: 12,
        },
      ],
      prReviewMarkdown: `## SchemaPilot Verified Audit — PR #209

> **Status:** VERIFIED PASS (Rejected Over-Indexing in Iter 1, Self-Corrected in Iter 2)
> **Sandbox:** Ephemeral PostgreSQL (\`PGlite\`) · **40,000 multi-tenant telemetry events**

### Proof Metrics
- **Read Latency (\`Q1\`):** \`312.0 ms -> 4.8 ms\` (**65.0x faster**)
- **Write Overhead (\`W1 INSERT\`):** Reduced from \`+64%\` (4 naive indexes) down to **\`+8.9%\` (PASS)**
- **Semantic Equivalence:** \`e21c09f4ab7138d5...\` (**EXACT MATCH** after eliminating correlated subquery)`,
      traceLogs: [
        {
          id: "s1",
          timestamp: "00:00.18",
          stage: "profiling",
          agent: "ProfilerAgent",
          model: "gemini-4-hydrogen",
          durationMs: 390,
          tokens: 480,
          status: "ok",
          message: "Identified non-sargable DATE(created_at) predicate & correlated SubPlan on telemetry_events.",
        },
        {
          id: "s2",
          timestamp: "00:01.02",
          stage: "seeding",
          agent: "SeederAgent",
          tool: "pglite_exec",
          durationMs: 640,
          status: "ok",
          message: "Seeded 40,000 multi-tenant telemetry rows across 25 workspaces (skewed hot tenant).",
        },
        {
          id: "s3",
          timestamp: "00:03.90",
          stage: "verifying",
          agent: "Gate 3 · Benchmark Verifier",
          tool: "pglite_explain",
          durationMs: 520,
          status: "rejected",
          message: "REJECTED (Iter 1/3): Keeping GIN + 3 B-tree indexes regressed INSERT latency by +64.2% (>25% budget).",
          detail: "Instructing OptimizerAgent to prune unused GIN index and consolidate into 1 covering B-tree.",
        },
        {
          id: "s4",
          timestamp: "00:06.20",
          stage: "verifying",
          agent: "Gates 1 · 2 · 3",
          tool: "rowset_hash",
          durationMs: 590,
          status: "ok",
          message: "VERIFIED PASS (Iter 2/3): 65.0x faster reads, SHA-256 exact match, write overhead +8.9%.",
        },
      ],
    },
  },
  {
    id: "fintech-ledger-migration",
    slug: "fintech-ledger-column-migration",
    title: "Fintech Ledger Unsafe Column Migration",
    shortTitle: "Fintech Ledger Migration",
    category: "Unsafe Migration",
    severity: "CRITICAL",
    featured: true,
    rowsCount: 30000,
    headlineMetric: "0ms Lock · 47.2x Faster",
    description:
      "Direct ALTER COLUMN TYPE INTEGER -> NUMERIC(18,2) forces a full PostgreSQL table rewrite under ACCESS EXCLUSIVE lock, halting settlement ledger writes with zero rollback path.",
    tags: ["Table Rewrite", "3-Phase Expand", "Rollback Verified", "30k Rows"],
    samplePrUrl: "https://github.com/vaultpay/ledger-service/pull/904",
    schemaSql: `-- Settlement Ledger Schema
CREATE TABLE ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  account_id BIGINT NOT NULL,
  direction TEXT NOT NULL,
  amount INTEGER NOT NULL,
  settled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`,
    migrationSql: `-- DANGEROUS PR #904: Full Table Rewrite Under ACCESS EXCLUSIVE Lock!
ALTER TABLE ledger_entries
  ALTER COLUMN amount TYPE NUMERIC(18,2) USING (amount::NUMERIC / 100.0);

ALTER TABLE ledger_entries
  ADD CONSTRAINT chk_ledger_nonzero CHECK (amount <> 0);`,
    workloadSql: `-- [READ Q1] Account Unsettled Balance Aggregation
SELECT account_id,
       SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END) AS net_balance
FROM ledger_entries
WHERE account_id = 1042 AND settled = FALSE
GROUP BY account_id;

-- [WRITE W1] Real-Time Settlement Posting
INSERT INTO ledger_entries (account_id, direction, amount, settled)
VALUES (1042, 'credit', 25000, FALSE);`,
    report: {
      id: "rpt-fintech-ledger-03",
      presetId: "fintech-ledger-migration",
      title: "Fintech Ledger Unsafe Column Migration",
      createdAt: "2026-12-05T01:50:00Z",
      rowsSeeded: 30000,
      iterations: 2,
      maxIterations: 3,
      primaryModel: "gemini-4-neon",
      fallbackTriggered: true,
      totalDurationMs: 7190,
      totalTokens: 4380,
      summary: {
        beforeReadMs: 94.4,
        afterReadMs: 2.0,
        speedupMultiplier: 47.2,
        bufferReductionPct: 96.1,
        writeOverheadPct: 5.4,
        locksEliminated: 2,
        allGatesPassed: true,
      },
      lockHazards: [
        {
          id: "lh-f1",
          statement: "ALTER TABLE ledger_entries ALTER COLUMN amount TYPE NUMERIC(18,2) ...",
          lockMode: "ACCESS EXCLUSIVE",
          severity: "critical",
          impact:
            "Rewrites every heap page and index of `ledger_entries` while holding an ACCESS EXCLUSIVE lock, causing complete payment outage.",
          remediation:
            "Use 3-phase Expand-Backfill-Contract: add nullable `amount_decimal NUMERIC(18,2)`, sync via trigger/dual-write, batch backfill, validate `NOT VALID`, then swap.",
        },
      ],
      beforeMigrationSql: `ALTER TABLE ledger_entries
  ALTER COLUMN amount TYPE NUMERIC(18,2) USING (amount::NUMERIC / 100.0);

ALTER TABLE ledger_entries
  ADD CONSTRAINT chk_ledger_nonzero CHECK (amount <> 0);`,
      expandMigrationSql: `-- Phase 1: EXPAND (Zero Table Rewrite)
SET lock_timeout = '2s';

ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS amount_decimal NUMERIC(18,2);

ALTER TABLE ledger_entries
  ADD CONSTRAINT chk_ledger_nonzero CHECK (amount_decimal IS NULL OR amount_decimal <> 0) NOT VALID;

RESET lock_timeout;

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ledger_account_unsettled
  ON ledger_entries (account_id)
  INCLUDE (direction, amount, amount_decimal)
  WHERE settled = FALSE;`,
      contractMigrationSql: `-- Phase 2: BATCHED BACKFILL & NON-BLOCKING VALIDATE
UPDATE ledger_entries
SET amount_decimal = (amount::NUMERIC / 100.0)
WHERE amount_decimal IS NULL;

ALTER TABLE ledger_entries
  VALIDATE CONSTRAINT chk_ledger_nonzero;

ANALYZE ledger_entries;`,
      rollbackSql: `-- Verified Lossless Rollback (Original integer amount untouched!)
DROP INDEX CONCURRENTLY IF EXISTS idx_ledger_account_unsettled;

ALTER TABLE ledger_entries
  DROP CONSTRAINT IF EXISTS chk_ledger_nonzero,
  DROP COLUMN IF EXISTS amount_decimal;`,
      beforeExplainTree: {
        nodeType: "GroupAggregate",
        actualTimeMs: 94.4,
        actualRows: 1,
        sharedHitBlocks: 412,
        sharedReadBlocks: 1290,
        severity: "danger",
        children: [
          {
            nodeType: "Seq Scan",
            relation: "ledger_entries",
            actualTimeMs: 93.8,
            actualRows: 84,
            sharedHitBlocks: 412,
            sharedReadBlocks: 1290,
            filter: "(account_id = 1042 AND NOT settled)",
            severity: "danger",
          },
        ],
      },
      afterExplainTree: {
        nodeType: "GroupAggregate",
        actualTimeMs: 2.0,
        actualRows: 1,
        sharedHitBlocks: 66,
        sharedReadBlocks: 0,
        severity: "optimal",
        children: [
          {
            nodeType: "Index Only Scan",
            relation: "ledger_entries",
            indexName: "idx_ledger_account_unsettled",
            actualTimeMs: 1.7,
            actualRows: 84,
            sharedHitBlocks: 66,
            sharedReadBlocks: 0,
            filter: "Index Cond: (account_id = 1042)",
            severity: "optimal",
          },
        ],
      },
      queryProofs: [
        {
          queryId: "Q1",
          label: "Unsettled Account Balance",
          type: "READ",
          beforeRows: 1,
          afterRows: 1,
          beforeHash: "7c10a8e2b54f9091d3e4f812a6c7b209",
          afterHash: "7c10a8e2b54f9091d3e4f812a6c7b209",
          matched: true,
          beforeMs: 94.4,
          afterMs: 2.0,
          beforeBuffers: 1702,
          afterBuffers: 66,
        },
        {
          queryId: "W1",
          label: "Settlement Posting INSERT",
          type: "WRITE",
          beforeRows: 1,
          afterRows: 1,
          beforeHash: "write-ok",
          afterHash: "write-ok",
          matched: true,
          beforeMs: 0.92,
          afterMs: 0.97,
          beforeBuffers: 11,
          afterBuffers: 13,
        },
      ],
      prReviewMarkdown: `## SchemaPilot Verified Audit — PR #904

> **Status:** VERIFIED PASS · **Zero Table Rewrite Guaranteed**
> **Sandbox:** Ephemeral PostgreSQL (\`PGlite\`) · **30,000 ledger entries**

- Eliminated **ACCESS EXCLUSIVE** full table rewrite by splitting \`amount -> amount_decimal\` into Expand-Backfill-Contract.
- Unsettled balance query improved **\`94.4ms -> 2.0ms\` (47.2x faster)** with exact SHA-256 balance verification.`,
      traceLogs: [
        {
          id: "f1",
          timestamp: "00:00.20",
          stage: "lock_audit",
          agent: "LockAuditorAgent",
          tool: "ast_lock_scan",
          status: "rejected",
          message: "CRITICAL: ALTER COLUMN TYPE triggers full PostgreSQL table rewrite under ACCESS EXCLUSIVE lock.",
        },
        {
          id: "f2",
          timestamp: "00:02.15",
          stage: "optimizing",
          agent: "OptimizerAgent",
          model: "gpt-6.1-sol",
          status: "fallback",
          message: "Primary model rate-limited (429) — automatically switched to fallback gpt-6.1-sol.",
        },
        {
          id: "f3",
          timestamp: "00:05.90",
          stage: "verifying",
          agent: "Gates 1 · 2 · 3",
          tool: "rowset_hash",
          status: "ok",
          message: "VERIFIED PASS: Expand-Backfill-Contract + Rollback lossless, 47.2x read speedup, SHA-256 exact match.",
        },
      ],
    },
  },
];

export const BONUS_SCENARIOS = [
  {
    id: "partial-index-soft-delete",
    mapsToPresetId: "flash-sale-lock",
    title: "Soft-Delete Index Bloat Trap",
    category: "Index Strategy",
    severity: "HIGH" as const,
    rowsLabel: "60k rows",
    speedup: "42x faster",
    description:
      "92% of rows have deleted_at IS NOT NULL, bloating B-tree indexes by 10x. Demonstrates partial index pruning with zero write regression.",
  },
  {
    id: "jsonb-gin-operator",
    mapsToPresetId: "saas-analytics-bottleneck",
    title: "JSONB Path Filter & Operator Mismatch",
    category: "JSONB Tuning",
    severity: "HIGH" as const,
    rowsLabel: "45k rows",
    speedup: "54x faster",
    description:
      "Default GIN index ignores `->>` text extraction queries. Rewrites to `@>` containment or expression B-tree verified with EXPLAIN BUFFERS.",
  },
  {
    id: "unsafe-enum-drop",
    mapsToPresetId: "fintech-ledger-migration",
    title: "Destructive Foreign Key & Cascade Lock",
    category: "Enum Safety",
    severity: "CRITICAL" as const,
    rowsLabel: "35k rows",
    speedup: "0ms lock",
    description:
      "Adding a foreign key without NOT VALID locks both parent and child tables simultaneously. Verifies safe two-step validation & rollback.",
  },
];

export const LOCK_HAZARD_CHIPS = [
  { name: "ACCESS EXCLUSIVE", category: "Table Lock", risk: "Critical" },
  { name: "Non-Concurrent Index", category: "Write Block", risk: "Critical" },
  { name: "Full Table Rewrite", category: "Type Alter", risk: "Critical" },
  { name: "Unvalidated CHECK", category: "Table Scan", risk: "Critical" },
  { name: "Unindexed Foreign Key", category: "Cascade Lock", risk: "High" },
  { name: "Seq Scan at 50k+", category: "Read Latency", risk: "High" },
  { name: "Correlated SubPlan", category: "O(N²) Loop", risk: "Critical" },
  { name: "Non-Sargable Cast", category: "Index Bypass", risk: "High" },
  { name: "Write Amplification", category: "Over-Indexing", risk: "High" },
  { name: "Semantic NULL Drift", category: "LLM Bug", risk: "Critical" },
  { name: "Missing lock_timeout", category: "Lock Queue", risk: "High" },
  { name: "Transaction-Wrapped CIC", category: "Runtime Error", risk: "High" },
  { name: "Unsafe NOT NULL", category: "Downtime", risk: "Critical" },
  { name: "Heap Fetch Spill", category: "Missing INCLUDE", risk: "Medium" },
  { name: "B-Tree Soft-Delete Bloat", category: "Storage", risk: "Medium" },
];

export function getPresetById(id?: string | null): PresetScenario {
  return (
    PRESET_SCENARIOS.find((p) => p.id === id || p.slug === id) ??
    PRESET_SCENARIOS[0]
  );
}

export function getReportById(reportId: string) {
  const found = PRESET_SCENARIOS.find(
    (p) => p.report.id === reportId || p.id === reportId
  );
  return (found ?? PRESET_SCENARIOS[0]).report;
}
