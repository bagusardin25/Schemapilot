import { z } from "zod";
import { findTable, type CatalogSnapshot } from "../engine/introspect";
import type { LockFinding } from "../engine/locks";
import {
  buildProposal,
  cloneState,
  fromCandidate,
  samePatch,
  type NextStep,
  type OptimizerInputs,
  type OptimizerState,
} from "../engine/optimizer";
import type { PatchProposal, ProposedIndex, VerificationResult } from "../engine/types";
import { quoteIdent } from "../sql/ast";
import { splitStatements } from "../sql/parser";
import type { LlmContext } from "../llm/providers";
import { agentCall, clip, oneLine, type AgentRun } from "./common";

/**
 * OptimizerAgent. The model decides the index set (keep / add measured candidates / design up
 * to two custom indexes / drop with a reason) and may rewrite READ queries; the deterministic
 * assembler turns those decisions into the expand / contract / rollback SQL, so the patch is
 * lock-safe by construction, and the three gates verify it. On iteration > 1 the model gets the
 * exact GateFailureDiagnostic plus the deterministic engine's own suggestion.
 */

const DecisionSchema = z.object({
  strategy: z.string().describe("Short name of the approach, e.g. 'Consolidate into one covering composite index'."),
  rationale: z.string().describe("Engineering rationale and the read-vs-write tradeoff, citing only measured numbers from the prompt."),
  keepIndexes: z.array(z.string()).describe("Names of indexes from the current draft to keep."),
  addCandidates: z.array(z.string()).describe("Names of measured advisor candidates to add."),
  customIndexes: z
    .array(
      z.object({
        table: z.string(),
        columns: z.array(z.string()).describe("Key columns, in order."),
        include: z.array(z.string()).describe("INCLUDE columns (may be empty)."),
        where: z.string().nullable().describe("Partial-index predicate, or null."),
        reason: z.string(),
      })
    )
    .describe("At most 2 new indexes not in the candidate list (unmeasured: prefer measured candidates)."),
  dropReasons: z.array(z.object({ name: z.string(), reason: z.string() })).describe("For every draft index you do not keep: why."),
  queryRewrites: z
    .array(z.object({ queryId: z.string(), sql: z.string().describe("The complete rewritten SELECT."), note: z.string() }))
    .describe("READ rewrites that return exactly the same rows (same columns, names and order). Empty to keep the current SQL."),
});

type Decision = z.infer<typeof DecisionSchema>;

export interface OptimizerEnv {
  /** Catalog after the migration as written (columns the migration adds can be indexed). */
  target: CatalogSnapshot;
  /** Index names that already exist anywhere (baseline + migration). */
  takenNames: Set<string>;
  migrationSql: string;
  findings: LockFinding[];
}

export interface OptimizerTurn {
  iteration: number;
  /** The deterministic engine's proposal for this iteration (or the last one, when it found no remedy). */
  draft: { proposal: PatchProposal; state: OptimizerState };
  /** Set when the deterministic engine found no further remedy. */
  stopReason?: string;
  /** GateFailureDiagnostic of the previous iteration. */
  feedback?: string;
  history: { proposal: PatchProposal; result: VerificationResult }[];
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? "n/a" : n < 10 ? n.toFixed(2) : n.toFixed(1));

function measuredContext(inp: OptimizerInputs): string {
  const lines: string[] = [];
  const t = inp.targetQueryId;
  for (const q of inp.workload) {
    const b = inp.baselineReads.get(q.id);
    const rw = inp.rewrites.get(q.id);
    lines.push(
      `${q.id} [${q.type}]${q.id === t ? " ← TARGET (slowest read)" : ""}${b?.ok ? ` baseline ${fmt(b.medianMs)} ms, ${b.buffers} buffers, plan: ${b.shape}` : ""}\n${clip(q.sql, 1200)}${rw ? `\n  current rewrite: ${clip(rw.sql, 1200)} (${rw.changes.join("; ")})` : ""}`
    );
  }
  const wi = inp.whatIf.map((w) => {
    const per = t ? w.perQuery[t] : undefined;
    const cand = inp.candidates.find((c) => c.key === w.id);
    return `- ${w.id === "user" ? "migration's own indexes" : w.label}: ${w.ok ? `${t ?? "target"} ${fmt(per?.ms)} ms${per?.indexesUsed.length ? ` via ${per.indexesUsed.join(", ")}` : " (not used)"} · write cost ${w.writeOverheadPct === null ? "n/a" : `${w.writeOverheadPct >= 0 ? "+" : ""}${w.writeOverheadPct}%`}` : `failed: ${w.error}`}${cand ? `\n    ${cand.sql}\n    why: ${cand.reason}` : ""}`;
  });
  return `${lines.join("\n\n")}\n\n## What-if measurements (built in a transaction on the seeded data, then rolled back)\n${wi.join("\n") || "(none)"}`;
}

function draftContext(d: { proposal: PatchProposal; state: OptimizerState }): string {
  const idx = d.state.indexes.map((i) => `- ${i.name} [${i.origin}] ${i.sql}`).join("\n") || "(no indexes)";
  const rw = d.proposal.optimizedQueries.map((q) => `- ${q.queryId}: ${clip(q.sql, 600)}`).join("\n") || "(none)";
  return `strategy: ${d.proposal.strategy}\nindexes:\n${idx}\nquery rewrites:\n${rw}\nrationale:\n${clip(d.proposal.rationale, 1500)}`;
}

function historyContext(h: OptimizerTurn["history"]): string {
  return (
    h
      .map(
        (x) =>
          `Iteration ${x.proposal.iteration} (${x.proposal.author}, ${x.proposal.strategy}): ${x.result.passed ? "PASSED" : "REJECTED"} — ${x.result.gates
            .map((g) => `${g.gate} ${g.passed ? "pass" : `fail (${oneLine(g.reason ?? "", 160)})`}`)
            .join("; ")}`
      )
      .join("\n") || "(first iteration)"
  );
}

function slug(s: string) {
  return s.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
}

async function customIndex(env: OptimizerEnv, spec: Decision["customIndexes"][number], taken: Set<string>): Promise<ProposedIndex | string> {
  const t = findTable(env.target, spec.table);
  if (!t) return `unknown table ${spec.table}`;
  const has = (c: string) => t.columns.some((x) => x.name === c);
  const keys = [...new Set(spec.columns)].slice(0, 4);
  const include = [...new Set(spec.include)].filter((c) => !keys.includes(c)).slice(0, 4);
  const bad = [...keys, ...include].filter((c) => !has(c));
  if (!keys.length || bad.length) return `unknown column(s) ${bad.join(", ") || "(none given)"} on ${t.name}`;
  let name = `idx_${slug(t.name)}_${keys.map(slug).join("_")}${spec.where ? "_part" : ""}`.slice(0, 60);
  for (let i = 2; taken.has(name); i++) name = `${name.slice(0, 57)}_${i}`;
  const where = spec.where?.trim().replace(/;+$/, "");
  const sql = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(name)} ON ${t.qualified} (${keys.map(quoteIdent).join(", ")})${include.length ? ` INCLUDE (${include.map(quoteIdent).join(", ")})` : ""}${where ? ` WHERE ${where}` : ""}`;
  try {
    const stmts = await splitStatements(sql, "Agent index");
    if (stmts.length !== 1 || stmts[0].kind !== "IndexStmt") return "predicate does not form a single CREATE INDEX statement";
  } catch (e) {
    return `invalid index definition: ${oneLine((e as Error).message, 120)}`;
  }
  taken.add(name);
  return {
    name,
    table: t.qualified,
    columns: [...keys, ...include],
    plainKeys: where ? undefined : keys,
    sql,
    rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(name)}`,
    origin: "agent",
    reason: oneLine(spec.reason, 200) || "designed by OptimizerAgent",
  };
}

async function validRewrite(inp: OptimizerInputs, state: OptimizerState, r: Decision["queryRewrites"][number]): Promise<string | null> {
  const q = inp.workload.find((x) => x.id === r.queryId);
  if (!q || q.type !== "READ") return `${r.queryId} is not a READ query of the workload`;
  const sql = r.sql.trim().replace(/;+\s*$/, "");
  const norm = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();
  if (norm(sql) === norm(q.sql)) return null; // a no-op, ignored
  if ((state.rejectedRewrites.get(q.id) ?? []).some((x) => norm(x) === norm(sql))) return `${q.id}: this rewrite was already rejected by Gate 2`;
  try {
    const stmts = await splitStatements(sql, `Rewrite of ${q.id}`);
    if (stmts.length !== 1 || stmts[0].kind !== "SelectStmt") return `${q.id}: a rewrite must be exactly one SELECT`;
  } catch (e) {
    return `${q.id}: ${oneLine((e as Error).message, 120)}`;
  }
  return null;
}

async function applyDecision(
  inp: OptimizerInputs,
  env: OptimizerEnv,
  turn: OptimizerTurn,
  out: Decision
): Promise<{ proposal: PatchProposal; state: OptimizerState; notes: string[] } | string> {
  const base = turn.draft.state;
  const state = cloneState(base);
  if (turn.stopReason) state.history = [...turn.history];
  const notes: string[] = [];
  const keep = new Set(out.keepIndexes);
  const kept = base.indexes.filter((i) => keep.has(i.name));
  const taken = new Set([...env.takenNames, ...base.indexes.map((i) => i.name)]);
  const added: ProposedIndex[] = [];
  for (const name of out.addCandidates.slice(0, 4)) {
    const c = inp.candidates.find((x) => x.name === name || x.key === name);
    if (!c) {
      notes.push(`ignored unknown candidate ${name}`);
      continue;
    }
    if (![...kept, ...added].some((i) => i.name === c.name)) added.push(fromCandidate(c));
  }
  for (const spec of out.customIndexes.slice(0, 2)) {
    const ix = await customIndex(env, spec, taken);
    if (typeof ix === "string") notes.push(`ignored custom index: ${ix}`);
    else added.push(ix);
  }
  // Intent preservation: a migration index leaves the patch only with a concrete reason, and —
  // until a gate has rejected it — only when an added index on the same table replaces it.
  const reasons = new Map(out.dropReasons.map((d) => [d.name, oneLine(d.reason, 200)]));
  const gateRejected = turn.history.length > 0;
  for (const i of base.indexes) {
    if (keep.has(i.name) || i.origin !== "user") continue;
    if (i.unique) {
      kept.push(i);
      notes.push(`kept ${i.name}: a UNIQUE index decides which rows the table accepts, so it is not a cost to optimize away`);
      continue;
    }
    const reason = reasons.get(i.name);
    const replaced = added.some((a) => a.table === i.table);
    if (!reason || (!gateRejected && !replaced)) {
      kept.push(i);
      notes.push(`kept ${i.name}: the migration's own index can only be ${gateRejected ? "dropped with a stated reason" : "replaced by an index on the same table before a gate rejects it"}`);
      continue;
    }
    state.dropped.set(i.name, reason);
  }
  state.indexes = [...kept, ...added];
  for (const i of state.indexes) state.dropped.delete(i.name);

  for (const r of out.queryRewrites.slice(0, 8)) {
    const err = await validRewrite(inp, state, r);
    if (err) {
      notes.push(`ignored rewrite: ${err}`);
      continue;
    }
    const q = inp.workload.find((x) => x.id === r.queryId)!;
    const sql = r.sql.trim().replace(/;+\s*$/, "");
    if (sql.replace(/\s+/g, " ").trim().toLowerCase() === q.sql.replace(/\s+/g, " ").trim().toLowerCase()) continue;
    state.customRewrites.set(q.id, { sql, note: oneLine(r.note, 240) || "rewritten by OptimizerAgent" });
  }

  const rationale = clip(out.rationale.trim(), 1800);
  const why = [rationale, ...notes.map((n) => `Validation: ${n}`)].filter(Boolean);
  const proposal = buildProposal(inp, state, turn.iteration, oneLine(out.strategy, 120) || turn.draft.proposal.strategy, why, { author: "llm", model: "" });
  const repeat = turn.history.find((h) => samePatch(h.proposal, proposal));
  if (repeat) return `the decision repeats iteration ${repeat.proposal.iteration}`;
  return { proposal, state, notes };
}

/**
 * One OptimizerAgent turn: the model's decision is validated (unknown names dropped, custom
 * indexes and rewrites parsed) and assembled into a patch. A decision that cannot be assembled,
 * or that repeats an earlier iteration, is handed to the next provider; when none of them
 * produces a usable patch, the deterministic engine's step is used.
 *
 * Each iteration is led by a different provider (iteration 1 by the optimizer's lead, 2 by the
 * next in the ring, …), so the model that retries after a gate rejection is not the one whose
 * patch was just rejected.
 */
export async function proposeWithAgent(ctx: LlmContext, inp: OptimizerInputs, env: OptimizerEnv, turn: OptimizerTurn): Promise<AgentRun<NextStep> & { notes: string[] }> {
  const fallback = (): NextStep => (turn.stopReason ? { stop: turn.stopReason } : turn.draft);
  type Applied = { proposal: PatchProposal; state: OptimizerState; notes: string[] };
  const run = await agentCall<typeof DecisionSchema, Applied | null>(
    ctx,
    decisionSpec(inp, env, turn),
    (out) => applyDecision(inp, env, turn, out),
    () => null
  );
  const applied = run.value;
  if (run.author !== "llm" || !applied) return { ...run, value: fallback(), notes: [] };
  applied.proposal.model = run.model;
  applied.proposal.tokens = run.tokens;
  applied.proposal.latencyMs = run.latencyMs;
  return { ...run, value: { proposal: applied.proposal, state: applied.state }, notes: applied.notes };
}

function decisionSpec(inp: OptimizerInputs, env: OptimizerEnv, turn: OptimizerTurn) {
  const g = inp.gates;
  return {
    role: "optimizer" as const,
    rotation: turn.iteration - 1,
    tier: "reasoning" as const,
    schema: DecisionSchema,
    name: "PatchDecision",
    description: "Index and query-rewrite decisions for a zero-downtime PostgreSQL migration patch.",
    instructions:
      "You are OptimizerAgent inside SchemaPilot. You author the optimization part of a zero-downtime migration patch. " +
      "A deterministic assembler already makes the migration itself lock-safe (expand/backfill/contract, CONCURRENTLY, NOT VALID + VALIDATE, lock_timeout, rollback); you decide the indexes and query rewrites. " +
      `Three deterministic gates then verify the patch on realistic data: Gate 1 lock safety + rollback, Gate 2 SHA-256 result-set equivalence of every READ, Gate 3 target read ≥ ${g.minReadSpeedup}x faster or ≥ ${g.minBufferReductionPct}% fewer buffers, ` +
      `no other read more than ${g.readRegressionPct}% slower, and per-row write cost at most +${g.writeBudgetPct}%. ` +
      "Preserve the migration's intent: drop one of its indexes only with a concrete reason, and never a UNIQUE one: it enforces a rule, whatever it costs. Prefer measured candidates over unmeasured custom indexes. " +
      "Rewrites must return exactly the same rows with the same output columns (names and order); rewriting correlated subqueries into joins or CTEs and removing functions around indexed columns is welcome. " +
      "Cite only numbers that appear in the prompt. When the draft is already right, keep it and explain why.",
    prompt: [
      `## Iteration ${turn.iteration}`,
      "## Migration as written",
      clip(env.migrationSql, 4000),
      "## Lock hazards found in it (the assembler already fixes these)",
      env.findings.map((f) => `- ${f.rule} (${f.severity}): ${oneLine(f.statement, 160)}`).join("\n") || "(none)",
      "## Workload with baseline measurements",
      measuredContext(inp),
      "## Current draft (deterministic engine)",
      draftContext(turn.draft),
      "## Previous iterations",
      historyContext(turn.history),
      turn.feedback ? `## GateFailureDiagnostic from iteration ${turn.iteration - 1} — fix its root cause\n${clip(turn.feedback, 3500)}` : "",
      turn.stopReason ? `## The deterministic engine found no further remedy\n${turn.stopReason}\nPropose something different from every previous iteration, or keep the draft.` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    maxOutputTokens: 6000,
  };
}
