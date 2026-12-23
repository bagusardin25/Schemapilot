import type { WorkloadQuery } from "../sql/workload";
import type { IndexCandidate } from "./advisor";
import type { ReadMeasurement } from "./explain";
import { findTable, type CatalogSnapshot } from "./introspect";
import { assemblePatch, type MigrationPlan } from "./rewrite";
import type { QueryRewrite } from "./sargable";
import type { PatchProposal, ProposedIndex, VerificationResult, WhatIfResult } from "./types";
import type { GateThresholds } from "./verify";

/**
 * Deterministic optimizer: the fallback when no LLM is available or the LLM fails, and the
 * draft every LLM proposal starts from. Policy, in order:
 *   1. Preserve the developer's intent: keep the migration's own changes (made safe) and its
 *      indexes (made CONCURRENT); add an advisor index only when the measured what-if says the
 *      migration's indexes cannot reach the read target.
 *   2. On a gate rejection, apply the smallest change that addresses the measured failure:
 *      prune indexes no plan uses, consolidate into the best measured composite when the write
 *      budget is exceeded, strengthen with a measured candidate when reads are insufficient,
 *      take out an added index that did not pay off or slowed another query, revert a query
 *      rewrite that changed results.
 *   3. Stop early — honestly — when no remedy exists or the next patch would repeat one.
 */

export interface OptimizerInputs {
  plan: MigrationPlan;
  baseline: CatalogSnapshot;
  workload: WorkloadQuery[];
  rewrites: Map<string, QueryRewrite>;
  candidates: IndexCandidate[];
  whatIf: WhatIfResult[];
  targetQueryId: string | null;
  baselineReads: Map<string, ReadMeasurement>;
  hotTables: Set<string>;
  gates: GateThresholds;
}

export interface OptimizerState {
  indexes: ProposedIndex[];
  /** READs whose deterministic (sargable) rewrite is switched off. */
  disabledRewrites: Set<string>;
  /** Query rewrites authored by the OptimizerAgent model; Gate 2 verifies them like any other. */
  customRewrites: Map<string, { sql: string; note: string }>;
  /** Rewrites Gate 2 rejected, per query (never proposed again). */
  rejectedRewrites: Map<string, string[]>;
  /** Advisor candidates (by key) that Gate 3 measured and found wanting; never proposed again. */
  rejectedCandidates: Set<string>;
  dropped: Map<string, string>;
  history: { proposal: PatchProposal; result: VerificationResult }[];
}

export function emptyState(): OptimizerState {
  return {
    indexes: [],
    disabledRewrites: new Set(),
    customRewrites: new Map(),
    rejectedRewrites: new Map(),
    rejectedCandidates: new Set(),
    dropped: new Map(),
    history: [],
  };
}

export function cloneState(s: OptimizerState): OptimizerState {
  return {
    indexes: [...s.indexes],
    disabledRewrites: new Set(s.disabledRewrites),
    customRewrites: new Map(s.customRewrites),
    rejectedRewrites: new Map([...s.rejectedRewrites].map(([k, v]) => [k, [...v]])),
    rejectedCandidates: new Set(s.rejectedCandidates),
    dropped: new Map(s.dropped),
    history: [...s.history],
  };
}

export type NextStep = { proposal: PatchProposal; state: OptimizerState } | { stop: string };

export const MODEL = "deterministic-engine";
const fmt = (n: number) => (n < 10 ? n.toFixed(2) : n.toFixed(1));

function qualified(baseline: CatalogSnapshot, table: string) {
  return findTable(baseline, table)?.qualified ?? table;
}

function userIndexes(inp: OptimizerInputs): ProposedIndex[] {
  return inp.plan.userIndexes.map((u) => ({
    name: u.name,
    table: qualified(inp.baseline, u.table),
    columns: u.columns,
    plainKeys: u.plainKeys,
    sql: u.sql,
    rollback: u.rollback,
    origin: "user" as const,
    unique: u.unique,
    reason: `from the migration: ${u.original}`,
  }));
}

export function fromCandidate(c: IndexCandidate): ProposedIndex {
  return {
    name: c.name,
    table: c.table,
    columns: c.refColumns,
    plainKeys: c.where ? undefined : c.columns,
    sql: c.sql,
    rollback: c.rollback,
    origin: "advisor",
    reason: c.reason,
    candidateKey: c.key,
  };
}

function whatIfFor(inp: OptimizerInputs, id: string) {
  return inp.whatIf.find((w) => w.id === id && w.ok);
}

function targetMs(inp: OptimizerInputs, id: string): number | null {
  const t = inp.targetQueryId;
  if (!t) return null;
  return whatIfFor(inp, id)?.perQuery[t]?.ms ?? null;
}

function baseTargetMs(inp: OptimizerInputs): number | null {
  const t = inp.targetQueryId;
  const b = t ? inp.baselineReads.get(t) : undefined;
  return b?.ok ? b.medianMs : null;
}

function meetsTarget(inp: OptimizerInputs, ms: number | null, margin = 1): boolean {
  const base = baseTargetMs(inp);
  if (base === null || ms === null || ms <= 0) return false;
  return base / ms >= inp.gates.minReadSpeedup * margin;
}

function whatIfWrite(inp: OptimizerInputs, id: string): number | null {
  return whatIfFor(inp, id)?.writeOverheadPct ?? null;
}

function writeNote(inp: OptimizerInputs, id: string): string {
  const w = whatIfWrite(inp, id);
  return w === null ? "" : `, what-if write cost ${w >= 0 ? "+" : ""}${w}% per row`;
}

/**
 * Measured candidates the target plan actually uses. Candidates whose measured what-if write
 * cost fits the budget (with a 20% noise margin) come first; within a group, fastest first,
 * and near-ties go to the cheaper write cost, then the narrower index.
 */
function rankedCandidates(inp: OptimizerInputs, exclude: Set<string> = new Set()): IndexCandidate[] {
  const t = inp.targetQueryId;
  if (!t) return [];
  const limit = inp.gates.writeBudgetPct * 0.8;
  const scored = inp.candidates
    .filter((c) => !exclude.has(c.key))
    .map((c) => ({ c, w: whatIfFor(inp, c.key) }))
    .filter((x) => x.w?.perQuery[t] && x.w.perQuery[t].indexesUsed.includes(x.c.name))
    .map((x) => ({ c: x.c, ms: x.w!.perQuery[t].ms, width: x.c.columns.length + x.c.include.length, write: x.w!.writeOverheadPct }));
  const fits = (x: { write: number | null }) => x.write === null || x.write <= limit;
  scored.sort((a, b) => {
    if (fits(a) !== fits(b)) return fits(a) ? -1 : 1;
    const close = Math.abs(a.ms - b.ms) <= Math.max(0.05, 0.1 * Math.min(a.ms, b.ms));
    if (close && a.write !== null && b.write !== null && Math.abs(a.write - b.write) >= 5) return a.write - b.write;
    if (close && a.width !== b.width) return a.width - b.width;
    return a.ms - b.ms;
  });
  return scored.map((s) => s.c);
}

function legacyColumns(plan: MigrationPlan): string[] {
  const out: string[] = [];
  for (const [table, cols] of plan.swapped) for (const c of cols) out.push(`${table}.${`${c}_old`.slice(0, 63)}`);
  return out;
}

function comment(i: ProposedIndex): string {
  const why =
    i.origin === "user" ? "From the migration (now CONCURRENTLY, outside any transaction)" : i.origin === "agent" ? `OptimizerAgent: ${i.reason}` : `Advisor: ${i.reason}`;
  return why.replace(/\s+/g, " ").slice(0, 220);
}

/** READ rewrites a state applies: agent rewrites first, then enabled sargable rewrites. */
export function stateRewrites(inp: OptimizerInputs, state: OptimizerState): { queryId: string; sql: string; note: string }[] {
  const out: { queryId: string; sql: string; note: string }[] = [];
  for (const q of inp.workload) {
    if (q.type !== "READ") continue;
    const custom = state.customRewrites.get(q.id);
    if (custom) {
      out.push({ queryId: q.id, sql: custom.sql, note: custom.note });
      continue;
    }
    const r = inp.rewrites.get(q.id);
    if (r && !state.disabledRewrites.has(q.id)) out.push({ queryId: r.queryId, sql: r.sql, note: r.changes.join("; ") });
  }
  return out;
}

export interface ProposalMeta {
  author: "llm" | "deterministic";
  model: string;
  tokens?: number;
  latencyMs?: number;
}

/**
 * A later correction swapped the advisor index `from` for `to`: reasons recorded for the
 * migration's own dropped indexes ("replaced by <from>") must name the index the patch ships.
 */
function retarget(state: OptimizerState, from: string, to: string) {
  const whole = new RegExp(`(?<![A-Za-z0-9_])${from.replace(/[^A-Za-z0-9_]/g, "\\$&")}(?![A-Za-z0-9_])`, "g");
  for (const [name, reason] of state.dropped) state.dropped.set(name, reason.replace(whole, () => to));
}

/** A reason that says another index stands in, without having to name it. */
const REPLACEMENT_WORDING = /\b(?:replaced|superseded|consolidated|subsumed|covered|merged|folded)\s+(?:by|into|with|in)\b|\bin favou?r of\b/i;
/** …unless it points at something that was there before the patch. */
const EXISTING_WORDING = /\b(?:existing|already|primary key|pkey|unique constraint)\b/i;

/**
 * Why each migration index is absent, as true of THIS patch. A reason is written when the index
 * leaves the patch and can outlive what it says: "replaced by X" stops being true once a later
 * iteration takes X out as well (for a query rewrite, say). Such a reason is restated from the
 * indexes the patch really builds, so no report describes an index that only a rejected
 * iteration had.
 */
export function currentDropReasons(inp: OptimizerInputs, state: OptimizerState): { name: string; reason: string }[] {
  const shipped = new Set(state.indexes.map((i) => i.name));
  /** Index name → the last iteration whose (rejected) patch built it. */
  const tried = new Map<string, number>();
  for (const h of state.history) for (const i of h.proposal.indexes) tried.set(i.name, h.proposal.iteration);
  const gone = [...new Set([...tried.keys(), ...inp.candidates.map((c) => c.name)])].filter((n) => !shipped.has(n) && !state.dropped.has(n));
  const names = (n: string) => new RegExp(`(?<![A-Za-z0-9_])${n.replace(/[^A-Za-z0-9_]/g, "\\$&")}(?![A-Za-z0-9_])`);

  return [...state.dropped].map(([name, reason]) => {
    const own = inp.plan.userIndexes.find((u) => u.name === name);
    const table = own ? qualified(inp.baseline, own.table) : null;
    const onTable = table ? state.indexes.filter((i) => i.table === table) : state.indexes;
    const named = gone.find((n) => names(n).test(reason));
    const unnamed = !onTable.length && REPLACEMENT_WORDING.test(reason) && !EXISTING_WORDING.test(reason);
    if (!named && !unnamed) return { name, reason };
    const where = table ? ` on ${table}` : "";
    const now = onTable.length ? `the patch builds ${onTable.map((i) => i.name).join(", ")}${where} instead` : `the patch builds no index${where}`;
    const iteration = named ? tried.get(named) : undefined;
    return { name, reason: `not created: ${now}${iteration ? ` (its replacement from iteration ${iteration} was rejected by the gates)` : ""}` };
  });
}

/** Assembles the lock-safe patch for a state (expand / contract / rollback + rewrites). */
export function buildProposal(
  inp: OptimizerInputs,
  state: OptimizerState,
  iteration: number,
  strategy: string,
  why: string[],
  meta: ProposalMeta = { author: "deterministic", model: MODEL }
): PatchProposal {
  const patch = assemblePatch(
    inp.plan,
    state.indexes.map((i) => ({ name: i.name, sql: i.sql, rollback: i.rollback, table: i.table, columns: i.columns, plainKeys: i.plainKeys, comment: comment(i) }))
  );
  const notes = [...inp.plan.notes, ...patch.notes];
  const optimizedQueries = stateRewrites(inp, state);
  const droppedIndexes = currentDropReasons(inp, state);

  const lines: string[] = [...why];
  if (notes.length) lines.push(...notes.map((n) => `Lock safety: ${n}`));
  if (inp.plan.unresolved.length) lines.push(...inp.plan.unresolved.map((u) => `Unresolved (kept verbatim, Gate 1 will judge it): ${u}`));
  if (optimizedQueries.length) lines.push(...optimizedQueries.map((q) => `Query ${q.queryId}: ${q.note}`));
  for (const d of droppedIndexes) lines.push(`Dropped ${d.name}: ${d.reason}`);
  if (inp.plan.irreversible.length) lines.push(`Irreversible by design (not restorable by rollback): ${inp.plan.irreversible.join("; ")}.`);

  return {
    iteration,
    author: meta.author,
    model: meta.model,
    tokens: meta.tokens,
    latencyMs: meta.latencyMs,
    strategy,
    expandSql: patch.expandSql,
    contractSql: patch.contractSql,
    rollbackSql: patch.rollbackSql,
    optimizedQueries,
    indexes: [...state.indexes],
    droppedIndexes,
    rationale: lines.join("\n"),
    notes,
    allowedExtraColumns: legacyColumns(inp.plan),
    cutovers: [...inp.plan.cutovers],
    irreversible: [...inp.plan.irreversible],
    unresolved: [...inp.plan.unresolved],
  };
}

/** Iteration 1. */
export function initialProposal(inp: OptimizerInputs): { proposal: PatchProposal; state: OptimizerState } {
  const state: OptimizerState = { ...emptyState(), indexes: userIndexes(inp) };
  const why: string[] = [];
  let strategy = "Intent-preserving zero-downtime rewrite";
  const t = inp.targetQueryId;
  const base = baseTargetMs(inp);
  if (t && base !== null) {
    const fast = base < inp.gates.fastQueryMs;
    const userMs = state.indexes.length ? targetMs(inp, "user") : null;
    const userEnough = state.indexes.length > 0 && meetsTarget(inp, userMs, 1.15);
    if (fast) {
      why.push(`Target ${t} already runs in ${fmt(base)} ms; no new index is needed for reads.`);
    } else if (userEnough) {
      why.push(`What-if on the seeded data: the migration's own index${state.indexes.length === 1 ? "" : "es"} bring ${t} from ${fmt(base)} to ${fmt(userMs!)} ms — kept as written, built CONCURRENTLY.`);
    } else {
      const best = rankedCandidates(inp)[0];
      if (best) {
        state.indexes.push(fromCandidate(best));
        const ms = targetMs(inp, best.key)!;
        why.push(
          `${state.indexes.length > 1 ? `The migration's indexes ${userMs !== null ? `only reach ${fmt(userMs)} ms` : "do not serve the target"}; ` : ""}advisor index ${best.name} measured ${fmt(base)} → ${fmt(ms)} ms on ${t} (${best.reason}${writeNote(inp, best.key)}).`
        );
        strategy = state.indexes.length > 1 ? "Intent-preserving rewrite + advisor index" : "Zero-downtime rewrite + advisor index";
      } else {
        why.push(`No measured index candidate improves ${t}; the patch only makes the migration safe.`);
      }
    }
  }
  return { proposal: buildProposal(inp, state, 1, strategy, why), state };
}

function sameSql(a: string, b: string) {
  const n = (s: string) => s.replace(/\s+/g, " ").replace(/;$/, "").trim().toLowerCase();
  return n(a) === n(b) || n(b).includes(n(a)) || n(a).includes(n(b));
}

export function samePatch(a: PatchProposal, b: PatchProposal) {
  const q = (p: PatchProposal) => p.optimizedQueries.map((x) => `${x.queryId}:${x.sql}`).sort().join("|");
  return a.expandSql === b.expandSql && a.contractSql === b.contractSql && q(a) === q(b);
}

/** Iteration k+1 from the verdict of iteration k, or an honest stop. */
export function nextProposal(inp: OptimizerInputs, prev: OptimizerState, last: { proposal: PatchProposal; result: VerificationResult }): NextStep {
  const d = last.result.diagnostics;
  const state = cloneState(prev);
  state.history.push(last);
  const changes: string[] = [];
  const budget = inp.gates.writeBudgetPct;
  const t = inp.targetQueryId;
  /** Ranked candidates, minus the ones a gate has already measured and rejected. */
  const ranked = (exclude: Iterable<string> = []) => rankedCandidates(inp, new Set([...exclude, ...state.rejectedCandidates]));
  const reject = (i: ProposedIndex) => {
    state.indexes = state.indexes.filter((x) => x !== i);
    if (i.candidateKey) state.rejectedCandidates.add(i.candidateKey);
  };

  // Gate 1 — the deterministic rewriter already emits the safest form it knows.
  if (d.lock.parseError) return { stop: `the patch does not parse: ${d.lock.parseError}` };
  if (d.lock.executionError) {
    const bad = state.indexes.find((i) => sameSql(i.sql, d.lock.executionError!.statement));
    if (bad?.origin === "advisor") {
      reject(bad);
      changes.push(`Removed ${bad.name}: it failed to build (${d.lock.executionError.error}).`);
    } else {
      return { stop: `statement fails during ${d.lock.executionError.phase}: ${d.lock.executionError.error} — no safe automatic alternative` };
    }
  }
  if (d.lock.blocking.length) {
    const unresolved = inp.plan.unresolved.length ? ` Unresolved: ${inp.plan.unresolved.join("; ")}` : "";
    return { stop: `blocking lock hazards remain in statements the deterministic rewriter cannot make safe (${[...new Set(d.lock.blocking.map((b) => b.rule))].join(", ")}).${unresolved}` };
  }
  if (d.lock.rewrites.length) return { stop: `a table rewrite was still observed (${d.lock.rewrites.map((r) => r.tables.join(", ")).join("; ")})` };
  if (d.lock.missingIntent.length || d.lock.unexpectedChanges.length) {
    return { stop: `schema intent mismatch: ${[...d.lock.missingIntent, ...d.lock.unexpectedChanges].slice(0, 3).join("; ")}` };
  }
  const rb = d.lock.rollback;
  if (rb && (!rb.ok || !rb.schemaMatches || rb.dataMismatches.length)) {
    return { stop: `rollback does not restore the baseline: ${rb.ok ? [...rb.schemaDiff, ...rb.dataMismatches].slice(0, 2).join("; ") : rb.error}` };
  }

  // Gate 2 — only a query rewrite can be undone safely.
  for (const m of d.equivalence.queryMismatches) {
    const failedSql = last.proposal.optimizedQueries.find((q) => q.queryId === m.queryId)?.sql;
    if (m.rewriteAtFault && failedSql) state.rejectedRewrites.set(m.queryId, [...(state.rejectedRewrites.get(m.queryId) ?? []), failedSql]);
    if (m.rewriteAtFault && state.customRewrites.has(m.queryId)) {
      // Conservative: back to the SQL as written, not to an intermediate rewrite.
      state.customRewrites.delete(m.queryId);
      state.disabledRewrites.add(m.queryId);
      changes.push(`Reverted the agent's rewrite of ${m.queryId}: it returned different rows (${m.reason}).`);
    } else if (m.rewriteAtFault && !state.disabledRewrites.has(m.queryId)) {
      state.disabledRewrites.add(m.queryId);
      changes.push(`Reverted the rewrite of ${m.queryId}: it returned different rows (${m.reason}).`);
    } else {
      return { stop: `${m.queryId} returns different rows on the patched schema (${m.reason})` };
    }
  }
  if (d.equivalence.dataMismatches.length) {
    return { stop: `table data differs from the migration as written (${d.equivalence.dataMismatches.map((x) => `${x.table}: ${x.detail}`).join("; ")})` };
  }
  if (d.equivalence.writeErrors.length) {
    return { stop: `workload writes fail on the patched schema (${d.equivalence.writeErrors.map((w) => `${w.queryId}: ${w.error}`).join("; ")})` };
  }

  // Gate 3 — price indexes with the measured numbers.
  const bm = d.benchmark;
  const onHot = (i: ProposedIndex) => inp.hotTables.has(i.table);
  /** Indexes this gate may trade for write cost. */
  const optional = (i: ProposedIndex) => !i.unique;
  if (bm.evaluated && !bm.writeOk) {
    const hotNow = state.indexes.filter((i) => onHot(i) && optional(i));
    const best = ranked()[0];
    const bestMs = best ? targetMs(inp, best.key) : null;
    // One measured composite that meets the read target at least as well as the current set is
    // strictly better on both axes: fewer indexes to maintain, same or faster reads.
    const consolidate =
      best !== undefined &&
      hotNow.length > 1 &&
      meetsTarget(inp, bestMs, 1.1) &&
      (bm.afterMs === null || (bestMs !== null && bestMs <= bm.afterMs * 1.1));
    if (consolidate && best) {
      for (const r of hotNow) {
        state.indexes = state.indexes.filter((x) => x !== r);
        if (r.origin !== "user") continue;
        state.dropped.set(
          r.name,
          bm.unusedIndexes.includes(r.name)
            ? `no workload query plan uses it; together the migration's indexes cost +${bm.writeOverheadPct}% per written row (budget ${budget}%)`
            : `replaced by ${best.name}: one composite index serves the workload inside the ${budget}% write budget`
        );
      }
      state.indexes.push(fromCandidate(best));
      changes.push(
        `Consolidated ${hotNow.length} indexes (+${bm.writeOverheadPct}% write cost) into ${best.name} (what-if ${t}: ${fmt(bestMs ?? 0)} ms vs ${fmt(bm.afterMs ?? 0)} ms measured${writeNote(inp, best.key)}).`
      );
    }
    const unused = consolidate ? [] : state.indexes.filter((i) => optional(i) && bm.unusedIndexes.includes(i.name));
    for (const u of unused) {
      state.indexes = state.indexes.filter((x) => x !== u);
      if (u.origin === "user") state.dropped.set(u.name, `no workload query plan uses it, while the indexes of iteration ${last.proposal.iteration} cost +${bm.writeOverheadPct}% per written row (budget ${budget}%)`);
      changes.push(`Pruned ${u.name}: unused by every READ plan.`);
    }
    const lastOnHot = last.proposal.indexes.filter(onHot).length;
    const perIndex = (bm.writeOverheadPct ?? 0) / Math.max(1, lastOnHot);
    const remaining = state.indexes.filter((i) => onHot(i) && optional(i));
    const allRemaining = state.indexes.filter(onHot).length;
    if (consolidate) {
      // done
    } else if (remaining.length > 1 && perIndex * allRemaining > budget && best) {
      for (const r of remaining) {
        state.indexes = state.indexes.filter((x) => x !== r);
        if (r.origin === "user") state.dropped.set(r.name, `replaced by ${best.name}: one composite index serves the workload inside the ${budget}% write budget`);
      }
      state.indexes.push(fromCandidate(best));
      changes.push(`Consolidated ${remaining.length} indexes into ${best.name} (what-if ${t}: ${fmt(targetMs(inp, best.key) ?? 0)} ms${writeNote(inp, best.key)}).`);
    } else if (remaining.length === 1 && best && remaining[0].candidateKey !== best.key) {
      // Same write price (one index), better reads: upgrade a kept index whose keys are a prefix of the best composite.
      const cur = remaining[0];
      const curKeys = cur.origin === "user" ? inp.plan.userIndexes.find((u) => u.name === cur.name)?.columns ?? cur.columns : cur.columns;
      const bestMs = targetMs(inp, best.key);
      const prefix = curKeys.length < best.columns.length && curKeys.every((c, i) => best.columns[i] === c);
      if (prefix && bestMs !== null && (bm.afterMs === null || bestMs <= bm.afterMs * 0.6)) {
        state.indexes = state.indexes.filter((x) => x !== cur);
        if (cur.origin === "user") state.dropped.set(cur.name, `superseded by ${best.name}, which starts with the same key${curKeys.length === 1 ? "" : "s"} (${curKeys.join(", ")}) and also serves ${best.queries.join(", ")}`);
        else retarget(state, cur.name, best.name);
        state.indexes.push(fromCandidate(best));
        changes.push(`Upgraded ${cur.name} to ${best.name} (what-if ${t}: ${fmt(bestMs)} ms${writeNote(inp, best.key)}).`);
      }
    }
    if (!changes.length) {
      const cur = state.indexes.filter((i) => onHot(i) && optional(i));
      const width = (i: ProposedIndex) => i.columns.length;
      const lighter = ranked(cur.map((i) => i.candidateKey ?? "")).find(
        (c) => meetsTarget(inp, targetMs(inp, c.key), 1.1) && cur.every((i) => c.columns.length + c.include.length < width(i))
      );
      if (lighter && cur.length === 1) {
        const old = cur[0];
        state.indexes = state.indexes.filter((x) => x !== old);
        if (old.origin === "user") state.dropped.set(old.name, `replaced by the lighter ${lighter.name} to fit the ${budget}% write budget`);
        else retarget(state, old.name, lighter.name);
        state.indexes.push(fromCandidate(lighter));
        changes.push(`Replaced ${old.name} with the lighter ${lighter.name} (what-if ${t}: ${fmt(targetMs(inp, lighter.key) ?? 0)} ms${writeNote(inp, lighter.key)}).`);
      } else {
        const pinned = state.indexes.filter((i) => onHot(i) && i.unique).map((i) => i.name);
        const why = pinned.length ? `. ${pinned.join(", ")} ${pinned.length === 1 ? "is UNIQUE, so it stays: it decides" : "are UNIQUE, so they stay: they decide"} which rows the table accepts. Accept the cost by raising the budget` : "";
        return { stop: `the lightest index set that meets the read target still costs +${bm.writeOverheadPct}% per written row (budget ${budget}%)${why}` };
      }
    }
  }

  if (bm.evaluated && !bm.readOk) {
    const present = state.indexes.map((i) => i.candidateKey).filter(Boolean) as string[];
    const best = ranked(present)[0];
    const bestMs = best ? targetMs(inp, best.key) : null;
    if (best && bestMs !== null && (bm.afterMs === null || bestMs < bm.afterMs * 0.8)) {
      // The advisor indexes it replaces were measured on the patched schema and fell short.
      for (const i of state.indexes.filter((x) => x.origin === "advisor" && x.table === best.table)) {
        reject(i);
        retarget(state, i.name, best.name);
      }
      state.indexes.push(fromCandidate(best));
      changes.push(`Added ${best.name} for ${t} (what-if ${fmt(bestMs)} ms vs ${fmt(bm.afterMs ?? 0)} ms measured${writeNote(inp, best.key)}).`);
    } else if (!changes.length) {
      // Nothing stronger to try. An index this patch added that the gate measured as no help is
      // dead weight on every write, so the next patch ships without it.
      const noGain = bm.beforeMs !== null && bm.afterMs !== null && bm.afterMs >= bm.beforeMs * 0.95;
      const usedByTarget = new Set(t ? bm.indexUsage[t] ?? [] : []);
      const idle = state.indexes.filter((i) => i.origin !== "user" && (bm.unusedIndexes.includes(i.name) || (noGain && usedByTarget.has(i.name))));
      if (!idle.length) return { stop: `no measured index candidate brings ${t} to ${inp.gates.minReadSpeedup}x` };
      idle.forEach(reject);
      changes.push(
        `Removed ${idle.map((i) => i.name).join(", ")}: measured on the patched schema ${t} went ${fmt(bm.beforeMs ?? 0)} → ${fmt(bm.afterMs ?? 0)} ms, so ${idle.length === 1 ? "it does" : "they do"} not earn the write cost.`
      );
    }
  }

  if (bm.evaluated && bm.regressions.length && !changes.length) {
    // An index this patch added that the slower query's plan switched to is the cause.
    const slowed = (i: ProposedIndex) => bm.regressions.filter((r) => (bm.indexUsage[r.queryId] ?? []).includes(i.name));
    const suspects = state.indexes.filter((i) => i.origin !== "user" && slowed(i).length > 0);
    if (!suspects.length) return { stop: `READ regression on ${bm.regressions.map((r) => r.queryId).join(", ")} with no index to remove` };
    for (const s of suspects) {
      const hit = slowed(s);
      changes.push(`Removed ${s.name}: ${hit.map((r) => `${r.queryId} regressed ${fmt(r.beforeMs)} → ${fmt(r.afterMs)} ms`).join(", ")} once the plan switched to it.`);
      reject(s);
    }
  }
  if (!changes.length) return { stop: "no further deterministic remedy for the reported failure" };

  const strategy = changes.some((c) => c.startsWith("Consolidated") || c.startsWith("Upgraded") || c.startsWith("Pruned"))
    ? "Write-budget correction: prune + consolidate indexes"
    : changes.some((c) => c.startsWith("Reverted"))
      ? "Semantic correction: revert query rewrite"
      : changes.some((c) => c.startsWith("Added"))
        ? "Read-target correction: stronger index"
        : changes.some((c) => c.startsWith("Replaced"))
          ? "Write-budget correction: lighter index"
          : changes.some((c) => c.startsWith("Removed"))
            ? "Read correction: remove an index that did not pay off"
            : "Correction";
  const proposal = buildProposal(inp, state, last.proposal.iteration + 1, strategy, [`Self-correction after iteration ${last.proposal.iteration}: ${changes.join(" ")}`]);
  const repeat = state.history.find((h) => samePatch(h.proposal, proposal));
  if (repeat) return { stop: `the only remaining remedy would repeat iteration ${repeat.proposal.iteration}` };
  return { proposal, state };
}
