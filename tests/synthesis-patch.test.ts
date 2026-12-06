import assert from "node:assert/strict";
import { test } from "node:test";
import { MockLanguageModelV4 } from "ai/test";
import type { GateId, GateVerdictRecord } from "../src/lib/types";
import type { LockAudit } from "../src/server/agents/lock-auditor";
import { patchClaimError, runSynthesizer, type Synthesis } from "../src/server/agents/synthesizer";
import type { IndexCandidate } from "../src/server/engine/advisor";
import type { ReadMeasurement } from "../src/server/engine/explain";
import type { CatalogSnapshot } from "../src/server/engine/introspect";
import type { AuditLab } from "../src/server/engine/lab";
import { buildProposal, emptyState, fromCandidate, type OptimizerInputs, type OptimizerState } from "../src/server/engine/optimizer";
import { emptyPlan } from "../src/server/engine/rewrite";
import type { PatchProposal, ProposedIndex, VerificationResult } from "../src/server/engine/types";
import { parseRouting, PROVIDER_RING, type LlmContext, type ProviderName } from "../src/server/llm/providers";
import { buildReport, statementsOf, synthesisFacts, type IterationRun, type ReportContext } from "../src/server/orchestrator/report";
import type { WorkloadQuery } from "../src/server/sql/workload";

/**
 * The summary, the rollout and the PR comment may only describe the patch that was verified.
 * The fixture is the loop that used to go wrong: iteration 1 keeps the migration's four indexes
 * and iteration 2 replaces them with one composite index (both rejected by Gate 3 for write
 * cost); iteration 3 passes with a query rewrite and no DDL at all.
 */

const COMPOSITE = "idx_orders_customer_id_status_cov";
const MIGRATION_INDEXES = ["idx_orders_customer", "idx_orders_status", "idx_orders_created", "idx_orders_total"];
const Q1 = "SELECT customer_id, count(*) FILTER (WHERE lower(status) = 'paid') AS paid FROM orders GROUP BY customer_id";
const Q1_REWRITTEN = "SELECT customer_id, count(*) FILTER (WHERE status = 'paid') AS paid FROM orders GROUP BY customer_id";

const query = (id: string, type: "READ" | "WRITE", sql: string): WorkloadQuery => ({
  id,
  label: id,
  type,
  sql,
  kind: type === "READ" ? "SelectStmt" : "InsertStmt",
  node: {},
  tables: ["orders"],
  timeDependent: false,
  hasOrderBy: false,
  hasLimit: false,
});
const workload = [query("Q1", "READ", Q1), query("W1", "WRITE", "INSERT INTO orders (customer_id, status) VALUES (1, 'paid')")];

const candidate: IndexCandidate = {
  key: "orders|customer_id,status|",
  name: COMPOSITE,
  table: "orders",
  tableName: "orders",
  columns: ["customer_id", "status"],
  include: ["total"],
  where: null,
  sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${COMPOSITE} ON orders (customer_id, status) INCLUDE (total)`,
  whatIfSql: `CREATE INDEX ${COMPOSITE} ON orders (customer_id, status) INCLUDE (total)`,
  rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${COMPOSITE}`,
  reason: "what-if",
  queries: ["Q1"],
  refColumns: ["customer_id", "status", "total"],
  variant: "covering",
};

function optimizerInputs(): OptimizerInputs {
  const plan = emptyPlan();
  for (const name of MIGRATION_INDEXES) {
    const column = name.replace("idx_orders_", "");
    plan.userIndexes.push({
      name,
      table: "orders",
      unique: false,
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${name} ON orders (${column})`,
      rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${name}`,
      columns: [column],
      plainKeys: [column],
      original: `CREATE INDEX ${name} ON orders (${column})`,
    });
  }
  return {
    plan,
    baseline: { tables: [], enums: {}, functions: [], views: [] },
    workload,
    rewrites: new Map(),
    candidates: [candidate],
    whatIf: [],
    targetQueryId: "Q1",
    baselineReads: new Map([["Q1", { queryId: "Q1", ok: true, medianMs: 41.2 } as ReadMeasurement]]),
    hotTables: new Set(["orders"]),
    gates: { minReadSpeedup: 1.5, minBufferReductionPct: 30, writeBudgetPct: 25, fastQueryMs: 1, readRegressionPct: 20 },
  };
}

const userIndex = (inp: OptimizerInputs, name: string): ProposedIndex => {
  const u = inp.plan.userIndexes.find((x) => x.name === name)!;
  return { name, table: "orders", columns: u.columns, plainKeys: u.plainKeys, sql: u.sql, rollback: u.rollback, origin: "user", reason: `from the migration: ${u.original}` };
};

/** The reasons iteration 2 recorded when the composite index took the migration's indexes' place. */
const droppedInIteration2 = (): OptimizerState["dropped"] =>
  new Map([
    ["idx_orders_customer", `replaced by ${COMPOSITE}: one composite index serves the workload inside the 25% write budget`],
    ["idx_orders_status", `replaced by ${COMPOSITE}: one composite index serves the workload inside the 25% write budget`],
    ["idx_orders_created", "no workload query plan uses it; together the migration's indexes cost +90.4% per written row (budget 25%)"],
    ["idx_orders_total", "consolidated into the covering composite index"],
  ]);

const gates = (g3: string | null): GateVerdictRecord[] => {
  const g = (gate: GateId, passed: boolean, reason?: string, metrics: Record<string, unknown> = {}): GateVerdictRecord => ({ gate, passed, reason, metrics });
  return [
    g("lock_safety", true, "0 blocking lock hazards; rollback restored the baseline", { rollbackRestored: true }),
    g("semantic_equivalence", true, "every READ result set identical"),
    g("workload_benchmark", g3 === null, g3 ?? "Q1 12.6x faster, write cost inside the budget"),
  ];
};

function iteration(proposal: PatchProposal, rejection: string | null): IterationRun {
  const result = {
    iteration: proposal.iteration,
    passed: rejection === null,
    gates: gates(rejection),
    diagnostics: { benchmark: { alreadyOptimal: false, afterMs: 3.27, perWrite: [] } },
    feedback: rejection ?? "",
    reads: [],
    writes: [],
    proofs: [],
    targetQueryId: "Q1",
    beforeTree: null,
    afterTree: null,
    summary: { beforeReadMs: 41.2, afterReadMs: 3.27, speedupMultiplier: 12.6, bufferReductionPct: 71.4, writeOverheadPct: 1.8 },
    remainingHazards: 0,
    durationMs: 10,
  } as unknown as VerificationResult;
  return { proposal, result, durationMs: 10 };
}

/** The three proposals, assembled by the engine itself so the patch SQL is the real thing. */
function loop() {
  const inp = optimizerInputs();
  const llm = { author: "llm" as const, model: "mock-reasoning" };
  const s1 = { ...emptyState(), indexes: MIGRATION_INDEXES.map((n) => userIndex(inp, n)) };
  const p1 = buildProposal(inp, s1, 1, "Intent-preserving zero-downtime rewrite", [], llm);
  const s2 = { ...emptyState(), indexes: [fromCandidate(candidate)], dropped: droppedInIteration2(), history: [{ proposal: p1, result: {} as VerificationResult }] };
  const p2 = buildProposal(inp, s2, 2, "Consolidate into one covering composite index", [], llm);
  const s3 = {
    ...emptyState(),
    dropped: droppedInIteration2(),
    customRewrites: new Map([["Q1", { sql: Q1_REWRITTEN, note: "sargable conditional aggregation" }]]),
    history: [...s2.history, { proposal: p2, result: {} as VerificationResult }],
  };
  const p3 = buildProposal(inp, s3, 3, "Sargable query rewrite", [], llm);
  return { inp, p1, p2, p3 };
}

const WRITE_1 = "Gate 3 write regression: +90.4% per written row (budget 25%)";
const WRITE_2 = "Gate 3 write regression: +59.5% per written row (budget 25%)";

function context(iterations: IterationRun[]): ReportContext {
  const orders = {
    name: "orders",
    qualified: "orders",
    columns: ["id", "customer_id", "status", "created", "total"].map((name) => ({ name })),
    indexes: [{ name: "orders_pkey" }],
    constraints: [{ name: "orders_pkey" }],
  };
  const catalog = { tables: [orders], enums: {}, functions: [], views: [] } as unknown as CatalogSnapshot;
  const lab = {
    rowsByTable: { orders: 50_000 },
    targetQueryId: "Q1",
    workload,
    candidates: [candidate],
    baseline: catalog,
    target: catalog,
    input: { schemaSql: "", migrationSql: MIGRATION_INDEXES.map((n) => `CREATE INDEX ${n} ON orders (${n.replace("idx_orders_", "")});`).join("\n"), workloadSql: "" },
  } as unknown as AuditLab;
  const lockAudit = {
    summary: "4 lock hazards in the migration as written (4 blocking: INDEX_NOT_CONCURRENT).",
    findings: MIGRATION_INDEXES.map((n, i) => ({
      id: `orig-${i}`,
      statement: `CREATE INDEX ${n} ON orders (${n.replace("idx_orders_", "")})`,
      lockMode: "SHARE",
      severity: "high",
      impact: "writes queue",
      remediation: "CREATE INDEX CONCURRENTLY",
      rule: "INDEX_NOT_CONCURRENT",
      blocking: true,
    })),
  } as unknown as LockAudit;
  return {
    auditId: "rpt-synthesis",
    title: "demo · PR #2",
    createdAt: "2026-12-06T00:00:00.000Z",
    prUrl: "https://github.com/example/demo/pull/2",
    lab,
    lockAudit,
    iterations,
    maxIterations: 3,
    writeBudgetPct: 25,
    mode: "llm",
    modelsUsed: ["mock-reasoning"],
    primaryModel: "mock-reasoning",
    fallbackTriggered: false,
    totalTokens: 0,
    totalDurationMs: 0,
    traceLogs: [],
  };
}

/** Iterations 1 and 2 rejected for write cost, iteration 3 verified: a query rewrite with no DDL. */
function rewriteOnly() {
  const { p1, p2, p3 } = loop();
  return context([iteration(p1, WRITE_1), iteration(p2, WRITE_2), iteration(p3, null)]);
}

/** Iteration 1 rejected, iteration 2 verified: the composite index really is the patch. */
function compositeVerified() {
  const { p1, p2 } = loop();
  return context([iteration(p1, WRITE_1), iteration(p2, null)]);
}

const usage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};
const answers = (obj: Synthesis) =>
  new MockLanguageModelV4({
    doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify(obj) }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] }),
  });
function llm(models: Partial<Record<ProviderName, MockLanguageModelV4>>): LlmContext {
  const providers = PROVIDER_RING.filter((name) => models[name]).map((name) => ({
    name,
    fast: { provider: name, modelId: `${name}-fast`, model: models[name]! },
    reasoning: { provider: name, modelId: `${name}-reasoning`, model: models[name]! },
  }));
  return { enabled: true, byok: null, providers, routing: parseRouting(""), down: new Map() };
}

/** What the recorded run published: the plan of the rejected iteration 2. */
const STALE: Synthesis = {
  executiveSummary:
    "The migration as written takes {{HAZARDS_FOUND}} blocking locks. The patch replaces those indexes with a single composite index that serves the workload, drops the unused ones, and rewrites {{TARGET_QUERY}} as a sargable conditional aggregation, taking it from {{BEFORE_MS}} to {{AFTER_MS}}.",
  rolloutSteps: [
    "Run the expand phase with lock_timeout = '2s'.",
    "Apply the index changes: create the composite index that replaces the dropped ones, then drop the unused indexes.",
    "Ship the rewritten query after the indexes are valid.",
  ],
};
/** The same run, described as what was verified. */
const TRUE_TO_PATCH: Synthesis = {
  executiveSummary:
    "The migration as written builds four indexes on orders without CONCURRENTLY, taking {{HAZARDS_FOUND}} blocking locks. The verified patch creates no index: it leaves out the migration's indexes and rewrites {{TARGET_QUERY}} as a sargable conditional aggregation. On {{ROWS}} seeded rows {{TARGET_QUERY}} went from {{BEFORE_MS}} to {{AFTER_MS}} ({{SPEEDUP}}) at {{WRITE_OVERHEAD}} per-row write cost, with every result set identical by SHA-256.",
  rolloutSteps: [
    "No DDL ships with this patch, so there is no expand or contract phase to run.",
    "Take the migration's CREATE INDEX statements out of the pull request, since the patch does not create those indexes.",
    "Deploy the rewritten {{TARGET_QUERY}} with the application; Gate 2 proved it returns identical rows.",
  ],
};

test("a patch script is read as statements: comments dropped, DO bodies and literals kept whole", () => {
  assert.deepEqual(statementsOf("-- No expand-phase changes required."), []);
  assert.deepEqual(
    statementsOf("-- Phase 1\nSET lock_timeout = '2s';\nDO $$\nBEGIN\n  UPDATE t SET a = 1; -- batch\nEND\n$$;\nINSERT INTO t VALUES ('a;b', 'it''s');\n"),
    ["SET lock_timeout = '2s'", "DO $$ BEGIN UPDATE t SET a = 1; -- batch END $$", "INSERT INTO t VALUES ('a;b', 'it''s')"]
  );
});

test("a drop reason never names an index a later iteration took out again", () => {
  const { p2, p3 } = loop();
  // While the composite index is in the patch, "replaced by" is true and stays.
  assert.match(p2.droppedIndexes[0].reason, new RegExp(`^replaced by ${COMPOSITE}`));
  assert.equal(p2.droppedIndexes[3].reason, "consolidated into the covering composite index");

  assert.deepEqual(p3.indexes, []);
  const reasons = Object.fromEntries(p3.droppedIndexes.map((d) => [d.name, d.reason]));
  assert.equal(reasons.idx_orders_customer, "not created: the patch builds no index on orders (its replacement from iteration 2 was rejected by the gates)");
  assert.equal(reasons.idx_orders_total, "not created: the patch builds no index on orders", "a reason that claims a replacement without naming it is restated too");
  assert.match(reasons.idx_orders_created, /^no workload query plan uses it/, "a measured reason that names no index is kept");
  assert.doesNotMatch(p3.rationale, /replaced by|composite/);
});

test("the facts of a query-rewrite patch come from its own statements, apart from the rejected iterations", () => {
  const facts = synthesisFacts(rewriteOnly());
  const patch = facts.patch!;
  assert.equal(facts.status, "verified");
  assert.deepEqual({ expand: patch.expand, contract: patch.contract, rollback: patch.rollback }, { expand: [], contract: [], rollback: [] });
  assert.deepEqual(patch.createdIndexes, []);
  assert.deepEqual(patch.droppedExistingIndexes, []);
  assert.deepEqual(
    patch.omittedIndexes.map((i) => i.name),
    MIGRATION_INDEXES
  );
  assert.deepEqual(patch.rewrittenQueries, [{ queryId: "Q1", note: "sargable conditional aggregation" }]);
  assert.deepEqual(patch.rejectedIndexNames, [COMPOSITE]);

  // The rejected strategies are history, kept away from the account of the patch.
  assert.equal(facts.otherIterations.length, 2);
  assert.match(facts.otherIterations[1], /^Iteration 2 .*Consolidate into one covering composite index.*REJECTED/);
  assert.doesNotMatch(facts.narrative, /composite|replaced by/i);
  assert.match(facts.narrative, /Gate verdicts of the reported patch \(iteration 3\)/);
});

test("the deterministic summary and rollout of a query-rewrite patch claim no index", () => {
  const facts = synthesisFacts(rewriteOnly());
  const { executiveSummary, rolloutSteps } = facts.fallback;
  assert.match(executiveSummary, /The patch is a query rewrite only \(Q1\): it has no DDL statement, creates no index and leaves out the migration's indexes idx_orders_customer, /);
  assert.match(executiveSummary, /Q1 went from 41\.2 ms to 3\.27 ms \(12\.6x/);
  assert.doesNotMatch(executiveSummary, /composite|replac|tested rollback/i);
  assert.equal(patchClaimError(executiveSummary, facts.patch!, "summary"), null);

  assert.deepEqual(rolloutSteps, [
    "Nothing to run against the database: the patch has no expand or contract statement.",
    `Take ${MIGRATION_INDEXES.join(", ")} out of the migration: the patch does not create them.`,
    "Ship the rewritten query (Q1) with the application; Gate 2 proved it returns identical rows.",
    "The patch changes no schema, so there is nothing to roll back in the database: to undo it, ship the queries as written again.",
  ]);
  for (const step of rolloutSteps) assert.equal(patchClaimError(step, facts.patch!, "rollout"), null, step);
});

test("a summary that narrates the rejected composite index is refused, and the next provider's true one is used", async () => {
  const facts = synthesisFacts(rewriteOnly());
  // The synthesizer's ring is deepseek → google → openai.
  const run = await runSynthesizer(llm({ deepseek: answers(STALE), google: answers(TRUE_TO_PATCH) }), facts);
  assert.equal(run.author, "llm");
  assert.equal(run.model, "google-fast");
  assert.match(run.note ?? "", /deepseek-fast: answer rejected \(executive summary says indexes are replaced by another index/);
  assert.match(run.value.executiveSummary, /The verified patch creates no index: it leaves out the migration's indexes and rewrites Q1/);
  assert.match(run.value.executiveSummary, /went from 41\.2 ms to 3\.27 ms \(12\.6x\)/);
  assert.equal(run.value.rolloutSteps.length, 3);

  // The model that was told what the patch contains sees it spelled out, with history set apart.
  const prompt = JSON.stringify((await answersPrompt(facts)) ?? "");
  assert.match(prompt, /This patch has NO DDL: it is a query rewrite only/);
  assert.match(prompt, /Indexes this patch creates: NONE/);
  assert.match(prompt, /REJECTED by the gates\. History only/);
});

/** The prompt the synthesizer sends, captured from a mock model. */
async function answersPrompt(facts: ReturnType<typeof synthesisFacts>) {
  const model = answers(TRUE_TO_PATCH);
  await runSynthesizer(llm({ deepseek: model }), facts);
  return model.doGenerateCalls[0]?.prompt;
}

test("a stale rollout step alone is enough to refuse the answer; with no true answer the deterministic text stands", async () => {
  const facts = synthesisFacts(rewriteOnly());
  const staleSteps = { executiveSummary: TRUE_TO_PATCH.executiveSummary, rolloutSteps: STALE.rolloutSteps };
  const run = await runSynthesizer(llm({ deepseek: answers(staleSteps), google: answers(STALE), openai: answers(STALE) }), facts);
  assert.equal(run.author, "deterministic");
  assert.equal(run.fallback, true);
  assert.match(run.note ?? "", /deepseek-fast: answer rejected \(rollout step says an index is created or applied \("apply the index"\), but the final patch creates no index/);
  assert.deepEqual(run.value, facts.fallback);
});

test("the PR comment and the report of a query-rewrite patch mention no new or replaced index", () => {
  const ctx = rewriteOnly();
  const report = buildReport(ctx, synthesisFacts(ctx).fallback);
  const md = report.prReviewMarkdown;
  const section = (title: string) => md.slice(md.indexOf(title)).split("\n### ")[0];

  assert.doesNotMatch(md, /that the patch replaces|replaced by/);
  assert.match(section("### Migration indexes the patch does not create"), /`idx_orders_customer` — not created: the patch builds no index on orders/);
  assert.doesNotMatch(section("### Migration indexes the patch does not create"), new RegExp(COMPOSITE));
  assert.doesNotMatch(section("### Rollout"), /composite|indexes are valid|CREATE INDEX/i);
  assert.match(section("### Query rewrites"), /-- rewritten\nSELECT customer_id, count\(\*\) FILTER \(WHERE status = 'paid'\)/);
  // The rejected plan is still on record, as history.
  assert.match(section("### Iterations"), /\*\*Iteration 2\*\* \(mock-reasoning · Consolidate into one covering composite index\): REJECTED/);

  assert.equal(report.expandMigrationSql, "-- No expand-phase changes required.");
  assert.ok((report.droppedIndexes ?? []).every((d) => !d.reason.includes(COMPOSITE) && !/replaced by/.test(d.reason)));
  assert.doesNotMatch(report.executiveSummary ?? "", /composite|replac/i);
});

test("a patch that really builds a composite index may be described as one", async () => {
  const facts = synthesisFacts(compositeVerified());
  const patch = facts.patch!;
  assert.deepEqual(patch.createdIndexes, [{ name: COMPOSITE, table: "orders", composite: true, origin: "advisor" }]);
  assert.deepEqual(patch.rejectedIndexNames, []);
  assert.match(facts.fallback.executiveSummary, new RegExp(`The patch builds the index ${COMPOSITE} and leaves out the migration's indexes idx_orders_customer, `));
  assert.match(facts.fallback.rolloutSteps.join("\n"), /Let the CREATE INDEX CONCURRENTLY builds finish/);

  const honest: Synthesis = {
    executiveSummary: `The migration as written builds four indexes without CONCURRENTLY and takes {{HAZARDS_FOUND}} blocking locks. The patch replaces those indexes with a single composite index, ${COMPOSITE}, built CONCURRENTLY, and drops the unused ones from the migration. {{TARGET_QUERY}} went from {{BEFORE_MS}} to {{AFTER_MS}} at {{WRITE_OVERHEAD}} per-row write cost.`,
    rolloutSteps: [
      "Apply the index changes: create the composite index CONCURRENTLY outside any transaction block and confirm pg_index.indisvalid.",
      "Keep rollback.sql at hand: it drops the new index again.",
    ],
  };
  const run = await runSynthesizer(llm({ deepseek: answers(honest) }), facts);
  assert.equal(run.author, "llm");
  assert.equal(run.fallback, false, run.note);
  assert.match(run.value.executiveSummary, new RegExp(`a single composite index, ${COMPOSITE}, built CONCURRENTLY`));

  // Naming an index the patch does not build is still refused.
  assert.equal(patchClaimError("The patch builds idx_orders_customer_status on orders.", patch, "summary"), "names index idx_orders_customer_status, which is not in the final patch");
  assert.match(patchClaimError("The patch builds idx_orders_status alongside the composite index.", patch, "summary") ?? "", /presents idx_orders_status as part of the patch/);
  assert.equal(patchClaimError("The patch leaves out idx_orders_status, which no query plan uses.", patch, "summary"), null);
});

test("the guard tells a claim about the patch from a denial and from the migration as written", () => {
  const patch = synthesisFacts(rewriteOnly()).patch!;
  const summary = (text: string) => patchClaimError(text, patch, "summary");
  const step = (text: string) => patchClaimError(text, patch, "rollout");

  for (const ok of [
    "The patch creates no index: it rewrites Q1 as a conditional aggregation.",
    "It does not add any index and ships no DDL.",
    "The migration as written builds four indexes without CONCURRENTLY, and the patch leaves them out.",
    "The migration as written takes four blocking locks. It also adds four indexes whose write cost exceeds the budget.",
    "The patch replaces the migration's indexes with a sargable rewrite of Q1.",
    "The patch drops the migration's four indexes and rewrites Q1; lock rule INDEX_NOT_CONCURRENT no longer applies.",
    "The patch omits idx_orders_status and idx_orders_total, which no plan uses.",
  ]) {
    assert.equal(summary(ok), null, ok);
  }
  for (const ok of ["Remove the four CREATE INDEX statements from the migration.", "Ship the rewritten Q1 with the application.", "No index build is needed; skip the CREATE INDEX statements."]) {
    assert.equal(step(ok), null, ok);
  }

  for (const bad of [
    "A single composite index is created and Q1 is rewritten.",
    "The patch not only rewrites Q1 but also adds a covering index.",
    "The migration's four indexes are consolidated into one composite index.",
    "The patch keeps the migration's intent but adds an index on customer_id.",
    `The patch relies on ${COMPOSITE} for Q1.`,
    "The patch keeps idx_orders_status for the status filter.",
  ]) {
    assert.notEqual(summary(bad), null, bad);
  }
  for (const bad of ["Ship the rewritten queries after the indexes are valid.", "Then drop the unused indexes.", "Build the index CONCURRENTLY and confirm pg_index.indisvalid."]) {
    assert.notEqual(step(bad), null, bad);
  }
});
