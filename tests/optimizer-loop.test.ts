import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkloadQuery } from "../src/server/sql/workload";
import type { IndexCandidate } from "../src/server/engine/advisor";
import type { ReadMeasurement } from "../src/server/engine/explain";
import type { CatalogSnapshot } from "../src/server/engine/introspect";
import { emptyState, fromCandidate, nextProposal, buildProposal, type OptimizerInputs, type OptimizerState } from "../src/server/engine/optimizer";
import { assemblePatch, emptyPlan } from "../src/server/engine/rewrite";
import type { GateDiagnostics, PatchProposal, VerificationResult } from "../src/server/engine/types";

/** The deterministic self-correction loop and the patch layout, with measurements supplied by hand. */

const read = (id: string): WorkloadQuery => ({
  id,
  label: id,
  type: "READ",
  sql: `SELECT 1 /* ${id} */`,
  kind: "SelectStmt",
  node: {},
  tables: ["posts"],
  timeDependent: false,
  hasOrderBy: false,
  hasLimit: false,
});

const candidate = (name: string, columns: string[], where: string | null = null): IndexCandidate => ({
  key: `posts|${columns.join(",")}|${where ?? ""}`,
  name,
  table: "posts",
  tableName: "posts",
  columns,
  include: [],
  where,
  sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON posts (${columns.join(", ")})${where ? ` WHERE ${where}` : ""}`,
  whatIfSql: `CREATE INDEX ${name} ON posts (${columns.join(", ")})`,
  rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${name}`,
  reason: "what-if",
  queries: ["Q1"],
  refColumns: columns,
  variant: "block",
});

function inputs(candidates: IndexCandidate[], whatIfMs: Record<string, number>): OptimizerInputs {
  return {
    plan: emptyPlan(),
    baseline: { tables: [], enums: {}, functions: [], views: [] } as unknown as CatalogSnapshot,
    workload: [read("Q1"), read("Q2")],
    rewrites: new Map(),
    candidates,
    whatIf: candidates.map((c) => ({
      id: c.key,
      label: c.name,
      indexes: [c.name],
      buildMs: 1,
      ok: true,
      perQuery: { Q1: { ms: whatIfMs[c.name], buffers: 10, indexesUsed: [c.name], shape: "Index Scan" } },
      writeOverheadPct: 5,
    })),
    targetQueryId: "Q1",
    baselineReads: new Map([["Q1", { queryId: "Q1", ok: true, medianMs: 17 } as ReadMeasurement]]),
    hotTables: new Set(),
    gates: { minReadSpeedup: 1.5, minBufferReductionPct: 30, writeBudgetPct: 75, fastQueryMs: 1, readRegressionPct: 20 },
  };
}

function rejection(proposal: PatchProposal, benchmark: Partial<GateDiagnostics["benchmark"]>): { proposal: PatchProposal; result: VerificationResult } {
  const diagnostics: GateDiagnostics = {
    lock: { parseError: null, blocking: [], executionError: null, rewrites: [], missingIntent: [], unexpectedChanges: [], replacedIndexes: [], rollback: { ok: true, schemaMatches: true, schemaDiff: [], dataMismatches: [] } },
    equivalence: { evaluated: true, dataMismatches: [], queryMismatches: [], writeErrors: [] },
    benchmark: {
      evaluated: true,
      targetQueryId: "Q1",
      beforeMs: 17,
      afterMs: 17,
      speedup: 1,
      bufferReductionPct: 0,
      readOk: true,
      alreadyOptimal: false,
      regressions: [],
      writeOverheadPct: 5,
      writeOk: true,
      perWrite: [],
      unusedIndexes: [],
      newIndexes: [],
      indexUsage: {},
      ...benchmark,
    },
  };
  return { proposal, result: { diagnostics } as unknown as VerificationResult };
}

function withIndex(inp: OptimizerInputs, c: IndexCandidate): { state: OptimizerState; proposal: PatchProposal } {
  const state = { ...emptyState(), indexes: [fromCandidate(c)] };
  return { state, proposal: buildProposal(inp, state, 1, "initial", []) };
}

test("an added index that the gate measured as no help is taken out, and never proposed again", () => {
  const idx = candidate("idx_posts_id_partial", ["id"], "published = TRUE");
  const inp = inputs([idx], { idx_posts_id_partial: 6 });
  const first = withIndex(inp, idx);

  const second = nextProposal(inp, first.state, rejection(first.proposal, { readOk: false, afterMs: 25.2, speedup: 0.7, indexUsage: { Q1: [idx.name] } }));
  assert.ok("proposal" in second, JSON.stringify(second));
  assert.deepEqual(second.proposal.indexes, []);
  assert.equal(second.proposal.iteration, 2);
  assert.match(second.proposal.rationale, /Removed idx_posts_id_partial: measured on the patched schema Q1 went 17\.0 → 25\.2 ms/);
  assert.doesNotMatch(second.proposal.expandSql, /idx_posts_id_partial/);
  assert.ok(second.state.rejectedCandidates.has(idx.key));

  // Without the index the target is unchanged; the rejected candidate is not brought back.
  const third = nextProposal(inp, second.state, rejection(second.proposal, { readOk: false, afterMs: 17 }));
  assert.deepEqual(third, { stop: "no measured index candidate brings Q1 to 1.5x" });
});

test("when a stronger measured candidate exists it replaces the one that fell short", () => {
  const weak = candidate("idx_posts_published", ["published"]);
  const strong = candidate("idx_posts_author_created", ["author_id", "created_at"]);
  const inp = inputs([weak, strong], { idx_posts_published: 12, idx_posts_author_created: 2 });
  const first = withIndex(inp, weak);

  const second = nextProposal(inp, first.state, rejection(first.proposal, { readOk: false, afterMs: 14, speedup: 1.2, indexUsage: { Q1: [weak.name] } }));
  assert.ok("proposal" in second, JSON.stringify(second));
  assert.deepEqual(
    second.proposal.indexes.map((i) => i.name),
    ["idx_posts_author_created"]
  );
  assert.ok(second.state.rejectedCandidates.has(weak.key));
});

test("an added index that slows another query is removed", () => {
  const idx = candidate("idx_posts_author", ["author_id"]);
  const inp = inputs([idx], { idx_posts_author: 2 });
  const first = withIndex(inp, idx);

  const second = nextProposal(
    inp,
    first.state,
    rejection(first.proposal, { afterMs: 2, speedup: 8.5, regressions: [{ queryId: "Q2", beforeMs: 4, afterMs: 9.5, pct: 137.5 }], indexUsage: { Q1: [idx.name], Q2: [idx.name] } })
  );
  assert.ok("proposal" in second, JSON.stringify(second));
  assert.deepEqual(second.proposal.indexes, []);
  assert.match(second.proposal.rationale, /Removed idx_posts_author: Q2 regressed 4\.00 → 9\.50 ms once the plan switched to it/);

  // A regression no added index explains still stops honestly.
  const none = nextProposal(inp, first.state, rejection(first.proposal, { afterMs: 2, regressions: [{ queryId: "Q2", beforeMs: 4, afterMs: 9.5, pct: 137.5 }], indexUsage: { Q1: [idx.name], Q2: [] } }));
  assert.deepEqual(none, { stop: "READ regression on Q2 with no index to remove" });
});

test("a foreign-key index is added only when no chosen index already leads with its columns", () => {
  const plan = emptyPlan();
  plan.fkIndexes.push({
    name: "posts_author_id_idx",
    table: "posts",
    tableName: "posts",
    columns: ["author_id"],
    sql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_author_id_idx ON posts (author_id)",
    rollback: "DROP INDEX CONCURRENTLY IF EXISTS posts_author_id_idx",
  });
  const own = { name: "posts_author_idx", sql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS posts_author_idx ON posts (author_id)", rollback: "DROP INDEX CONCURRENTLY IF EXISTS posts_author_idx", table: "posts", columns: ["author_id"] };

  const alone = assemblePatch(plan, []);
  assert.match(alone.expandSql, /posts_author_id_idx/);
  assert.match(alone.rollbackSql, /DROP INDEX CONCURRENTLY IF EXISTS posts_author_id_idx/);
  assert.match(alone.notes[0], /Indexed posts\(author_id\)/);

  const covered = assemblePatch(plan, [{ ...own, plainKeys: ["author_id"] }]);
  assert.doesNotMatch(covered.expandSql, /posts_author_id_idx/);
  assert.match(covered.notes[0], /posts_author_idx already leads with the new foreign key's column/);

  // A partial index does not serve every foreign-key lookup, so it does not count.
  const partial = assemblePatch(plan, [{ ...own, plainKeys: undefined }]);
  assert.match(partial.expandSql, /posts_author_id_idx/);
});

test("the rollback drops a unique constraint before the index that backs it", () => {
  const plan = emptyPlan();
  plan.rollbackMeta.push(["ALTER TABLE users DROP CONSTRAINT IF EXISTS users_email_key"]);
  plan.rollbackIndexesAfter.push("DROP INDEX CONCURRENTLY IF EXISTS users_email_key");
  const { rollbackSql } = assemblePatch(plan, [{ sql: "CREATE INDEX CONCURRENTLY IF NOT EXISTS a ON users (name)", rollback: "DROP INDEX CONCURRENTLY IF EXISTS a", table: "users", columns: ["name"] }]);
  const order = ["DROP INDEX CONCURRENTLY IF EXISTS a;", "DROP CONSTRAINT IF EXISTS users_email_key;", "DROP INDEX CONCURRENTLY IF EXISTS users_email_key;"].map((s) => rollbackSql.indexOf(s));
  assert.ok(order.every((i) => i >= 0), rollbackSql);
  assert.deepEqual([...order].sort((a, b) => a - b), order, rollbackSql);
});
