import { createHash } from "node:crypto";
import type { GateVerdictRecord, QueryEquivalence } from "@/lib/types";
import { Sandbox, SandboxTimeoutError, type RowsetDigest } from "../sandbox/client";
import { splitStatements, type SqlStatement } from "../sql/parser";
import type { WorkloadQuery } from "../sql/workload";
import { measureRead, measureWrite, writeCompat, type ReadMeasurement, type WriteMeasurement } from "./explain";
import {
  canonicalSchema,
  describeChange,
  diffCatalogs,
  findTable,
  indexShape,
  introspect,
  tableFingerprint,
  type CatalogSnapshot,
  type SchemaChange,
  type TableFingerprint,
} from "./introspect";
import { classifyLocks, type LockFinding } from "./locks";
import type { Cutover } from "./rewrite";
import { quoteIdent } from "../sql/ast";
import { runStatements, type RunResult, type StatementRun } from "./migration";
import type { EngineHooks, GateDiagnostics, PatchProposal, ReadPair, VerificationResult, WritePair } from "./types";

/**
 * The three deterministic gates. Every proposal (LLM or deterministic) is replayed on a fresh
 * sandbox restored from the seeded baseline snapshot:
 *
 *  Gate 1  lock rules on expand/contract/rollback · live expand → contract with table-rewrite
 *          detection · schema intent coverage against the migration as written · rollback
 *          restores the baseline schema and data fingerprints.
 *  Gate 2  table data fingerprints equal the migration as written · every READ returns the same
 *          canonical SHA-256 multiset (original SQL on the migration as written vs optimized SQL
 *          on the patch) · every WRITE still succeeds with the same affected rows.
 *  Gate 3  slowest baseline READ ≥ 1.5x faster or −30% buffers · no other READ regresses ·
 *          paired write replay (before/after in the same sandbox) stays inside the budget.
 */

export interface DigestRef {
  ok: boolean;
  digest?: RowsetDigest;
  error?: string;
}

export interface GateThresholds {
  minReadSpeedup: number;
  minBufferReductionPct: number;
  writeBudgetPct: number;
  fastQueryMs: number;
  readRegressionPct: number;
}

export interface IrreversibleScope {
  tables: Set<string>;
  columns: Set<string>;
  dataTables: Set<string>;
  /** Enums the migration only adds labels to: PostgreSQL cannot remove an enum value. */
  enums: Set<string>;
}

export interface VerifyReference {
  snapshot: Uint8Array;
  baseline: CatalogSnapshot;
  /** Fingerprints of the seeded baseline over the columns a rollback must restore. */
  baselineData: Map<string, TableFingerprint>;
  /** diff(baseline → migration as written). */
  intentDiff: SchemaChange[];
  probeOk: boolean;
  probeError?: string;
  /** Fingerprints of the migration-as-written end state (null when it failed on data). */
  probeData: Map<string, TableFingerprint> | null;
  referenceDigests: Map<string, DigestRef>;
  referenceLabel: string;
  referenceWrites: Map<string, { ok: boolean; affected: number; error?: string }>;
  baselineReads: Map<string, ReadMeasurement>;
  workload: WorkloadQuery[];
  targetQueryId: string | null;
  hotTables: Set<string>;
  rowsByTable: Record<string, number>;
  irreversible: IrreversibleScope;
  gates: GateThresholds;
}

const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n = 220) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function filterCatalog(cat: CatalogSnapshot, irr: IrreversibleScope): CatalogSnapshot {
  const colGone = (t: string, c: string) => irr.columns.has(`${t}.${c}`);
  return {
    ...cat,
    enums: Object.fromEntries(Object.entries(cat.enums).filter(([name]) => !irr.enums.has(name))),
    tables: cat.tables
      .filter((t) => !irr.tables.has(t.qualified))
      .map((t) => ({
        ...t,
        columns: t.columns.filter((c) => !colGone(t.qualified, c.name)),
        constraints: t.constraints.filter((k) => !k.columns.some((c) => colGone(t.qualified, c))),
        indexes: t.indexes.filter((i) => ![...i.columns, ...i.include].some((c) => colGone(t.qualified, c))),
      })),
  };
}

/** Change identity used to compare two diffs (index names do not matter, shapes do). */
function changeKey(c: SchemaChange): string {
  switch (c.kind) {
    case "index_added":
    case "index_dropped":
      return `${c.kind}|${indexShape(c.table, c.index)}`;
    case "column_added":
      return `${c.kind}|${c.table}|${c.column}|${c.type}|${c.notNull}|${c.defaultExpr ?? ""}`;
    case "constraint_added":
      return `${c.kind}|${c.table}|${c.name}|${c.def}|${c.validated}`;
    default:
      return JSON.stringify(c);
  }
}

/** Compares what the patch changed against what the migration as written changed. */
export function compareIntent(
  intent: SchemaChange[],
  actual: SchemaChange[],
  proposal: Pick<PatchProposal, "droppedIndexes" | "allowedExtraColumns">
): { missing: string[]; unexpected: string[]; replaced: string[] } {
  const dropped = new Set(proposal.droppedIndexes.map((d) => d.name));
  const allowedCols = new Set(proposal.allowedExtraColumns);
  const actualKeys = new Map<string, SchemaChange>();
  for (const c of actual) actualKeys.set(changeKey(c), c);
  const matched = new Set<string>();
  const missing: string[] = [];
  const replaced: string[] = [];
  const typeChanged = new Set(intent.filter((c) => c.kind === "column_type").map((c) => (c as { table: string }).table));

  for (const c of intent) {
    const k = changeKey(c);
    if (actualKeys.has(k)) {
      matched.add(k);
      continue;
    }
    if (c.kind === "index_added") {
      const sameName = actual.find((a) => a.kind === "index_added" && a.index.name === c.index.name && (a.index.unique || !c.index.unique));
      if (sameName) {
        matched.add(changeKey(sameName));
        continue;
      }
      // Leaving out a plain index is a trade-off; leaving out a UNIQUE one changes what the table accepts.
      if (c.index.unique) {
        missing.push(`UNIQUE index ${c.index.name} on ${c.table} is missing: the table would accept duplicates the migration forbids`);
        continue;
      }
      if (dropped.has(c.index.name)) {
        replaced.push(c.index.name);
        continue;
      }
    }
    if (c.kind === "constraint_added" && c.validated) {
      const notValid = actual.find((a) => a.kind === "constraint_added" && a.name === c.name && a.def === c.def && !a.validated);
      if (notValid) {
        matched.add(changeKey(notValid));
        missing.push(`constraint ${c.name} on ${c.table} is left NOT VALID (the migration validates it)`);
        continue;
      }
    }
    missing.push(describeChange(c));
  }

  const unexpected: string[] = [];
  for (const [k, c] of actualKeys) {
    if (matched.has(k)) continue;
    if (c.kind === "index_added") continue; // new indexes are the optimizer's job; Gate 3 prices them
    if (c.kind === "column_added") {
      const id = `${c.table}.${c.column}`;
      const legacy = typeChanged.has(c.table) && !c.notNull && !c.defaultExpr;
      if (allowedCols.has(id) || allowedCols.has(`${c.table.replace(/"/g, "")}.${c.column}`) || legacy) continue;
    }
    if (c.kind === "constraint_validated") continue;
    unexpected.push(describeChange(c));
  }
  return { missing, unexpected, replaced };
}

function firstDiff(ref?: string[], got?: string[]): string | undefined {
  if (!ref || !got) return undefined;
  let i = 0;
  let j = 0;
  let onlyRef: string | undefined;
  let onlyGot: string | undefined;
  while ((i < ref.length || j < got.length) && (!onlyRef || !onlyGot)) {
    if (i < ref.length && j < got.length && ref[i] === got[j]) {
      i++;
      j++;
    } else if (j >= got.length || (i < ref.length && ref[i] < got[j])) {
      onlyRef ??= ref[i];
      i++;
    } else {
      onlyGot ??= got[j];
      j++;
    }
  }
  const parts: string[] = [];
  if (onlyRef) parts.push(`expected row ${clip(onlyRef, 160)}`);
  if (onlyGot) parts.push(`patch returned ${clip(onlyGot, 160)}`);
  return parts.join(" · ") || undefined;
}

function writeReceipt(ok: boolean, affected: number, error?: string) {
  return createHash("sha256").update(ok ? `write|ok|affected=${affected}` : `write|error|${error ?? ""}`).digest("hex");
}

async function safeSplit(sql: string, label: string): Promise<{ stmts: SqlStatement[]; error: string | null }> {
  try {
    return { stmts: await splitStatements(sql, label), error: null };
  } catch (e) {
    return { stmts: [], error: (e as Error).message };
  }
}

function emptyDiagnostics(): GateDiagnostics {
  return {
    lock: { parseError: null, blocking: [], executionError: null, rewrites: [], missingIntent: [], unexpectedChanges: [], replacedIndexes: [], rollback: null },
    equivalence: { evaluated: false, dataMismatches: [], queryMismatches: [], writeErrors: [] },
    benchmark: {
      evaluated: false,
      targetQueryId: null,
      beforeMs: null,
      afterMs: null,
      speedup: null,
      bufferReductionPct: null,
      readOk: false,
      alreadyOptimal: false,
      regressions: [],
      writeOverheadPct: null,
      writeOk: false,
      perWrite: [],
      unusedIndexes: [],
      newIndexes: [],
      indexUsage: {},
    },
  };
}

/** Rows per swapped column that Gate 1 treats as written after the swap. */
const CUTOVER_ROWS = 25;

/**
 * After a column swap the application only writes the new column. Emptying the old one on a few
 * rows puts them in that state, so the rollback has to recover their value from the new column.
 * `settle` counts the rows that did not come back, then restores the exact seeded values
 * (a text '007' returns as '7') so the table fingerprint can still be compared.
 */
async function writeAfterCutover(sb: Sandbox, cat: CatalogSnapshot, cutovers: Cutover[]) {
  const probes: { cutover: Cutover; probe: string; join: string; rows: number }[] = [];
  for (const [i, c] of cutovers.entries()) {
    const pk = findTable(cat, c.table)?.constraints.find((k) => k.type === "p")?.columns;
    if (!c.reversible || !pk?.length) continue;
    const probe = `pg_temp.sp_cutover_${i}`;
    const [col, old] = [quoteIdent(c.column), quoteIdent(c.legacy)];
    const join = pk.map((k, j) => `${c.table}.${quoteIdent(k)} = p.sp_k${j}`).join(" AND ");
    await sb.exec(
      `CREATE TEMP TABLE sp_cutover_${i} AS SELECT ${pk.map((k, j) => `${quoteIdent(k)} AS sp_k${j}`).join(", ")}, ${col} AS sp_new, ${old} AS sp_old FROM ${c.table} WHERE ${col} IS NOT NULL AND ${old} IS NOT NULL LIMIT ${CUTOVER_ROWS}`
    );
    const [res] = await sb.exec(`UPDATE ${c.table} SET ${old} = NULL FROM ${probe} p WHERE ${join}`);
    probes.push({ cutover: c, probe, join, rows: res?.affectedRows ?? 0 });
  }
  return {
    rows: probes.reduce((n, p) => n + p.rows, 0),
    async settle(): Promise<string[]> {
      const lost: string[] = [];
      for (const { cutover: c, probe, join, rows } of probes) {
        const col = quoteIdent(c.column);
        const r = await sb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${c.table}, ${probe} p WHERE ${join} AND (${c.converted})::text IS DISTINCT FROM p.sp_new::text`);
        if (r.rows[0]?.n) lost.push(`${c.table}.${c.column}: ${r.rows[0].n} of ${rows} rows written after the column swap lost their value in the rollback`);
        await sb.exec(`UPDATE ${c.table} SET ${col} = p.sp_old FROM ${probe} p WHERE ${join} AND ${c.table}.${col}::text IS DISTINCT FROM p.sp_old::text`);
        await sb.exec(`DROP TABLE ${probe}`);
      }
      return lost;
    },
  };
}

/**
 * Baseline for one write: among the measurements taken before the patch (A) and after its
 * rollback (A2), the cheaper one that was replayed in the same mode as the post-patch run.
 */
function pickWriteBaseline(a1: WriteMeasurement | undefined, a2: WriteMeasurement | undefined, after: WriteMeasurement | undefined): WriteMeasurement | undefined {
  const comparable = [a1, a2].filter((m): m is WriteMeasurement => Boolean(m?.ok && (!after?.ok || m.mode === after.mode)));
  if (comparable.length) return comparable.reduce((x, y) => (y.perRowMs < x.perRowMs ? y : x));
  return a1?.ok ? a1 : (a2 ?? a1);
}

/** READs whose baseline is under this are re-measured in the verification sandbox (ms). */
const READ_BRACKET_MAX_MS = 400;

/** Replays a proposal through all three gates. */
export async function verifyProposal(ref: VerifyReference, proposal: PatchProposal, hooks: EngineHooks = {}): Promise<VerificationResult> {
  const t0 = performance.now();
  const tool = hooks.onTool ?? (() => undefined);
  const checkpoint = hooks.checkpoint ?? (() => undefined);
  const d = emptyDiagnostics();
  const g = ref.gates;
  const optimized = new Map(proposal.optimizedQueries.map((o) => [o.queryId, o.sql]));
  const reads = ref.workload.filter((q) => q.type === "READ");
  const writesQ = ref.workload.filter((q) => q.type === "WRITE");

  const expand = await safeSplit(proposal.expandSql, "Expand SQL");
  const contract = await safeSplit(proposal.contractSql, "Contract SQL");
  const rollback = await safeSplit(proposal.rollbackSql, "Rollback SQL");
  d.lock.parseError = expand.error ?? contract.error ?? rollback.error;

  let lockFindings: LockFinding[] = [];
  const readPairs: ReadPair[] = [];
  const writePairs: WritePair[] = [];
  const proofs: QueryEquivalence[] = [];
  let statementsRun = 0;
  // "Before" latency per READ: the lab's baseline, replaced below by a measurement taken on this
  // sandbox right before the patch whenever that is cheap enough to repeat.
  const beforeReads = new Map<string, ReadMeasurement>(ref.baselineReads);

  if (!d.lock.parseError) {
    checkpoint();
    const sb = await Sandbox.create({ dataDir: ref.snapshot });
    const onAbort = () => sb.close();
    hooks.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      // Read bracket, A: run on the freshly restored snapshot BEFORE writes, so no READ ever
      // executes over rolled-back dead tuples. Queries too slow to repeat keep the lab's baseline.
      for (const q of reads) {
        const lab = ref.baselineReads.get(q.id);
        if (!lab?.ok || lab.medianMs > READ_BRACKET_MAX_MS) continue;
        const again = await measureRead(sb, q.id, q.sql, 3);
        if (again.ok) beforeReads.set(q.id, again);
      }
      checkpoint();

      // Write cost bracket, A: the same sandbox, immediately before the patch (extra warm-up:
      // the first block in a fresh worker runs cold).
      const wStart = performance.now();
      const writeBefore = new Map<string, WriteMeasurement>();
      for (const q of writesQ) writeBefore.set(q.id, await measureWrite(sb, q, { warm: 6 }));
      let writeBenchMs = performance.now() - wStart;
      checkpoint();

      // Live expand → contract.
      const all = [...expand.stmts, ...contract.stmts].map((s, i) => ({ ...s, index: i }));
      const runAll = async (stmts: SqlStatement[], phase: "expand" | "contract", offset: number): Promise<RunResult> => {
        const res = await runStatements(sb, stmts, { trackRewrites: true, timeoutMs: 30_000 });
        res.runs.forEach((r) => (r.index += offset));
        statementsRun += res.runs.filter((r) => r.ok).length;
        const failed = res.failed;
        tool({
          tool: "pglite_exec",
          durationMs: res.totalMs,
          ok: !failed,
          summary: failed
            ? `${phase} failed at statement ${failed.index - offset + 1}: ${clip(failed.error ?? "error", 160)}`
            : `${phase} applied: ${res.runs.length} statement${res.runs.length === 1 ? "" : "s"} in ${Math.round(res.totalMs)} ms`,
          detail: failed ? clip(oneLine(failed.sql), 300) : res.runs.map((r) => `${Math.round(r.ms)}ms  ${clip(oneLine(r.sql), 90)}`).join("\n"),
        });
        if (failed) d.lock.executionError = { phase, statement: clip(oneLine(failed.sql), 300), error: failed.error ?? "error" };
        for (const r of res.runs) if (r.rewritten.length) d.lock.rewrites.push({ statement: clip(oneLine(r.sql), 200), tables: r.rewritten });
        return res;
      };
      const exp = await runAll(expand.stmts, "expand", 0);
      // The application keeps writing between the phases: a WRITE that works before and after the
      // migration has to work here too (a sync trigger or an early constraint can break it).
      const midwayErrors = new Map<string, string>();
      for (const q of exp.failed ? [] : writesQ) {
        if (!writeBefore.get(q.id)?.ok || !ref.referenceWrites.get(q.id)?.ok) continue;
        const c = await writeCompat(sb, q.sql);
        if (!c.ok) midwayErrors.set(q.id, c.error ?? "failed");
      }
      const con = exp.failed ? null : await runAll(contract.stmts, "contract", expand.stmts.length);
      const runs: StatementRun[] = [...exp.runs, ...(con?.runs ?? [])];
      checkpoint();

      // Static lock rules (with live timings as evidence).
      const scanStart = performance.now();
      const ctxBase = { baseline: ref.baseline, hotTables: ref.hotTables, rowsByTable: ref.rowsByTable };
      const patchFindings = await classifyLocks(all, { ...ctxBase, runs, idPrefix: "patch" });
      const rbFindings = await classifyLocks(rollback.stmts, { ...ctxBase, idPrefix: "rollback" });
      lockFindings = patchFindings;
      for (const f of patchFindings.filter((x) => x.blocking)) {
        d.lock.blocking.push({ rule: f.rule, severity: f.severity, statement: clip(f.statement, 200), remediation: f.remediation, phase: f.statementIndex < expand.stmts.length ? "expand" : "contract" });
      }
      for (const f of rbFindings.filter((x) => x.blocking)) {
        d.lock.blocking.push({ rule: f.rule, severity: f.severity, statement: clip(f.statement, 200), remediation: f.remediation, phase: "rollback" });
      }
      tool({
        tool: "ast_lock_scan",
        durationMs: performance.now() - scanStart,
        ok: d.lock.blocking.length === 0,
        summary: d.lock.blocking.length
          ? `${d.lock.blocking.length} blocking lock hazard${d.lock.blocking.length === 1 ? "" : "s"} in the patch: ${[...new Set(d.lock.blocking.map((b) => b.rule))].join(", ")}`
          : `0 blocking lock hazards across ${all.length + rollback.stmts.length} patch statements`,
      });

      if (!d.lock.executionError) {
        // Steady state before anything is measured: dead tuples from the A bracket and from the
        // patch's own backfills are removed, as autovacuum would after a production migration.
        await sb.exec("VACUUM").catch(() => undefined);

        // Intent coverage.
        const introStart = performance.now();
        const cat = await introspect(sb);
        const cmp = compareIntent(ref.intentDiff, diffCatalogs(ref.baseline, cat), proposal);
        d.lock.missingIntent = cmp.missing;
        d.lock.unexpectedChanges = cmp.unexpected;
        d.lock.replacedIndexes = cmp.replaced;
        tool({
          tool: "schema_introspect",
          durationMs: performance.now() - introStart,
          ok: !cmp.missing.length && !cmp.unexpected.length,
          summary:
            cmp.missing.length || cmp.unexpected.length
              ? `Schema intent mismatch: ${[...cmp.missing, ...cmp.unexpected].slice(0, 2).join("; ")}`
              : `Schema intent covered: ${ref.intentDiff.length} change${ref.intentDiff.length === 1 ? "" : "s"} of the migration present${cmp.replaced.length ? ` (${cmp.replaced.length} index${cmp.replaced.length === 1 ? "" : "es"} deliberately ${proposal.indexes.some((i) => i.origin !== "user") ? "replaced" : "left out"})` : ""}`,
        });

        // Gate 2 · data fingerprints against the migration as written.
        d.equivalence.evaluated = true;
        const fpStart = performance.now();
        if (ref.probeData) {
          for (const [table, pf] of ref.probeData) {
            const t = findTable(cat, table);
            if (!t) {
              d.equivalence.dataMismatches.push({ table, detail: "table missing after the patch" });
              continue;
            }
            const missingCols = pf.columns.filter((c) => !t.columns.some((x) => x.name === c));
            if (missingCols.length) {
              d.equivalence.dataMismatches.push({ table, detail: `columns missing: ${missingCols.join(", ")}` });
              continue;
            }
            const cf = await tableFingerprint(sb, t, pf.columns);
            if (cf.rows !== pf.rows || cf.hash !== pf.hash) {
              d.equivalence.dataMismatches.push({
                table,
                detail: cf.rows !== pf.rows ? `row count ${cf.rows} vs ${pf.rows} expected` : `row contents differ over ${pf.columns.join(", ")}`,
              });
            }
          }
        }
        checkpoint();

        // Gate 2 · READ result sets, original vs optimized SQL in one transaction (same now()).
        const afterDigests = new Map<string, { opt: RowsetDigest | null; orig: RowsetDigest | null; optErr?: string; origErr?: string }>();
        for (const q of reads) {
          const sql = optimized.get(q.id) ?? q.sql;
          const rewritten = optimized.has(q.id) && oneLine(sql) !== oneLine(q.sql);
          const entry: { opt: RowsetDigest | null; orig: RowsetDigest | null; optErr?: string; origErr?: string } = { opt: null, orig: null };
          await sb.exec("BEGIN");
          try {
            try {
              entry.opt = await sb.digest(sql, { keepRows: true });
            } catch (e) {
              entry.optErr = (e as Error).message;
              await sb.exec("ROLLBACK").catch(() => undefined);
              await sb.exec("BEGIN");
            }
            if (rewritten) {
              try {
                entry.orig = await sb.digest(q.sql, { keepRows: true });
              } catch (e) {
                entry.origErr = (e as Error).message;
              }
            } else {
              entry.orig = entry.opt;
              entry.origErr = entry.optErr;
            }
          } finally {
            await sb.exec("ROLLBACK").catch(() => undefined);
          }
          afterDigests.set(q.id, entry);
        }
        tool({
          tool: "rowset_hash",
          durationMs: performance.now() - fpStart,
          ok: true,
          summary: `Hashed ${reads.length} READ result set${reads.length === 1 ? "" : "s"} and ${ref.probeData?.size ?? 0} table fingerprint${ref.probeData?.size === 1 ? "" : "s"} on the patched sandbox`,
        });

        // Gate 3 · READ benchmark on the patched schema.
        const benchStart = performance.now();
        const afterReads = new Map<string, ReadMeasurement>();
        for (const q of reads) afterReads.set(q.id, await measureRead(sb, q.id, optimized.get(q.id) ?? q.sql, 3));
        tool({
          tool: "pglite_explain",
          durationMs: performance.now() - benchStart,
          ok: [...afterReads.values()].every((m) => m.ok),
          summary: reads
            .map((q) => {
              const b = beforeReads.get(q.id);
              const a = afterReads.get(q.id);
              return a?.ok ? `${q.id} ${b?.ok ? `${round(b.medianMs)}→` : ""}${round(a.medianMs)} ms (${a.rootNodeType})` : `${q.id} failed`;
            })
            .join(" · "),
          detail: reads.map((q) => `${q.id}: ${afterReads.get(q.id)?.shape ?? "n/a"}`).join("\n"),
        });

        // Gate 2 · WRITE compatibility.
        const compat = new Map<string, { ok: boolean; affected: number; error?: string }>();
        for (const q of writesQ) {
          const c = await writeCompat(sb, q.sql);
          compat.set(q.id, c);
          const r = ref.referenceWrites.get(q.id);
          if (r?.ok && !c.ok) d.equivalence.writeErrors.push({ queryId: q.id, error: c.error ?? "failed" });
          else if (r?.ok && c.ok && r.affected !== c.affected) {
            d.equivalence.writeErrors.push({ queryId: q.id, error: `affected ${c.affected} rows, the migration as written affects ${r.affected}` });
          } else if (midwayErrors.has(q.id)) {
            d.equivalence.writeErrors.push({ queryId: q.id, error: `fails between the expand and contract phases: ${midwayErrors.get(q.id)}` });
          }
        }
        checkpoint();

        // Write cost bracket, B: after the patch.
        const bStart = performance.now();
        const writeAfter = new Map<string, WriteMeasurement>();
        for (const q of writesQ) writeAfter.set(q.id, await measureWrite(sb, q));
        // Sandbox noise only ever adds time. When the first reading lands near or over the budget,
        // a second one is taken and the cheaper of the two stands, as it does for the baseline
        // bracket, so a slow block cannot turn into a rejection on its own.
        const provisional = (() => {
          let before = 0;
          let after = 0;
          for (const q of writesQ) {
            const b = writeBefore.get(q.id);
            const a = writeAfter.get(q.id);
            if (!b?.ok || !a?.ok || a.mode !== b.mode) return null;
            before += b.perRowMs;
            after += a.perRowMs;
          }
          return before > 0 ? ((after - before) / before) * 100 : null;
        })();
        if (provisional !== null && provisional > g.writeBudgetPct * 0.5) {
          for (const q of writesQ) {
            const first = writeAfter.get(q.id);
            if (!first?.ok) continue;
            const again = await measureWrite(sb, q, { mode: first.mode });
            if (again.ok && again.perRowMs < first.perRowMs) writeAfter.set(q.id, again);
          }
        }
        writeBenchMs += performance.now() - bStart;
        checkpoint();

        // Rollback test (it undoes the patch).
        const rbStart = performance.now();
        const late = await writeAfterCutover(sb, cat, proposal.cutovers ?? []);
        const rbRun = await runStatements(sb, rollback.stmts, { timeoutMs: 30_000 });
        let rbSchemaOk = false;
        const rbDiff: string[] = [];
        const rbData: string[] = [];
        if (!rbRun.failed) {
          rbData.push(...(await late.settle()));
          const after = await introspect(sb);
          const fb = filterCatalog(ref.baseline, ref.irreversible);
          const fa = filterCatalog(after, ref.irreversible);
          rbSchemaOk = JSON.stringify(canonicalSchema(fb)) === JSON.stringify(canonicalSchema(fa));
          if (!rbSchemaOk) rbDiff.push(...diffCatalogs(fb, fa).map(describeChange).slice(0, 6));
          for (const [table, bf] of ref.baselineData) {
            if (ref.irreversible.tables.has(table) || ref.irreversible.dataTables.has(table)) continue;
            const t = findTable(after, table);
            if (!t) {
              rbData.push(`${table}: table missing after rollback`);
              continue;
            }
            const cols = bf.columns.filter((c) => t.columns.some((x) => x.name === c));
            if (cols.length !== bf.columns.length) {
              rbData.push(`${table}: columns missing after rollback`);
              continue;
            }
            const af = await tableFingerprint(sb, t, cols);
            if (af.rows !== bf.rows || af.hash !== bf.hash) rbData.push(`${table}: ${af.rows !== bf.rows ? `${af.rows} rows vs ${bf.rows}` : "row contents differ"} after rollback`);
          }
        }
        d.lock.rollback = {
          ok: !rbRun.failed,
          error: rbRun.failed?.error,
          statement: rbRun.failed ? clip(oneLine(rbRun.failed.sql), 200) : undefined,
          schemaMatches: rbSchemaOk,
          schemaDiff: rbDiff,
          dataMismatches: rbData,
        };
        tool({
          tool: "rollback_test",
          durationMs: performance.now() - rbStart,
          ok: !rbRun.failed && rbSchemaOk && rbData.length === 0,
          summary: rbRun.failed
            ? `Rollback failed at statement ${rbRun.failed.index + 1}: ${clip(rbRun.failed.error ?? "error", 140)}`
            : rbSchemaOk && !rbData.length
              ? `Rollback restored the baseline schema and ${ref.baselineData.size - ref.irreversible.dataTables.size} table fingerprint${ref.baselineData.size === 1 ? "" : "s"} exactly${late.rows ? `, including ${late.rows} rows written after the column swap` : ""}`
              : `Rollback ran but did not restore the baseline: ${[...rbDiff, ...rbData].slice(0, 2).join("; ")}`,
        });

        // Write cost bracket, A2: after a clean rollback, in B's mode. The cheaper of A and A2 is
        // the baseline, so a slow first block cannot hide what the patch costs.
        const writeRestored = new Map<string, WriteMeasurement>();
        if (!rbRun.failed && rbSchemaOk && writesQ.length) {
          const a2Start = performance.now();
          await sb.exec("VACUUM").catch(() => undefined);
          for (const q of writesQ) {
            const after = writeAfter.get(q.id);
            writeRestored.set(q.id, await measureWrite(sb, q, after?.ok ? { mode: after.mode } : {}));
          }
          writeBenchMs += performance.now() - a2Start;
        }
        let sumBefore = 0;
        let sumAfter = 0;
        let allSingleSmall = writesQ.length > 0;
        for (const q of writesQ) {
          const a = writeAfter.get(q.id);
          const b = pickWriteBaseline(writeBefore.get(q.id), writeRestored.get(q.id), a);
          writePairs.push({ queryId: q.id, before: b ?? null, after: a ?? null });
          const c = compat.get(q.id);
          const r = ref.referenceWrites.get(q.id);
          proofs.push({
            queryId: q.id,
            label: q.label,
            type: "WRITE",
            beforeRows: r?.affected ?? 0,
            afterRows: c?.affected ?? 0,
            beforeHash: writeReceipt(r?.ok ?? false, r?.affected ?? 0, r?.error),
            afterHash: writeReceipt(c?.ok ?? false, c?.affected ?? 0, c?.error),
            matched: Boolean(r?.ok ? c?.ok && c.affected === r.affected : !c?.ok),
            beforeMs: round(b?.perRowMs ?? 0, 4),
            afterMs: round(a?.perRowMs ?? 0, 4),
            beforeBuffers: round(b?.buffersPerRow ?? 0, 1),
            afterBuffers: round(a?.buffersPerRow ?? 0, 1),
            method:
              a?.mode === "batched"
                ? "write receipt: success + affected rows (SHA-256) · latency: per-row executor cost of a 500-row batched replay (mean of the fastest 3 of 9), bracketed before / after / after-rollback in the same sandbox"
                : "write receipt: success + affected rows (SHA-256) · latency: single executions (mean of the fastest 5 of 21), bracketed before / after / after-rollback in the same sandbox",
            note: c?.ok ? undefined : c?.error,
          });
          if (!b?.ok || !a?.ok) continue;
          sumBefore += b.perRowMs;
          sumAfter += a.perRowMs;
          const pct = b.perRowMs > 0 ? ((a.perRowMs - b.perRowMs) / b.perRowMs) * 100 : 0;
          d.benchmark.perWrite.push({ queryId: q.id, beforePerRowMs: b.perRowMs, afterPerRowMs: a.perRowMs, pct: round(pct, 1), mode: a.mode });
          if (!(a.mode === "single" && b.mode === "single" && a.lowMs - b.lowMs <= 3)) allSingleSmall = false;
        }
        d.benchmark.writeOverheadPct = sumBefore > 0 ? round(((sumAfter - sumBefore) / sumBefore) * 100, 1) : writesQ.length ? null : 0;
        d.benchmark.writeOk = d.benchmark.writeOverheadPct === null ? writesQ.length === 0 : d.benchmark.writeOverheadPct <= g.writeBudgetPct || allSingleSmall;
        tool({
          tool: "write_benchmark",
          durationMs: writeBenchMs,
          ok: d.benchmark.writeOk,
          summary: d.benchmark.perWrite.length
            ? d.benchmark.perWrite.map((w) => `${w.queryId} ${w.pct >= 0 ? "+" : ""}${w.pct}% per row (${round(w.beforePerRowMs * 1000, 1)}→${round(w.afterPerRowMs * 1000, 1)} µs)`).join(" · ") + ` · budget ${g.writeBudgetPct}%`
            : writesQ.length
              ? "WRITE replay failed on the patched schema"
              : "No WRITE queries to replay",
          detail: writesQ
            .map((q) => {
              const fmtRuns = (m?: WriteMeasurement) => (m?.ok ? `${m.lowMs.toFixed(2)} ms (${m.mode})` : m ? `failed: ${clip(m.error ?? "error", 80)}` : "not measured");
              return `${q.id}: before ${fmtRuns(writeBefore.get(q.id))} · after ${fmtRuns(writeAfter.get(q.id))} · after rollback ${fmtRuns(writeRestored.get(q.id))}`;
            })
            .join("\n"),
        });

        // Assemble Gate 2 verdicts + proofs.
        for (const q of reads) {
          const refD = ref.referenceDigests.get(q.id);
          const got = afterDigests.get(q.id)!;
          const sql = optimized.get(q.id) ?? q.sql;
          const rewritten = optimized.has(q.id) && oneLine(sql) !== oneLine(q.sql);
          let matched = false;
          let reason = "";
          let note: string | undefined;
          if (!refD?.ok) {
            matched = !got.opt;
            note = `Fails on the ${ref.referenceLabel}: ${clip(refD?.error ?? "error", 120)}`;
            if (!matched) reason = `query fails on the ${ref.referenceLabel} but succeeds on the patch (schema differs)`;
          } else if (!got.opt) {
            reason = `optimized query failed: ${clip(got.optErr ?? "error", 160)}`;
          } else if (got.opt.rowCount !== refD.digest!.rowCount) {
            reason = `row count ${got.opt.rowCount} vs ${refD.digest!.rowCount} expected`;
          } else if (got.opt.multisetHash !== refD.digest!.multisetHash) {
            reason = "same row count, different rows (SHA-256 mismatch)";
          } else {
            matched = true;
            if (q.hasOrderBy && got.opt.orderedHash !== refD.digest!.orderedHash) note = "Same rows; order differs only among ORDER BY ties.";
          }
          if (!matched) {
            const rewriteAtFault = rewritten && Boolean(got.orig) && Boolean(refD?.ok) && got.orig!.multisetHash === refD!.digest!.multisetHash;
            d.equivalence.queryMismatches.push({
              queryId: q.id,
              reason,
              firstDiff: refD?.ok && got.opt ? firstDiff(refD.digest!.sortedRows, got.opt.sortedRows) : undefined,
              rewriteAtFault,
            });
          }
          const b = beforeReads.get(q.id);
          const a = afterReads.get(q.id);
          readPairs.push({ queryId: q.id, before: b!, after: a ?? null });
          proofs.push({
            queryId: q.id,
            label: q.label,
            type: "READ",
            beforeRows: refD?.digest?.rowCount ?? 0,
            afterRows: got.opt?.rowCount ?? 0,
            beforeHash: refD?.digest?.multisetHash ?? "error",
            afterHash: got.opt?.multisetHash ?? "error",
            matched,
            beforeMs: round(b?.medianMs ?? 0, 3),
            afterMs: round(a?.medianMs ?? 0, 3),
            beforeBuffers: b?.buffers ?? 0,
            afterBuffers: a?.buffers ?? 0,
            method: `SHA-256 of canonical rows (${ref.referenceLabel} vs patch) · latency: median of 3 EXPLAIN ANALYZE, before and after the patch${b?.ok && b !== ref.baselineReads.get(q.id) ? " in the same sandbox" : ""}`,
            note: matched ? note : reason,
            optimizedSql: rewritten ? sql : undefined,
          });
        }

        // Gate 3 numbers.
        d.benchmark.evaluated = true;
        const target = ref.targetQueryId;
        d.benchmark.targetQueryId = target;
        if (target) {
          const b = beforeReads.get(target);
          const a = afterReads.get(target);
          if (b?.ok && a?.ok) {
            d.benchmark.beforeMs = b.medianMs;
            d.benchmark.afterMs = a.medianMs;
            d.benchmark.speedup = a.medianMs > 0 ? round(b.medianMs / a.medianMs, 1) : null;
            d.benchmark.bufferReductionPct = b.buffers > 0 ? round((1 - a.buffers / b.buffers) * 100, 1) : 0;
            if (b.medianMs < g.fastQueryMs) {
              d.benchmark.alreadyOptimal = true;
              d.benchmark.readOk = a.medianMs <= Math.max(b.medianMs * (1 + g.readRegressionPct / 100), b.medianMs + 0.2);
            } else {
              d.benchmark.readOk = (d.benchmark.speedup ?? 0) >= g.minReadSpeedup || (d.benchmark.bufferReductionPct ?? 0) >= g.minBufferReductionPct;
            }
          }
        } else {
          d.benchmark.readOk = true;
          d.benchmark.alreadyOptimal = true;
        }
        for (const q of reads) {
          if (q.id === target) continue;
          const b = beforeReads.get(q.id);
          const a = afterReads.get(q.id);
          if (!b?.ok || !a?.ok) continue;
          const pct = b.medianMs > 0 ? ((a.medianMs - b.medianMs) / b.medianMs) * 100 : 0;
          if (pct > g.readRegressionPct && a.medianMs - b.medianMs > 1) {
            d.benchmark.regressions.push({ queryId: q.id, beforeMs: b.medianMs, afterMs: a.medianMs, pct: round(pct, 1) });
          }
        }

        // Index usage (which new indexes earn their write cost).
        const baseIdx = new Set(ref.baseline.tables.flatMap((t) => t.indexes.map((i) => i.name)));
        const newIdx = cat.tables.flatMap((t) => t.indexes.filter((i) => !baseIdx.has(i.name) && !i.constraint).map((i) => i.name));
        const used = new Set<string>();
        for (const [qid, m] of afterReads) {
          d.benchmark.indexUsage[qid] = m.indexesUsed;
          m.indexesUsed.forEach((i) => used.add(i));
        }
        d.benchmark.newIndexes = newIdx;
        d.benchmark.unusedIndexes = newIdx.filter((i) => !used.has(i));
      }
    } catch (e) {
      if (e instanceof SandboxTimeoutError) {
        d.lock.executionError ??= { phase: "contract", statement: "(sandbox watchdog)", error: e.message };
      } else {
        throw e;
      }
    } finally {
      hooks.signal?.removeEventListener("abort", onAbort);
      sb.close();
    }
  }

  // Verdicts.
  const rb = d.lock.rollback;
  const g1Fail: string[] = [];
  if (d.lock.parseError) g1Fail.push(`SQL_PARSE_ERROR: ${clip(d.lock.parseError, 200)}`);
  if (d.lock.executionError) g1Fail.push(`EXECUTION_ERROR in ${d.lock.executionError.phase}: ${clip(d.lock.executionError.error, 160)}`);
  if (d.lock.blocking.length) g1Fail.push(`LOCK_HAZARD: ${d.lock.blocking.map((b) => `${b.rule} (${b.phase})`).slice(0, 3).join(", ")}`);
  if (d.lock.rewrites.length) g1Fail.push(`TABLE_REWRITE: ${d.lock.rewrites.map((r) => r.tables.join(", ")).join("; ")}`);
  if (d.lock.missingIntent.length) g1Fail.push(`INTENT_MISMATCH: ${d.lock.missingIntent.slice(0, 2).join("; ")}`);
  if (d.lock.unexpectedChanges.length) g1Fail.push(`UNEXPECTED_CHANGE: ${d.lock.unexpectedChanges.slice(0, 2).join("; ")}`);
  if (rb && (!rb.ok || !rb.schemaMatches || rb.dataMismatches.length)) {
    g1Fail.push(`ROLLBACK_FAILED: ${rb.ok ? [...rb.schemaDiff, ...rb.dataMismatches].slice(0, 2).join("; ") || "baseline not restored" : clip(rb.error ?? "error", 160)}`);
  }
  if (!rb && !d.lock.parseError && !d.lock.executionError) g1Fail.push("ROLLBACK_FAILED: rollback was not exercised");
  const gate1: GateVerdictRecord = {
    gate: "lock_safety",
    passed: g1Fail.length === 0,
    reason: g1Fail.length
      ? g1Fail.join(" · ")
      : `0 blocking hazards · expand → contract → rollback executed live (${statementsRun} statements, no table rewrite) · rollback restored the baseline schema and data`,
    metrics: {
      blockingHazards: d.lock.blocking.length,
      statementsExecuted: statementsRun,
      tableRewrites: d.lock.rewrites.length,
      intentCovered: d.lock.missingIntent.length === 0,
      rollbackRestored: Boolean(rb?.ok && rb.schemaMatches && !rb.dataMismatches.length),
    },
  };

  const e = d.equivalence;
  // "Identical" means two real result sets with the same hash. A READ that fails on the reference
  // and on the patch alike is consistent, but it is reported as broken, never counted as identical.
  const readProofs = proofs.filter((p) => p.type === "READ");
  const matchedReads = readProofs.filter((p) => p.matched && p.beforeHash !== "error").length;
  const brokenReads = readProofs.filter((p) => p.matched && p.beforeHash === "error").map((p) => p.queryId);
  const g2Fail: string[] = [];
  if (!e.evaluated) g2Fail.push("NOT_EVALUATED: the patch did not apply");
  if (e.dataMismatches.length) g2Fail.push(`DATA_MISMATCH: ${e.dataMismatches.map((m) => `${m.table} (${m.detail})`).slice(0, 2).join("; ")}`);
  if (e.queryMismatches.length) g2Fail.push(`SEMANTIC_MISMATCH: ${e.queryMismatches.map((m) => `${m.queryId} ${m.reason}`).slice(0, 2).join("; ")}`);
  if (e.writeErrors.length) g2Fail.push(`WRITE_INCOMPATIBLE: ${e.writeErrors.map((w) => `${w.queryId} ${clip(w.error, 120)}`).join("; ")}`);
  const noWorkload = reads.length === 0 && writesQ.length === 0;
  const gate2: GateVerdictRecord = {
    gate: "semantic_equivalence",
    passed: g2Fail.length === 0,
    reason: g2Fail.length
      ? g2Fail.join(" · ")
      : noWorkload
        ? `No workload supplied${ref.probeData ? ` · ${ref.probeData.size} table fingerprint${ref.probeData.size === 1 ? "" : "s"} match the ${ref.referenceLabel}` : " · the schema matches the migration's intent"}`
        : `${matchedReads}/${reads.length} READ result sets identical (SHA-256, vs ${ref.referenceLabel})${
          brokenReads.length
            ? ` · ${brokenReads.join(", ")} ${brokenReads.length === 1 ? "fails" : "fail"} on the ${ref.referenceLabel} and on the patch alike: the migration itself breaks ${brokenReads.length === 1 ? "it" : "them"}`
            : ""
        }${ref.probeData ? ` · ${ref.probeData.size} table fingerprint${ref.probeData.size === 1 ? "" : "s"} match` : ""} · ${writesQ.length} WRITE${writesQ.length === 1 ? "" : "s"} compatible`,
    metrics: {
      readsMatched: matchedReads,
      readsBrokenByMigration: brokenReads.length,
      readsTotal: reads.length,
      tablesCompared: ref.probeData?.size ?? 0,
      writesCompatible: writesQ.length - e.writeErrors.length,
    },
  };

  const bm = d.benchmark;
  const g3Fail: string[] = [];
  if (!bm.evaluated) g3Fail.push("NOT_EVALUATED: the patch did not apply");
  else {
    if (!bm.readOk) {
      g3Fail.push(
        bm.afterMs === null
          ? `READ_INSUFFICIENT: target ${bm.targetQueryId} could not be measured`
          : `READ_INSUFFICIENT: ${bm.targetQueryId} ${round(bm.beforeMs ?? 0)} → ${round(bm.afterMs)} ms (${bm.speedup}x, buffers ${bm.bufferReductionPct}% lower) — needs ≥ ${g.minReadSpeedup}x or ≥ ${g.minBufferReductionPct}% fewer buffers`
      );
    }
    if (bm.regressions.length) g3Fail.push(`READ_REGRESSION: ${bm.regressions.map((r) => `${r.queryId} +${r.pct}%`).join(", ")}`);
    if (!bm.writeOk) g3Fail.push(`WRITE_REGRESSION: write cost +${bm.writeOverheadPct}% exceeds the ${g.writeBudgetPct}% budget`);
  }
  const gate3: GateVerdictRecord = {
    gate: "workload_benchmark",
    passed: g3Fail.length === 0,
    reason: g3Fail.length
      ? g3Fail.join(" · ")
      : noWorkload
        ? "No workload supplied, so there is nothing to benchmark: this audit covers lock safety, the migrated data and the rollback"
        : !reads.length
          ? `No READ query to speed up · write ${bm.writeOverheadPct !== null && bm.writeOverheadPct >= 0 ? "+" : ""}${bm.writeOverheadPct ?? 0}% (budget ${g.writeBudgetPct}%)`
          : !bm.targetQueryId
            ? `No baseline READ to benchmark (queries depend on the migrated schema) · write ${bm.writeOverheadPct !== null && bm.writeOverheadPct >= 0 ? "+" : ""}${bm.writeOverheadPct ?? 0}% (budget ${g.writeBudgetPct}%)`
            : bm.alreadyOptimal
              ? `Target already under ${g.fastQueryMs} ms, no regression · write ${bm.writeOverheadPct !== null && bm.writeOverheadPct >= 0 ? "+" : ""}${bm.writeOverheadPct ?? 0}% (budget ${g.writeBudgetPct}%)`
              : `${bm.targetQueryId} ${round(bm.beforeMs ?? 0)} → ${round(bm.afterMs ?? 0)} ms (${bm.speedup}x) · buffers ${(bm.bufferReductionPct ?? 0) >= 0 ? "−" : "+"}${Math.abs(bm.bufferReductionPct ?? 0)}% · write ${bm.writeOverheadPct !== null && bm.writeOverheadPct >= 0 ? "+" : ""}${bm.writeOverheadPct ?? 0}% (budget ${g.writeBudgetPct}%)`,
    metrics: {
      targetQueryId: bm.targetQueryId,
      beforeMs: bm.beforeMs,
      afterMs: bm.afterMs,
      speedup: bm.speedup,
      bufferReductionPct: bm.bufferReductionPct,
      writeOverheadPct: bm.writeOverheadPct,
      writeBudgetPct: g.writeBudgetPct,
      workloadQueries: reads.length + writesQ.length,
      // The target was under the fast-query threshold before the patch: a ratio of two
      // sub-threshold timings is timer noise, so the report shows the latencies instead.
      alreadyFast: Boolean(bm.targetQueryId) && bm.alreadyOptimal,
      fastQueryMs: g.fastQueryMs,
    },
  };

  const gates = [gate1, gate2, gate3];
  const passed = gates.every((x) => x.passed);
  const target = ref.targetQueryId;
  const tb = target ? beforeReads.get(target) : undefined;
  const ta = target ? readPairs.find((r) => r.queryId === target)?.after : undefined;

  return {
    iteration: proposal.iteration,
    passed,
    gates,
    diagnostics: d,
    feedback: buildFeedback(proposal, gates, d, g),
    lockFindings,
    reads: readPairs,
    writes: writePairs,
    proofs,
    targetQueryId: target,
    beforeTree: tb?.tree ?? null,
    afterTree: ta?.tree ?? null,
    summary: {
      beforeReadMs: round(tb?.medianMs ?? 0, 3),
      afterReadMs: round(ta?.medianMs ?? 0, 3),
      speedupMultiplier: bm.speedup ?? 0,
      bufferReductionPct: bm.bufferReductionPct ?? 0,
      writeOverheadPct: bm.writeOverheadPct ?? 0,
    },
    remainingHazards: d.lock.blocking.length,
    durationMs: Math.round(performance.now() - t0),
  };
}

/** The GateFailureDiagnostic text an optimizer receives for the next iteration. */
function buildFeedback(p: PatchProposal, gates: GateVerdictRecord[], d: GateDiagnostics, g: GateThresholds): string {
  const label = { lock_safety: "Gate 1", semantic_equivalence: "Gate 2", workload_benchmark: "Gate 3" } as const;
  const lines = [`Iteration ${p.iteration} (${p.strategy}): ${gates.map((x) => `${label[x.gate]} ${x.passed ? "PASS" : "REJECTED"}`).join(" | ")}`];
  for (const x of gates) if (!x.passed) lines.push(`- ${label[x.gate]}: ${x.reason}`);
  if (d.lock.blocking.length) {
    for (const b of d.lock.blocking.slice(0, 4)) lines.push(`  · ${b.rule} in ${b.phase}: ${b.statement} → ${b.remediation}`);
  }
  if (d.lock.executionError) lines.push(`  · failing statement (${d.lock.executionError.phase}): ${d.lock.executionError.statement}`);
  if (d.lock.rollback?.schemaDiff.length) lines.push(`  · after rollback: ${d.lock.rollback.schemaDiff.join("; ")}`);
  for (const m of d.equivalence.queryMismatches) {
    lines.push(`  · ${m.queryId}: ${m.reason}${m.firstDiff ? ` — ${m.firstDiff}` : ""}${m.rewriteAtFault ? " (the original SQL still matches on the patched schema: the query rewrite changed the semantics)" : ""}`);
  }
  const bm = d.benchmark;
  if (bm.evaluated) {
    if (bm.targetQueryId && bm.afterMs !== null) {
      lines.push(`- Target ${bm.targetQueryId}: ${round(bm.beforeMs ?? 0)} → ${round(bm.afterMs)} ms (${bm.speedup}x), buffers ${bm.bufferReductionPct}% lower (needs ≥ ${g.minReadSpeedup}x or ≥ ${g.minBufferReductionPct}%).`);
    }
    if (bm.perWrite.length) {
      lines.push(`- Write cost: ${bm.perWrite.map((w) => `${w.queryId} ${w.pct >= 0 ? "+" : ""}${w.pct}%`).join(", ")} (budget ${g.writeBudgetPct}%).`);
    }
    if (bm.newIndexes.length) {
      lines.push(`- New indexes: ${bm.newIndexes.join(", ")}; unused by every READ plan: ${bm.unusedIndexes.length ? bm.unusedIndexes.join(", ") : "none"}.`);
    }
    const usage = Object.entries(bm.indexUsage).map(([q, ix]) => `${q} → ${ix.length ? ix.join(", ") : "no index (sequential scan)"}`);
    if (usage.length) lines.push(`- Plans: ${usage.join("; ")}.`);
  }
  return lines.join("\n");
}
