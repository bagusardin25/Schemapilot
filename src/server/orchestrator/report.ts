import type { AuditReport, ExplainPlanNode, GateId, IterationRecord, LockHazard, TraceLogEntry } from "@/lib/types";
import type { LockAudit } from "../agents/lock-auditor";
import type { PatchFacts, Synthesis, SynthesisFacts } from "../agents/synthesizer";
import type { CatalogSnapshot } from "../engine/introspect";
import type { AuditLab } from "../engine/lab";
import type { PatchProposal, VerificationResult } from "../engine/types";

/**
 * Maps the measured pipeline results onto the AuditReport the UI renders. Every number comes
 * from a VerificationResult or a baseline measurement; nothing here is estimated.
 */

export interface IterationRun {
  proposal: PatchProposal;
  result: VerificationResult;
  durationMs: number;
}

export interface ReportContext {
  auditId: string;
  presetId?: string;
  title: string;
  createdAt: string;
  prUrl?: string;
  lab: AuditLab;
  lockAudit: LockAudit;
  iterations: IterationRun[];
  maxIterations: number;
  writeBudgetPct: number;
  mode: "llm" | "deterministic" | "hybrid";
  modelsUsed: string[];
  primaryModel: string;
  fallbackTriggered: boolean;
  totalTokens: number;
  totalDurationMs: number;
  traceLogs: TraceLogEntry[];
  stopReason?: string;
}

const GATE_NAMES: Record<GateId, string> = {
  lock_safety: "Gate 1 · Lock & Rollback",
  semantic_equivalence: "Gate 2 · SHA-256 Equivalence",
  workload_benchmark: "Gate 3 · Read/Write Benchmark",
};

const EMPTY_TREE: ExplainPlanNode = {
  nodeType: "Not measured",
  actualTimeMs: 0,
  actualRows: 0,
  sharedHitBlocks: 0,
  sharedReadBlocks: 0,
  severity: "warning",
};

/** The iteration the report shows: the passing one, else the attempt that got furthest. */
export function pickReported(iterations: IterationRun[]): IterationRun | null {
  if (!iterations.length) return null;
  const passed = iterations.find((i) => i.result.passed);
  if (passed) return passed;
  const score = (i: IterationRun) =>
    i.result.gates.filter((g) => g.passed).length * 1000 - i.result.remainingHazards * 10 + Math.min(i.result.summary.speedupMultiplier, 100);
  return iterations.reduce((best, i) => (score(i) >= score(best) ? i : best));
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const ms = (n: number) => `${n < 10 ? round(n, 2) : round(n, 1)} ms`;
const us = (perRowMs: number) => `${round(perRowMs * 1000, 1)} µs`;
const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}%`;
const num = (n: number) => n.toLocaleString("en-US");

function hazards(audit: LockAudit): LockHazard[] {
  return audit.findings.map((f) => ({
    id: f.id,
    statement: f.statement,
    lockMode: f.lockMode,
    severity: f.severity,
    impact: f.impact,
    remediation: f.remediation,
    rule: f.rule,
    evidence: f.evidence,
  }));
}

function blockingOriginal(audit: LockAudit) {
  return audit.findings.filter((f) => f.blocking).length;
}

const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Executable statements of a patch script: comments removed, split on top-level semicolons. */
export function statementsOf(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let dollar: string | null = null;
  const flush = () => {
    if (cur.trim()) out.push(squash(cur));
    cur = "";
  };
  for (let i = 0; i < sql.length; ) {
    const ch = sql[i];
    if (dollar) {
      // Inside a dollar-quoted body (a DO block): semicolons and dashes are part of it.
      if (sql.startsWith(dollar, i)) {
        cur += dollar;
        i += dollar.length;
        dollar = null;
      } else {
        cur += ch;
        i++;
      }
    } else if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? sql.length : nl;
    } else if (ch === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      cur += sql.slice(i, j + 1);
      i = j + 1;
    } else if (ch === "$" && /^\$[A-Za-z_]*\$/.test(sql.slice(i, i + 64))) {
      dollar = /^\$[A-Za-z_]*\$/.exec(sql.slice(i, i + 64))![0];
      cur += dollar;
      i += dollar.length;
    } else if (ch === ";") {
      flush();
      i++;
    } else {
      cur += ch;
      i++;
    }
  }
  flush();
  return out;
}

const IDENT = `(?:"[^"]+"|[\\w$]+)`;
const CREATE_INDEX = new RegExp(`^CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:CONCURRENTLY\\s+)?(?:IF\\s+NOT\\s+EXISTS\\s+)?(${IDENT})\\s+ON\\s+(?:ONLY\\s+)?(${IDENT}(?:\\.${IDENT})?)\\s*(?:USING\\s+\\w+\\s*)?(\\(.*)$`, "i");
const DROP_INDEX = /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(.+?)(?:\s+(?:CASCADE|RESTRICT))?$/i;
const unquoted = (ident: string) => ident.replace(/"/g, "");

/** More than one key column, or an INCLUDE list, in `(a, b) INCLUDE (c) …`. */
function severalColumns(columnList: string): boolean {
  let depth = 0;
  for (let i = 0; i < columnList.length; i++) {
    const ch = columnList[i];
    if (ch === "(") depth++;
    else if (ch === "," && depth === 1) return true;
    else if (ch === ")" && --depth === 0) return /^\s*INCLUDE\s*\(/i.test(columnList.slice(i + 1));
  }
  return false;
}

function catalogNames(cat: CatalogSnapshot): string[] {
  return cat.tables.flatMap((t) => [t.name, ...t.columns.map((c) => c.name), ...t.indexes.map((i) => i.name), ...t.constraints.map((c) => c.name)]);
}

/** READ rewrites the patch really ships: the ones whose SQL differs from the query as written. */
function shippedRewrites(ctx: ReportContext, p: PatchProposal) {
  return p.optimizedQueries
    .map((o) => ({ ...o, original: ctx.lab.workload.find((q) => q.id === o.queryId)?.sql ?? "" }))
    .filter((o) => o.original && squash(o.original) !== squash(o.sql));
}

/**
 * What the reported patch contains, read from its own scripts. Every sentence about "the patch"
 * — the SynthesisAgent's and the deterministic one's — is held to this, never to the strategy
 * of an iteration the gates rejected.
 */
export function patchFacts(ctx: ReportContext, chosen: IterationRun): PatchFacts {
  const p = chosen.proposal;
  const expand = statementsOf(p.expandSql);
  const contract = statementsOf(p.contractSql);
  const origins = { user: "migration", advisor: "advisor", agent: "agent" } as const;
  const createdIndexes: PatchFacts["createdIndexes"] = [];
  const droppedExistingIndexes: string[] = [];
  for (const s of [...expand, ...contract]) {
    const created = CREATE_INDEX.exec(s);
    if (created) {
      const name = unquoted(created[1]);
      const own = p.indexes.find((i) => i.name === name);
      createdIndexes.push({ name, table: unquoted(created[2]), composite: severalColumns(created[3]), origin: own ? origins[own.origin] : "patch" });
    } else if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(s)) {
      createdIndexes.push({ name: "an unnamed index", table: "", composite: false, origin: "patch" });
    }
    const dropped = DROP_INDEX.exec(s);
    if (dropped) droppedExistingIndexes.push(...dropped[1].split(",").map((n) => unquoted(n.trim()).split(".").pop() ?? n));
  }

  // Index names the audit saw anywhere else: the migration's own, and those of other iterations.
  const fromMigration = new Set<string>();
  const elsewhere = new Set<string>(ctx.lab.candidates.map((c) => c.name));
  for (const i of ctx.iterations) {
    for (const x of i.proposal.indexes) (x.origin === "user" ? fromMigration : elsewhere).add(x.name);
    for (const d of i.proposal.droppedIndexes) fromMigration.add(d.name);
  }
  const shipped = new Set(createdIndexes.map((i) => i.name));
  return {
    iteration: p.iteration,
    expand,
    contract,
    rollback: statementsOf(p.rollbackSql),
    createdIndexes,
    droppedExistingIndexes,
    omittedIndexes: p.droppedIndexes.filter((d) => !shipped.has(d.name)),
    rewrittenQueries: shippedRewrites(ctx, p).map((o) => ({ queryId: o.queryId, note: o.note ?? "rewritten" })),
    rejectedIndexNames: [...elsewhere].filter((n) => !shipped.has(n) && !fromMigration.has(n)),
    schemaNames: [...new Set([...catalogNames(ctx.lab.baseline), ...catalogNames(ctx.lab.target), ...fromMigration])],
  };
}

const listOf = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** One sentence on what the reported patch contains; empty when it has no index or query change to state. */
function patchSentence(p: PatchFacts): string {
  const created = p.createdIndexes.map((i) => i.name);
  const omitted = p.omittedIndexes.map((i) => i.name);
  const rewrites = p.rewrittenQueries.map((q) => q.queryId);
  const noDdl = p.expand.length + p.contract.length === 0;
  if (!noDdl && !created.length && !omitted.length && !rewrites.length) return "";
  const does = [
    noDdl ? "has no DDL statement" : "",
    created.length ? `builds ${created.length === 1 ? "the index" : "the indexes"} ${created.join(", ")}` : "creates no index",
    omitted.length ? `leaves out the migration's ${omitted.length === 1 ? "index" : "indexes"} ${omitted.join(", ")}` : "",
    rewrites.length && !noDdl ? `rewrites ${rewrites.join(", ")}` : "",
  ].filter(Boolean);
  const head = noDdl && rewrites.length ? `The patch is a query rewrite only (${rewrites.join(", ")}): it` : "The patch";
  return `${head} ${listOf(does)}.`;
}

/** Measured values the SynthesisAgent may cite (through placeholders) and the PR comment uses. */
export function synthesisFacts(ctx: ReportContext): SynthesisFacts {
  const chosen = pickReported(ctx.iterations);
  const r = chosen?.result;
  const patch = chosen ? patchFacts(ctx, chosen) : null;
  const rows = Object.values(ctx.lab.rowsByTable).reduce((a, b) => a + b, 0);
  const found = blockingOriginal(ctx.lockAudit);
  const verified = Boolean(r?.passed);
  const target = r?.targetQueryId ?? ctx.lab.targetQueryId ?? "the target query";
  const s = r?.summary;
  /** Nothing to benchmark: no workload at all, or one with writes only. */
  const noWorkload = ctx.lab.workload.length === 0;
  const noReads = !ctx.lab.workload.some((q) => q.type === "READ");
  const noBaselineRead = !noReads && !(r?.targetQueryId ?? ctx.lab.targetQueryId);
  const readUnmeasured = noReads || noBaselineRead;
  const alreadyFast = !readUnmeasured && Boolean(r?.diagnostics.benchmark.alreadyOptimal);
  const values: Record<string, string> = {
    TARGET_QUERY: noReads ? "no READ query" : noBaselineRead ? "post-migration READ" : target,
    BEFORE_MS: readUnmeasured ? "not measured" : ms(s?.beforeReadMs ?? 0),
    AFTER_MS: readUnmeasured ? "not measured" : ms(s?.afterReadMs ?? 0),
    SPEEDUP: readUnmeasured ? "not measured" : `${s?.speedupMultiplier ?? 0}x`,
    BUFFER_REDUCTION: readUnmeasured ? "not measured" : `${Math.max(0, s?.bufferReductionPct ?? 0)}%`,
    WRITE_OVERHEAD: noWorkload ? "not measured" : signed(s?.writeOverheadPct ?? 0),
    WRITE_BUDGET: `${ctx.writeBudgetPct}%`,
    ROWS: num(rows),
    ITERATIONS: String(chosen?.proposal.iteration ?? ctx.iterations.length),
    HAZARDS_FOUND: String(found),
    HAZARDS_REMAINING: String(r?.remainingHazards ?? found),
    GATES_PASSED: String(r?.gates.filter((g) => g.passed).length ?? 0),
  };
  const rules = [...new Set(ctx.lockAudit.findings.filter((f) => f.blocking).map((f) => f.rule))];
  // The reported iteration goes into the context; every other one is handed over as history,
  // apart from the patch, so a rejected plan is never narrated as what the patch does.
  const attempt = (i: IterationRun) =>
    `by ${i.proposal.author === "llm" ? `OptimizerAgent (${i.proposal.model})` : "the deterministic engine"}, labelled "${i.proposal.strategy}": ${i.result.gates
      .map((g) => `${GATE_NAMES[g.gate]} ${g.passed ? "PASS" : `REJECTED (${g.reason ?? ""})`}`)
      .join("; ")}`;
  const otherIterations = ctx.iterations.filter((i) => i !== chosen).map((i) => `Iteration ${i.proposal.iteration} ${attempt(i)}`);
  const narrative = [
    `Lock audit of the migration as written: ${ctx.lockAudit.summary}`,
    chosen ? `Gate verdicts of the reported patch (iteration ${chosen.proposal.iteration}) ${attempt(chosen)}` : "",
    ctx.stopReason ? `Loop stopped early: ${ctx.stopReason}` : "",
    noWorkload
      ? "No workload was supplied: nothing was benchmarked, so do not cite a speedup or a latency. The audit covers lock safety, the migrated data and the rollback."
      : noReads
        ? "The workload has no READ query: no read speedup was measured, only the write cost."
        : noBaselineRead
          ? "Every READ query depends on the migrated schema, so no before/after read speedup was measured."
          : alreadyFast
            ? `The target ${target} already ran in ${ms(s?.beforeReadMs ?? 0)} before the migration, so no speedup is claimed.`
            : "",
  ]
    .filter(Boolean)
    .join("\n");

  // Rollout steps follow the phases this patch actually has, in the order its scripts run them.
  const expandSql = chosen?.proposal.expandSql ?? "";
  const contractSql = chosen?.proposal.contractSql ?? "";
  const hasBackfill = /Phase 2 · BACKFILL/.test(contractSql);
  const batchedBackfill = /Phase 2 · BACKFILL: batched/.test(contractSql);
  const irreversible = chosen?.proposal.irreversible ?? [];
  const rollbackRestored = r?.gates.find((g) => g.gate === "lock_safety")?.metrics.rollbackRestored === true;
  // What the patch ships, from its own statements: the deterministic text states nothing else.
  const created = patch?.createdIndexes ?? [];
  const omitted = patch?.omittedIndexes.map((i) => i.name) ?? [];
  const rewrites = patch?.rewrittenQueries.map((q) => q.queryId) ?? [];
  const noDdl = patch !== null && patch.expand.length + patch.contract.length === 0;
  const steps = [
    noDdl ? "Nothing to run against the database: the patch has no expand or contract statement." : "",
    omitted.length ? `Take ${omitted.join(", ")} out of the migration: the patch does not create ${omitted.length === 1 ? "it" : "them"}.` : "",
    /Phase 1 · EXPAND/.test(expandSql)
      ? "Run Phase 1 (expand) during normal traffic: every statement waits at most 2 s for its lock (lock_timeout), so retry on timeout instead of queueing traffic."
      : "",
    /CREATE (UNIQUE )?INDEX CONCURRENTLY/i.test(expandSql)
      ? "Let the CREATE INDEX CONCURRENTLY builds finish outside any transaction block, then confirm pg_index.indisvalid and rebuild any INVALID index before going on."
      : "",
    hasBackfill
      ? batchedBackfill
        ? "Run the batched backfill: it commits per batch and only takes row locks; watch replication lag between batches."
        : "Run the backfill off-peak: at least one statement is a single transaction (no single integer key to batch on), so watch its row locks and replication lag."
      : "",
    /Phase 3 · VALIDATE & CONTRACT/.test(contractSql) ? "Run Phase 3 (validate & contract): VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE, so reads and writes continue." : "",
    /-- Swap \d+/.test(contractSql) ? "Run the column swap: one short transaction of instant renames. Deploy application code that works with the new column type first." : "",
    /CREATE (UNIQUE )?INDEX CONCURRENTLY/i.test(contractSql) ? "Build the remaining indexes (they depend on swapped columns) with CREATE INDEX CONCURRENTLY and confirm pg_index.indisvalid." : "",
    rewrites.length
      ? created.length
        ? "Ship the rewritten queries after the indexes are valid; Gate 2 proved they return identical rows."
        : `Ship the rewritten ${rewrites.length === 1 ? "query" : "queries"} (${rewrites.join(", ")}) with the application; Gate 2 proved ${rewrites.length === 1 ? "it returns" : "they return"} identical rows.`
      : "",
    irreversible.length ? `Take a backup before the contract phase: rollback.sql cannot restore ${irreversible.join("; ")}.` : "",
    !rollbackRestored
      ? "Do not rely on rollback.sql yet: in the sandbox it did not restore the baseline (see Gate 1)."
      : noDdl
        ? `The patch changes no schema, so there is nothing to roll back in the database${rewrites.length ? ": to undo it, ship the queries as written again" : ""}.`
        : "Keep rollback.sql at hand: it was executed in the sandbox and restored the baseline schema and data.",
  ].filter(Boolean);
  const opening = `The migration as written takes ${found} blocking lock${found === 1 ? "" : "s"}${rules.length ? ` (${rules.join(", ")})` : ""}.`;
  // What the patch does, stated from the patch itself (nothing when it changes no index and no query).
  const does = patch && patchSentence(patch) ? ` ${patchSentence(patch)}` : "";
  const passedIn = `${does ? "It" : "The patch"} passed all three deterministic gates in iteration ${values.ITERATIONS}`;
  const rollbackRan = noDdl ? "there is no schema change to roll back" : "the rollback was executed and restored the baseline";
  const summary = verified
    ? noWorkload
      ? `${opening}${does} ${passedIn} on ${values.ROWS} seeded rows: no blocking lock remains, the migrated data matches the migration as written, and ${rollbackRan}. No workload was supplied, so nothing was benchmarked.`
      : noReads
        ? `${opening}${does} ${passedIn} on ${values.ROWS} seeded rows: the workload's writes behave the same at ${values.WRITE_OVERHEAD} per-row cost (budget ${values.WRITE_BUDGET}), and ${rollbackRan}. The workload has no READ query, so no speedup was measured.`
        : noBaselineRead
          ? `${opening}${does} ${passedIn} on ${values.ROWS} seeded rows: the workload's READ queries depend on the migrated schema (so no before/after read speedup was measured), every result set is identical by SHA-256, and ${rollbackRan}.`
          : alreadyFast
            ? `${opening}${does} ${passedIn}: on ${values.ROWS} seeded rows ${target} already ran in ${values.BEFORE_MS}, so ${created.some((i) => i.origin !== "migration") ? "no speedup is claimed" : created.length ? "the patch adds no index of its own" : "the patch creates no index"}. Per-row write cost is ${values.WRITE_OVERHEAD} (budget ${values.WRITE_BUDGET}), every result set is identical by SHA-256, and ${noDdl ? rollbackRan : "the rollback was tested"}.`
            : `${opening}${does} ${passedIn}: on ${values.ROWS} seeded rows ${target} went from ${values.BEFORE_MS} to ${values.AFTER_MS} (${values.SPEEDUP}, ${values.BUFFER_REDUCTION} fewer buffers) with ${values.WRITE_OVERHEAD} per-row write cost (budget ${values.WRITE_BUDGET}), every result set identical by SHA-256, and ${noDdl ? "no schema change to roll back" : "a tested rollback"}.`
    : `The migration as written takes ${found} blocking lock${found === 1 ? "" : "s"}${rules.length ? ` (${rules.join(", ")})` : ""}. After ${ctx.iterations.length} iteration${ctx.iterations.length === 1 ? "" : "s"} the best patch passed ${values.GATES_PASSED} of 3 gates (${r?.gates
        .filter((g) => !g.passed)
        .map((g) => `${GATE_NAMES[g.gate]}: ${g.reason ?? "rejected"}`)
        .join("; ") ?? "not evaluated"}). Do not merge it as is.`;
  return { status: verified ? "verified" : "partial", values, narrative, patch, otherIterations, fallback: { executiveSummary: summary, rolloutSteps: steps } };
}

function prReviewMarkdown(ctx: ReportContext, chosen: IterationRun | null, synthesis: Synthesis): string {
  const r = chosen?.result;
  const verified = Boolean(r?.passed);
  const rows = Object.values(ctx.lab.rowsByTable).reduce((a, b) => a + b, 0);
  const prNum = ctx.prUrl?.match(/\/pull\/(\d+)/)?.[1];
  const lines: string[] = [];
  lines.push(`## SchemaPilot ${verified ? "Verified Audit" : "Partial Proof"}${prNum ? ` — PR #${prNum}` : ""}`, "");
  lines.push(
    verified
      ? `> **Status:** VERIFIED PASS (all 3 deterministic gates passed in iteration ${chosen?.proposal.iteration})`
      : `> **Status:** PARTIAL PROOF — ${r?.gates.filter((g) => g.passed).length ?? 0}/3 gates passed after ${ctx.iterations.length} iteration(s); do not merge as is`
  );
  lines.push(
    `> **Sandbox:** Ephemeral PostgreSQL (\`PGlite\`) · **${num(rows)} seeded rows** · ${ctx.mode === "deterministic" ? "deterministic engine (no LLM)" : `agents on ${ctx.modelsUsed.join(", ")}`}`,
    ""
  );
  lines.push(synthesis.executiveSummary, "");

  if (r) {
    const t = r.targetQueryId ?? "target";
    const pair = r.reads.find((p) => p.queryId === r.targetQueryId);
    const proof = r.proofs.find((p) => p.queryId === r.targetQueryId);
    const readProofs = r.proofs.filter((p) => p.type === "READ");
    lines.push("### Proof Metrics", "| Metric | Before | After | Delta |", "| :--- | ---: | ---: | ---: |");
    if (r.targetQueryId && r.diagnostics.benchmark.afterMs !== null) {
      // A ratio of two timings under the fast-query threshold is timer noise: say so instead.
      const delta = r.diagnostics.benchmark.alreadyOptimal ? "already fast, no regression" : `${r.summary.speedupMultiplier}x faster`;
      lines.push(`| Target read (\`${t}\`) | \`${ms(r.summary.beforeReadMs)}\` | \`${ms(r.summary.afterReadMs)}\` | **${delta}** |`);
    }
    if (pair?.after) lines.push(`| Shared buffers (\`${t}\`) | \`${num(pair.before.buffers)} blocks\` | \`${num(pair.after.buffers)} blocks\` | **−${Math.max(0, r.summary.bufferReductionPct)}%** |`);
    for (const w of r.diagnostics.benchmark.perWrite.slice(0, 3)) {
      lines.push(`| Write cost per row (\`${w.queryId}\`) | \`${us(w.beforePerRowMs)}\` | \`${us(w.afterPerRowMs)}\` | **${signed(w.pct)} (budget ${ctx.writeBudgetPct}%)** |`);
    }
    const matchedReads = readProofs.filter((p) => p.matched && p.beforeHash !== "error").length;
    if (proof) lines.push(`| Result set SHA-256 (\`${t}\`) | \`${proof.beforeHash.slice(0, 10)}…\` | \`${proof.afterHash.slice(0, 10)}…\` | **${matchedReads}/${readProofs.length} READ sets identical** |`);
    lines.push(`| Blocking lock hazards | \`${blockingOriginal(ctx.lockAudit)}\` | \`${r.remainingHazards}\` | **${r.remainingHazards === 0 ? "zero-downtime safe" : "hazards remain"}** |`, "");

    lines.push(`### Gates (iteration ${chosen!.proposal.iteration})`);
    for (const g of r.gates) lines.push(`- ${g.passed ? "✅" : "❌"} **${GATE_NAMES[g.gate]}** — ${g.reason ?? (g.passed ? "pass" : "rejected")}`);
    lines.push("");
  }

  if (ctx.lockAudit.findings.length) {
    lines.push("### Lock hazards in the migration as written");
    for (const f of ctx.lockAudit.findings) lines.push(`- **${f.rule}** (${f.severity}${f.blocking ? ", blocking" : ""}) — \`${f.statement.replace(/\s+/g, " ").slice(0, 120)}\` → ${f.remediation}`);
    lines.push("");
  }

  if (ctx.iterations.length > 1 || !verified) {
    lines.push("### Iterations");
    for (const i of ctx.iterations) {
      const failed = i.result.gates.filter((g) => !g.passed);
      lines.push(
        `- **Iteration ${i.proposal.iteration}** (${i.proposal.model} · ${i.proposal.strategy}): ${i.result.passed ? "PASSED" : `REJECTED by ${failed.map((g) => `${GATE_NAMES[g.gate]} — ${g.reason ?? ""}`).join("; ")}`}`
      );
    }
    if (ctx.stopReason) lines.push(`- Loop stopped: ${ctx.stopReason}`);
    lines.push("");
  }

  // "Does not create", not "replaces": whether another index stands in is for each reason to say.
  if (chosen?.proposal.droppedIndexes.length) {
    lines.push("### Migration indexes the patch does not create");
    for (const d of chosen.proposal.droppedIndexes) lines.push(`- \`${d.name}\` — ${d.reason}`);
    lines.push("");
  }

  // Query rewrites ship with the application, so the comment shows them next to the SQL as written.
  const rewritten = chosen ? shippedRewrites(ctx, chosen.proposal) : [];
  if (rewritten.length) {
    lines.push("### Query rewrites (Gate 2 proved identical rows)");
    for (const o of rewritten) {
      lines.push(`**${o.queryId}**${o.note ? ` — ${o.note}` : ""}`, "");
      lines.push("```sql", "-- as written", o.original.trim(), "", "-- rewritten", o.sql.trim(), "```", "");
    }
  }

  lines.push("### Rollout");
  synthesis.rolloutSteps.forEach((s, i) => lines.push(`${i + 1}. ${s}`));
  lines.push("");

  if (chosen) {
    lines.push("<details><summary>Patch SQL (expand · contract · rollback)</summary>", "");
    lines.push("```sql", "-- EXPAND", chosen.proposal.expandSql, "", "-- CONTRACT", chosen.proposal.contractSql, "```", "");
    lines.push("```sql", "-- ROLLBACK", chosen.proposal.rollbackSql, "```", "", "</details>", "");
  }
  lines.push("_Generated by SchemaPilot. Every number above was measured in an ephemeral PostgreSQL sandbox; none was written by a language model._");
  return lines.join("\n");
}

export function buildReport(ctx: ReportContext, synthesis: Synthesis): AuditReport {
  const chosen = pickReported(ctx.iterations);
  const r = chosen?.result;
  const p = chosen?.proposal;
  const rows = Object.values(ctx.lab.rowsByTable).reduce((a, b) => a + b, 0);
  const found = blockingOriginal(ctx.lockAudit);
  const labels = new Map(ctx.lab.workload.map((q) => [q.id, q] as const));
  const iterationHistory: IterationRecord[] = ctx.iterations.map((i) => ({
    iteration: i.proposal.iteration,
    author: i.proposal.author,
    model: i.proposal.model,
    strategy: i.proposal.strategy,
    passed: i.result.passed,
    gates: i.result.gates,
    feedback: i.result.passed ? undefined : i.result.feedback,
    durationMs: Math.round(i.durationMs),
  }));
  return {
    id: ctx.auditId,
    presetId: ctx.presetId ?? "custom",
    title: ctx.title,
    createdAt: ctx.createdAt,
    rowsSeeded: rows,
    iterations: ctx.iterations.length,
    maxIterations: ctx.maxIterations,
    primaryModel: ctx.primaryModel,
    fallbackTriggered: ctx.fallbackTriggered,
    totalDurationMs: Math.round(ctx.totalDurationMs),
    totalTokens: ctx.totalTokens,
    summary: {
      beforeReadMs: r?.summary.beforeReadMs ?? 0,
      afterReadMs: r?.summary.afterReadMs ?? 0,
      speedupMultiplier: r?.summary.speedupMultiplier ?? 0,
      bufferReductionPct: r?.summary.bufferReductionPct ?? 0,
      writeOverheadPct: r?.summary.writeOverheadPct ?? 0,
      locksEliminated: Math.max(0, found - (r?.remainingHazards ?? found)),
      allGatesPassed: Boolean(r?.passed),
    },
    lockHazards: hazards(ctx.lockAudit),
    beforeMigrationSql: ctx.lab.input.migrationSql,
    expandMigrationSql: p?.expandSql ?? "",
    contractMigrationSql: p?.contractSql ?? "",
    rollbackSql: p?.rollbackSql ?? "",
    beforeExplainTree: r?.beforeTree ?? EMPTY_TREE,
    afterExplainTree: r?.afterTree ?? EMPTY_TREE,
    queryProofs: r?.proofs ?? [],
    prReviewMarkdown: prReviewMarkdown(ctx, chosen, synthesis),
    traceLogs: ctx.traceLogs,
    status: r?.passed ? "verified" : "partial",
    mode: ctx.mode,
    writeBudgetPct: ctx.writeBudgetPct,
    targetQueryId: r?.targetQueryId ?? ctx.lab.targetQueryId ?? undefined,
    rowsByTable: { ...ctx.lab.rowsByTable },
    modelsUsed: ctx.modelsUsed,
    prUrl: ctx.prUrl || undefined,
    executiveSummary: synthesis.executiveSummary,
    rationale: p?.rationale,
    gates: r?.gates ?? [],
    iterationHistory,
    remainingHazards: r?.remainingHazards ?? found,
    optimizedQueries: (p?.optimizedQueries ?? []).map((q) => ({
      queryId: q.queryId,
      label: labels.get(q.queryId)?.label ?? q.queryId,
      originalSql: labels.get(q.queryId)?.sql ?? "",
      optimizedSql: q.sql,
    })),
    droppedIndexes: p?.droppedIndexes ?? [],
    inputs: { schemaSql: ctx.lab.input.schemaSql, migrationSql: ctx.lab.input.migrationSql, workloadSql: ctx.lab.input.workloadSql },
  };
}

/** The terminal SSE event for a finished report (also replayed for runs that left memory). */
export function completedEvent(report: AuditReport) {
  return {
    type: "audit_completed" as const,
    auditId: report.id,
    reportUrl: `/reports/${report.id}`,
    status: report.status ?? ("partial" as const),
    summary: {
      speedupMultiplier: report.summary.speedupMultiplier,
      beforeReadMs: report.summary.beforeReadMs,
      afterReadMs: report.summary.afterReadMs,
      writeOverheadPct: report.summary.writeOverheadPct,
      allGatesPassed: report.summary.allGatesPassed,
      iterations: report.iterations,
    },
  };
}
