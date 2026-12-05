import type { AuditReport, PresetScenario } from "./types";
import flashSaleJson from "./showcase/flash-sale-lock.json";
import saasJson from "./showcase/saas-analytics-bottleneck.json";
import fintechJson from "./showcase/fintech-ledger-migration.json";

/**
 * Recorded runs of the three presets, produced by the real engine with
 * `npx tsx scripts/generate-showcase.mts` (deterministic mode). The landing page, /scenarios,
 * the playground's initial state and the preset permalinks all show these measurements.
 */
const flashSaleShowcase = flashSaleJson as unknown as AuditReport;
const saasShowcase = saasJson as unknown as AuditReport;
const fintechShowcase = fintechJson as unknown as AuditReport;

/** Headline of a preset card, from its recorded run. */
function headline(r: AuditReport, focus: "speed" | "locks" = "speed"): string {
  const s = r.summary;
  return focus === "locks"
    ? `${s.locksEliminated} blocking locks → 0 · ${s.speedupMultiplier}× faster`
    : `${s.beforeReadMs} ms → ${s.afterReadMs} ms · ${s.speedupMultiplier}× faster`;
}

/** Public repository holding each preset as an open pull request (schema on main, migration + workload in the PR). */
const DEMO_PR_REPO_URL = "https://github.com/bagusardin25/schemapilot-demo-migrations1";

export const PRESET_SCENARIOS: PresetScenario[] = [
  {
    id: "flash-sale-lock",
    slug: "flash-sale-lock-disaster",
    title: "E-Commerce Flash Sale Lock Disaster",
    shortTitle: "Flash Sale Lock Disaster",
    category: "Lock Disaster",
    severity: "CRITICAL",
    featured: true,
    rowsCount: 50_000,
    headlineMetric: headline(flashSaleShowcase),
    description:
      "Migration adds a NOT NULL DEFAULT column, a CHECK constraint without NOT VALID and a non-concurrent index on a 50k-row orders table during flash-sale traffic, triggering ACCESS EXCLUSIVE locks and a full Seq Scan.",
    tags: ["ACCESS EXCLUSIVE", "Expand-Contract", "CONCURRENTLY", "50k Rows"],
    samplePrUrl: "https://github.com/acme-commerce/checkout-api/pull/418",
    livePrUrl: `${DEMO_PR_REPO_URL}/pull/1`,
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
    report: flashSaleShowcase,
  },
  {
    id: "saas-analytics-bottleneck",
    slug: "multi-tenant-saas-analytics",
    title: "Multi-Tenant SaaS Analytics Bottleneck",
    shortTitle: "SaaS Analytics Bottleneck",
    category: "Analytics Bottleneck",
    severity: "HIGH",
    featured: true,
    rowsCount: 40_000,
    headlineMetric: headline(saasShowcase),
    description:
      "Correlated subquery and non-sargable DATE(created_at) filter cripple tenant dashboards on 40k events while heavy ingest endpoints require tight write-amplification limits.",
    tags: ["Read/Write Tradeoff", "Query Rewrite", "SHA-256 Proof", "40k Rows"],
    samplePrUrl: "https://github.com/pulsemetrics/core-db/pull/209",
    livePrUrl: `${DEMO_PR_REPO_URL}/pull/2`,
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
    report: saasShowcase,
  },
  {
    id: "fintech-ledger-migration",
    slug: "fintech-ledger-column-migration",
    title: "Fintech Ledger Unsafe Column Migration",
    shortTitle: "Fintech Ledger Migration",
    category: "Unsafe Migration",
    severity: "CRITICAL",
    featured: true,
    rowsCount: 30_000,
    headlineMetric: headline(fintechShowcase, "locks"),
    description:
      "Direct ALTER COLUMN TYPE INTEGER -> NUMERIC(18,2) forces a full PostgreSQL table rewrite under ACCESS EXCLUSIVE lock, halting settlement ledger writes with zero rollback path.",
    tags: ["Table Rewrite", "3-Phase Expand", "Rollback Verified", "30k Rows"],
    samplePrUrl: "https://github.com/vaultpay/ledger-service/pull/904",
    livePrUrl: `${DEMO_PR_REPO_URL}/pull/3`,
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
    report: fintechShowcase,
  },
];

const fmtRows = (n: number) => n.toLocaleString("en-US");

/** The first statement of a recorded patch (expand + contract) that matches `pattern`, without its comments. */
function patchStatement(r: AuditReport, pattern: RegExp): string | null {
  return (
    `${r.expandMigrationSql}\n${r.contractMigrationSql}`
      .split(/;\s*\n/)
      .map((stmt) => stmt.replace(/^\s*(--[^\n]*\n\s*)+/, "").trim())
      .find((stmt) => pattern.test(stmt)) ?? null
  );
}

/** The first predicate line a recorded query rewrite changed, as "before → after". */
function rewrittenPredicate(r: AuditReport): string | null {
  const bare = (line: string) => line.trim().replace(/^(AND|WHERE)\s+/i, "");
  for (const q of r.optimizedQueries ?? []) {
    const a = q.originalSql.split("\n");
    const b = q.optimizedSql.split("\n");
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i].trim() !== b[i].trim()) return `${bare(a[i])}  →  ${bare(b[i])}`;
    }
  }
  return null;
}

/** Speedup of one READ query of a recorded run, e.g. "47.6× on Q1". */
function querySpeedup(r: AuditReport, queryId: string): string | null {
  const p = r.queryProofs.find((q) => q.queryId === queryId && q.type === "READ");
  if (!p || !(p.afterMs > 0)) return null;
  return `${Math.round((p.beforeMs / p.afterMs) * 10) / 10}× on ${queryId}`;
}

/** "ALTER COLUMN amount TYPE NUMERIC(18,2)" from the first type-change hazard of a recorded run. */
function typeChangeHazard(r: AuditReport): string | null {
  for (const h of r.lockHazards) {
    const m = h.statement.match(/ALTER\s+COLUMN\s+\S+\s+TYPE\s+[A-Za-z_][\w ]*?(\([^)]*\))?(?=\s+USING\b|\s*;|\s*$)/i);
    if (m) return m[0];
  }
  return null;
}

const fintechIndexDdl =
  patchStatement(fintechShowcase, /^CREATE\s+(UNIQUE\s+)?INDEX\b[\s\S]*\bWHERE\b/i) ??
  patchStatement(fintechShowcase, /^CREATE\s+(UNIQUE\s+)?INDEX\b[\s\S]*\bINCLUDE\b/i) ??
  patchStatement(fintechShowcase, /^CREATE\s+(UNIQUE\s+)?INDEX\b/i);
const fintechIsPartial = Boolean(fintechIndexDdl && /\bWHERE\b/i.test(fintechIndexDdl));
const typeChange = typeChangeHazard(fintechShowcase);
const saasTarget = saasShowcase.queryProofs.find((q) => q.queryId === saasShowcase.targetQueryId);

/**
 * Patterns the engine handles inside the three recorded runs. Each card points at the run that
 * exercises it, and its metric and evidence line are read from that recording — nothing here is
 * typed in by hand. "Test in Sandbox" re-runs that preset live.
 */
export const BONUS_SCENARIOS = [
  {
    id: fintechIsPartial ? "missing-partial-index" : "covering-index-only-scan",
    mapsToPresetId: "fintech-ledger-migration",
    title: fintechIsPartial ? "Missing Partial Index" : "Covering Index-Only Scan",
    category: "Index Strategy",
    severity: "HIGH" as const,
    rowsLabel: `${fmtRows(fintechShowcase.rowsSeeded)} rows · Fintech run`,
    metric: querySpeedup(fintechShowcase, "Q1") ?? `${fintechShowcase.summary.speedupMultiplier}×`,
    evidence: fintechIndexDdl,
    description: fintechIsPartial
      ? "Q1 only reads unsettled ledger rows (settled = FALSE), so an index over every row wastes pages and write cost. The Fintech run shows the advisor narrowing the index to that slice and Gate 3 measuring it."
      : "Q1 aggregates unsettled balances by account_id while reading direction and amount. The Fintech run builds a covering composite index with INCLUDE (direction, amount) so PostgreSQL answers the rollup via Index Only Scan instead of a full Seq Scan.",
  },
  {
    id: "non-sargable-date-filter",
    mapsToPresetId: "saas-analytics-bottleneck",
    title: "Non-Sargable Date Filter",
    category: "Query Rewrite",
    severity: "HIGH" as const,
    rowsLabel: `${fmtRows(saasShowcase.rowsSeeded)} rows · SaaS run`,
    metric: saasTarget?.matched ? `SHA-256 match · ${saasTarget.afterHash.slice(0, 8)}` : `${saasShowcase.summary.speedupMultiplier}×`,
    evidence: rewrittenPredicate(saasShowcase),
    description:
      "Wrapping a column in DATE() hides it from every index on it. The SaaS run rewrites the predicate into a plain range on created_at, and Gate 2 checks the rewrite returns identical rows (SHA-256 over canonical result sets).",
  },
  {
    id: "unsafe-column-type-change",
    mapsToPresetId: "fintech-ledger-migration",
    title: "Unsafe Column Type Change",
    category: "Unsafe Migration",
    severity: "CRITICAL" as const,
    rowsLabel: `${fmtRows(fintechShowcase.rowsSeeded)} rows · Fintech run`,
    metric: `${fintechShowcase.summary.locksEliminated} → ${fintechShowcase.remainingHazards ?? 0} lock hazards`,
    evidence: typeChange ? `${typeChange}  →  shadow column · backfill · swap` : null,
    description:
      "ALTER COLUMN … TYPE rewrites every row and rebuilds every index while ACCESS EXCLUSIVE blocks reads and writes. The Fintech run replaces it with a trigger-synced shadow column, a batched backfill, VALIDATE and an instant rename swap, then replays the rollback.",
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
