import { config } from "../config";
import { Sandbox, type SandboxQueryError } from "../sandbox/client";
import { SqlParseError, splitStatements, type SqlStatement } from "../sql/parser";
import { WorkloadAnalyzer, type QueryAnalysis } from "../sql/analyze";
import { parseWorkload, type WorkloadQuery } from "../sql/workload";
import { adviseIndexes, gatherStats, type AdvisorQuery, type AdvisorStats, type IndexCandidate } from "./advisor";
import { measureRead, measureWrite, writeCompat, type ReadMeasurement, type WriteMeasurement } from "./explain";
import { diffCatalogs, findTable, introspect, tableFingerprint, type CatalogSnapshot, type IndexInfo, type SchemaChange, type TableFingerprint } from "./introspect";
import { classifyLocks, type LockFinding } from "./locks";
import { applySchema, emptyProbe, runStatements, SchemaApplyError, stripConcurrently, type StatementRun } from "./migration";
import { planMigration, type MigrationPlan } from "./rewrite";
import { sargableRewrite, type QueryRewrite } from "./sargable";
import { buildSeedPlan, executeSeedPlan, type SeedHints, type SeedPlan, type SeedResult } from "./seeder";
import type { EngineHooks, PatchProposal, VerificationResult, WhatIfResult } from "./types";
import { verifyProposal, type DigestRef, type GateThresholds, type IrreversibleScope, type VerifyReference } from "./verify";

/**
 * One audit's laboratory. Holds the baseline sandbox B while it is needed (seed, baseline
 * benchmark, index what-if experiments, then the migration replayed exactly as written = P),
 * keeps the gzipped snapshot of the seeded baseline, and verifies proposals on fresh sandboxes
 * restored from that snapshot. Only one PGlite instance is alive at any time.
 */

export interface LabInput {
  schemaSql: string;
  migrationSql: string;
  workloadSql: string;
  targetRows?: number;
  /** Gate thresholds of this audit; the server's configured ones when absent. */
  gates?: GateThresholds;
}

export class AuditInputError extends Error {
  constructor(
    message: string,
    readonly field: "schemaSql" | "migrationSql" | "workloadSql",
    readonly position?: { line?: number; column?: number; snippet?: string }
  ) {
    super(message);
    this.name = "AuditInputError";
  }
}

function toInputError(e: unknown, field: AuditInputError["field"]): Error {
  if (e instanceof AuditInputError) return e;
  if (e instanceof SqlParseError) return new AuditInputError(e.message, field, { line: e.line, column: e.column, snippet: e.snippet });
  if (e instanceof SchemaApplyError) return new AuditInputError(e.message, field, { snippet: e.statement.slice(0, 160) });
  return e as Error;
}

/** A default expression that evaluates to the same value whenever it runs. */
export function isConstantDefault(expr: string): boolean {
  const noStrings = expr.replace(/'(?:[^']|'')*'/g, "''");
  if (/\b(current_date|current_timestamp|current_time|localtimestamp|localtime|current_user|session_user|user)\b/i.test(noStrings)) return false;
  return !/[a-z_][a-z0-9_]*\s*\(/i.test(noStrings);
}

export interface BaselineSummary {
  reads: ReadMeasurement[];
  writes: WriteMeasurement[];
  targetQueryId: string | null;
}

export interface ProbeSummary {
  ok: boolean;
  error?: string;
  failedStatement?: string;
  runs: StatementRun[];
  totalMs: number;
  rewrites: { statement: string; tables: string[] }[];
  intentDiff: SchemaChange[];
  findings: LockFinding[];
}

export class AuditLab {
  readonly input: LabInput;
  readonly migration: SqlStatement[];
  readonly workload: WorkloadQuery[];
  readonly baseline: CatalogSnapshot;
  /** Catalog after applying the migration to the empty schema (structure only). */
  readonly target: CatalogSnapshot;
  readonly analyses = new Map<string, QueryAnalysis>();
  readonly hotTables = new Set<string>();
  readonly irreversible: IrreversibleScope;

  private sb: Sandbox | null;
  private analyzer: WorkloadAnalyzer;

  seedPlan: SeedPlan | null = null;
  seedResult: SeedResult | null = null;
  rowsByTable: Record<string, number> = {};
  readonly baselineReads = new Map<string, ReadMeasurement>();
  readonly baselineWrites = new Map<string, WriteMeasurement>();
  private readonly baselineDigests = new Map<string, DigestRef>();
  private readonly baselineCompat = new Map<string, { ok: boolean; affected: number; error?: string }>();
  private readonly baselineData = new Map<string, TableFingerprint>();
  targetQueryId: string | null = null;
  snapshot: Uint8Array | null = null;

  plan: MigrationPlan | null = null;
  readonly rewrites = new Map<string, QueryRewrite>();
  stats: AdvisorStats | null = null;
  candidates: IndexCandidate[] = [];
  whatIf: WhatIfResult[] = [];

  probe: ProbeSummary | null = null;
  private probeCatalog: CatalogSnapshot | null = null;
  private probeData: Map<string, TableFingerprint> | null = null;
  private readonly referenceDigests = new Map<string, DigestRef>();
  private readonly referenceWrites = new Map<string, { ok: boolean; affected: number; error?: string }>();
  private reference: VerifyReference | null = null;

  private constructor(input: LabInput, sb: Sandbox, baseline: CatalogSnapshot, target: CatalogSnapshot, migration: SqlStatement[], workload: WorkloadQuery[]) {
    this.input = input;
    this.sb = sb;
    this.baseline = baseline;
    this.target = target;
    this.migration = migration;
    this.workload = workload;
    this.analyzer = new WorkloadAnalyzer({
      columns: (t) => {
        const a = findTable(baseline, t)?.columns.map((c) => c.name);
        const b = findTable(target, t)?.columns.map((c) => c.name);
        return a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined;
      },
    });
    for (const q of workload) {
      const a = this.analyzer.analyze(q.kind, q.node);
      this.analyses.set(q.id, a);
      if (q.type === "WRITE") {
        const t = findTable(baseline, a.dmlTarget ?? q.tables[0] ?? "");
        if (t) this.hotTables.add(t.qualified);
      }
    }
    const diff = diffCatalogs(baseline, target);
    const dataTables = new Set<string>();
    for (const s of migration) {
      if (["UpdateStmt", "DeleteStmt"].includes(s.kind)) {
        const rel = s.node.relation;
        const t = rel ? findTable(baseline, rel.schemaname ? `${rel.schemaname}.${rel.relname}` : rel.relname) : undefined;
        if (t) dataTables.add(t.qualified);
      }
      if (s.kind === "TruncateStmt") {
        for (const r of s.node.relations ?? []) {
          const t = findTable(baseline, r.RangeVar?.relname ?? "");
          if (t) dataTables.add(t.qualified);
        }
      }
    }
    this.irreversible = {
      tables: new Set(diff.filter((c) => c.kind === "table_dropped").map((c) => (c as { table: string }).table)),
      columns: new Set(diff.filter((c) => c.kind === "column_dropped").map((c) => `${(c as { table: string }).table}.${(c as { column: string }).column}`)),
      dataTables,
      enums: new Set(
        diff
          .filter((c): c is Extract<SchemaChange, { kind: "enum_changed" }> => c.kind === "enum_changed")
          .filter((c) => c.from.length > 0 && c.from.every((label) => c.to.includes(label)))
          .map((c) => c.name)
      ),
    };
  }

  private get box(): Sandbox {
    if (!this.sb) throw new Error("The baseline sandbox is already closed.");
    return this.sb;
  }

  /** Parses the three inputs, boots the baseline sandbox, applies the schema and dry-runs the migration on it. */
  static async open(input: LabInput, hooks: EngineHooks = {}): Promise<AuditLab> {
    let migration: SqlStatement[];
    let workload: WorkloadQuery[];
    try {
      migration = await splitStatements(input.migrationSql, "Migration SQL");
    } catch (e) {
      throw toInputError(e, "migrationSql");
    }
    if (!migration.length) throw new AuditInputError("Migration SQL contains no statements.", "migrationSql");
    try {
      workload = await parseWorkload(input.workloadSql);
    } catch (e) {
      throw toInputError(e, "workloadSql");
    }

    const sb = await Sandbox.create();
    try {
      const t0 = performance.now();
      try {
        await applySchema(sb, input.schemaSql);
      } catch (e) {
        throw toInputError(e, "schemaSql");
      }
      const baseline = await introspect(sb);
      if (!baseline.tables.length) throw new AuditInputError("Schema SQL did not create any table.", "schemaSql");
      const fks = baseline.tables.reduce((n, t) => n + t.constraints.filter((c) => c.type === "f").length, 0);
      const idx = baseline.tables.reduce((n, t) => n + t.indexes.length, 0);
      hooks.onTool?.({
        tool: "schema_introspect",
        durationMs: performance.now() - t0,
        ok: true,
        summary: `Schema applied: ${baseline.tables.length} table${baseline.tables.length === 1 ? "" : "s"}, ${fks} foreign key${fks === 1 ? "" : "s"}, ${idx} existing index${idx === 1 ? "" : "es"}`,
        detail: baseline.tables.map((t) => `${t.name}(${t.columns.map((c) => `${c.name} ${c.type}`).join(", ")})`).join("\n"),
      });

      // A workload statement has to plan on the current schema or on the migrated one. One that
      // plans on neither (a misspelled table, a $1 placeholder) is an input error, not a result.
      const unplannable = new Map<string, SandboxQueryError | Error>();
      for (const q of workload) {
        try {
          await sb.query(`EXPLAIN ${q.sql}`, [], { timeoutMs: 5_000 });
        } catch (e) {
          unplannable.set(q.id, e as Error);
        }
      }

      const p0 = performance.now();
      const probe = await emptyProbe(sb, migration, async () => {
        for (const q of workload) {
          if (!unplannable.has(q.id)) continue;
          await sb.exec("SAVEPOINT sp_workload_check");
          try {
            await sb.query(`EXPLAIN ${q.sql}`, [], { timeoutMs: 5_000 });
            unplannable.delete(q.id);
          } catch (e) {
            // 55P04: the statement uses an enum value this migration adds, which only becomes usable after commit.
            if ((e as SandboxQueryError).code === "55P04") unplannable.delete(q.id);
            else unplannable.set(q.id, e as Error);
          } finally {
            await sb.exec("ROLLBACK TO SAVEPOINT sp_workload_check").catch(() => undefined);
          }
        }
      });
      if (!probe.ok || !probe.catalog) {
        const f = probe.failed;
        throw new AuditInputError(
          `Migration statement ${f ? f.index + 1 : "?"} fails against the schema: ${f?.error ?? "unknown error"}`,
          "migrationSql",
          { snippet: f?.sql.split("\n")[0]?.slice(0, 160) }
        );
      }
      if (unplannable.size) {
        const [id, err] = [...unplannable][0];
        const q = workload.find((x) => x.id === id);
        const placeholder = /there is no parameter \$\d+/i.test(err.message);
        throw new AuditInputError(
          `Workload query ${id} cannot run on this schema, before or after the migration: ${err.message}${
            placeholder ? " — replace $1-style placeholders with literal values so the query can be executed and measured" : ""
          }`,
          "workloadSql",
          { snippet: q?.sql.split(/\r?\n/)[0]?.slice(0, 160) }
        );
      }
      const changes = diffCatalogs(baseline, probe.catalog);
      hooks.onTool?.({
        tool: "migration_probe",
        durationMs: performance.now() - p0,
        ok: true,
        summary: `Migration dry-run on the empty schema: ${migration.length} statement${migration.length === 1 ? "" : "s"}, ${changes.length} schema change${changes.length === 1 ? "" : "s"} (rolled back)`,
      });
      return new AuditLab(input, sb, baseline, probe.catalog, migration, workload);
    } catch (e) {
      sb.close();
      throw e;
    }
  }

  /** Deterministic synthetic data + baseline fingerprints (what a rollback must restore). */
  async seed(hints?: SeedHints | null, onTable?: (table: string, rows: number, ms: number) => void): Promise<{ plan: SeedPlan; result: SeedResult }> {
    const plan = await buildSeedPlan({
      baseline: this.baseline,
      target: this.target,
      analyses: [...this.analyses.values()],
      targetRows: this.input.targetRows ?? config.sandbox.defaultRows,
      hints,
    });
    const result = await executeSeedPlan(this.box, plan, this.baseline, onTable);
    this.seedPlan = plan;
    this.seedResult = result;
    this.rowsByTable = result.rowsByTable;
    for (const t of this.baseline.tables) {
      if (this.irreversible.tables.has(t.qualified)) continue;
      const cols = t.columns.map((c) => c.name).filter((c) => !this.irreversible.columns.has(`${t.qualified}.${c}`));
      this.baselineData.set(t.qualified, await tableFingerprint(this.box, t, cols));
    }
    return { plan, result };
  }

  /** Empties every table after a failed seeding attempt so the next attempt starts clean. */
  async resetData(): Promise<void> {
    const names = this.baseline.tables.map((t) => t.qualified);
    if (names.length) await this.box.exec(`TRUNCATE ${names.join(", ")} RESTART IDENTITY CASCADE`);
    this.baselineData.clear();
  }

  /**
   * READ: median of 3 EXPLAIN ANALYZE plus baseline result digests; then WRITE: batched replay.
   * Reads go first and a VACUUM follows the writes, so no benchmark ever runs over dead tuples
   * left by another one (and the snapshot every candidate restores from is clean).
   */
  async measureBaseline(onQuery?: (q: WorkloadQuery, m: ReadMeasurement | WriteMeasurement) => void): Promise<BaselineSummary> {
    const reads: ReadMeasurement[] = [];
    const writes: WriteMeasurement[] = [];
    for (const q of this.workload.filter((x) => x.type === "READ")) {
      const m = await measureRead(this.box, q.id, q.sql, 3);
      this.baselineReads.set(q.id, m);
      reads.push(m);
      try {
        this.baselineDigests.set(q.id, { ok: true, digest: await this.box.digest(q.sql, { keepRows: true }) });
      } catch (e) {
        this.baselineDigests.set(q.id, { ok: false, error: (e as Error).message });
      }
      onQuery?.(q, m);
    }
    for (const q of this.workload.filter((x) => x.type === "WRITE")) {
      const m = await measureWrite(this.box, q, { warm: 6 });
      this.baselineWrites.set(q.id, m);
      this.baselineCompat.set(q.id, await writeCompat(this.box, q.sql));
      writes.push(m);
      onQuery?.(q, m);
    }
    if (writes.length) await this.box.exec("VACUUM");
    const ok = reads.filter((r) => r.ok);
    this.targetQueryId = ok.length ? ok.reduce((a, b) => (b.medianMs > a.medianMs ? b : a)).queryId : null;
    return { reads, writes, targetQueryId: this.targetQueryId };
  }

  async takeSnapshot(): Promise<{ bytes: number; ms: number }> {
    const t0 = performance.now();
    this.snapshot = await this.box.dump();
    return { bytes: this.snapshot.byteLength, ms: performance.now() - t0 };
  }

  /** SQL each READ runs with after deterministic rewrites. */
  optimizedSql(queryId: string): string {
    return this.rewrites.get(queryId)?.sql ?? this.workload.find((q) => q.id === queryId)?.sql ?? "";
  }

  /**
   * Rewriter plan, sargable query rewrites, advisor candidates and real what-if measurements:
   * each candidate (and the migration's own index set) is built inside a transaction on the
   * seeded baseline, every READ is EXPLAIN ANALYZEd, and the transaction is rolled back.
   */
  async prepareOptimization(hooks: EngineHooks = {}): Promise<void> {
    this.plan = await planMigration(this.migration, this.baseline);
    for (const q of this.workload) {
      if (q.type !== "READ") continue;
      const r = await sargableRewrite(q, this.target);
      if (r) this.rewrites.set(q.id, r);
    }
    const advisorQueries: AdvisorQuery[] = [];
    for (const q of this.workload) {
      let analysis = this.analyses.get(q.id)!;
      const r = this.rewrites.get(q.id);
      if (r) {
        const [stmt] = await splitStatements(r.sql, "Rewritten query");
        analysis = this.analyzer.analyze(stmt.kind, stmt.node);
      }
      advisorQueries.push({ id: q.id, type: q.type, analysis });
    }
    this.stats = await gatherStats(this.box, this.baseline, advisorQueries, this.rowsByTable);

    const baseNames = new Set(this.baseline.tables.flatMap((t) => t.indexes.map((i) => i.name)));
    const existing = new Map<string, IndexInfo[]>();
    for (const t of this.baseline.tables) existing.set(t.qualified, [...t.indexes]);
    for (const t of this.target.tables) {
      const extra = t.indexes.filter((i) => i.constraint && !baseNames.has(i.name));
      if (extra.length) existing.set(t.qualified, [...(existing.get(t.qualified) ?? []), ...extra]);
    }
    const taken = new Set([...baseNames, ...this.target.tables.flatMap((t) => t.indexes.map((i) => i.name))]);
    this.candidates = adviseIndexes({ catalog: this.target, existing, queries: advisorQueries, stats: this.stats, takenNames: taken });

    const sets: { id: string; label: string; indexes: string[]; sqls: string[] }[] = [];
    if (this.plan.userIndexes.length) {
      const sqls: string[] = [];
      for (const u of this.plan.userIndexes) sqls.push(await stripConcurrently(u.original));
      sets.push({ id: "user", label: "migration's own indexes", indexes: this.plan.userIndexes.map((u) => u.name), sqls });
    }
    for (const c of this.candidates.slice(0, 6)) sets.push({ id: c.key, label: c.name, indexes: [c.name], sqls: [c.whatIfSql] });
    this.whatIf = [];
    const setWrites = new Map<string, Map<string, WriteMeasurement>>();
    for (const s of sets) {
      hooks.checkpoint?.();
      const writes = new Map<string, WriteMeasurement>();
      this.whatIf.push(await this.runWhatIf(s, writes, hooks));
      setWrites.set(s.id, writes);
    }
    await this.estimateWhatIfWrites(setWrites, hooks);
  }

  /**
   * Write cost of each what-if set, against the cheaper of two baseline brackets: the baseline
   * measurement taken before the what-ifs and one taken after them in the same worker.
   */
  private async estimateWhatIfWrites(setWrites: Map<string, Map<string, WriteMeasurement>>, hooks: EngineHooks): Promise<void> {
    const writesQ = this.workload.filter((q) => q.type === "WRITE");
    if (!writesQ.length || !this.whatIf.length) return;
    const t0 = performance.now();
    const base = new Map<string, WriteMeasurement>();
    for (const q of writesQ) {
      const a1 = this.baselineWrites.get(q.id);
      const a2 = await measureWrite(this.box, q, a1?.ok ? { mode: a1.mode } : {});
      const pick = [a1, a2].filter((m): m is WriteMeasurement => Boolean(m?.ok && (!a1?.ok || m.mode === a1.mode)));
      if (pick.length) base.set(q.id, pick.reduce((x, y) => (y.perRowMs < x.perRowMs ? y : x)));
    }
    await this.box.exec("VACUUM");
    for (const w of this.whatIf) {
      const got = setWrites.get(w.id);
      let sumB = 0;
      let sumA = 0;
      let comparable = w.ok && Boolean(got);
      for (const q of writesQ) {
        const b = base.get(q.id);
        const a = got?.get(q.id);
        if (!b?.ok || !a?.ok || a.mode !== b.mode) {
          comparable = false;
          break;
        }
        sumB += b.perRowMs;
        sumA += a.perRowMs;
      }
      w.writeOverheadPct = comparable && sumB > 0 ? Math.round(((sumA - sumB) / sumB) * 1000) / 10 : null;
    }
    const fmt = (v: number | null) => (v === null ? "n/a" : `${v >= 0 ? "+" : ""}${v}%`);
    hooks.onTool?.({
      tool: "write_benchmark",
      durationMs: performance.now() - t0,
      ok: true,
      summary: `What-if write cost per row: ${this.whatIf.map((w) => `${w.label} ${fmt(w.writeOverheadPct)}`).join(" · ")}`,
      detail: "Each candidate set is built inside a transaction and the workload's writes are replayed (batched, inside savepoints) before ROLLBACK; the baseline is the cheaper of the measurements taken before and after the what-if phase.",
    });
  }

  private async runWhatIf(
    set: { id: string; label: string; indexes: string[]; sqls: string[] },
    writesOut: Map<string, WriteMeasurement>,
    hooks: EngineHooks
  ): Promise<WhatIfResult> {
    const sb = this.box;
    const reads = this.workload.filter((q) => q.type === "READ");
    const writesQ = this.workload.filter((q) => q.type === "WRITE");
    const out: WhatIfResult = { id: set.id, label: set.label, indexes: set.indexes, buildMs: 0, ok: true, perQuery: {}, writeOverheadPct: null };
    const t0 = performance.now();
    await sb.exec("BEGIN");
    try {
      const b0 = performance.now();
      for (const sql of set.sqls) await sb.exec(sql, { timeoutMs: 30_000 });
      out.buildMs = Math.round(performance.now() - b0);
      for (const q of reads) {
        const m = await measureRead(sb, q.id, this.optimizedSql(q.id), 2);
        if (m.ok) out.perQuery[q.id] = { ms: m.medianMs, buffers: m.buffers, indexesUsed: m.indexesUsed, shape: m.shape };
      }
      // Writes last (they leave dead tuples), in the baseline's replay mode so costs compare.
      for (const q of writesQ) {
        const base = this.baselineWrites.get(q.id);
        writesOut.set(q.id, await measureWrite(sb, q, { inTransaction: true, warm: 2, runs: 7, ...(base?.ok ? { mode: base.mode } : {}) }));
      }
    } catch (e) {
      out.ok = false;
      out.error = (e as Error).message;
    } finally {
      await sb.exec("ROLLBACK").catch(() => undefined);
    }
    if (writesQ.length) await sb.exec("VACUUM").catch(() => undefined);
    const target = this.targetQueryId;
    const base = target ? this.baselineReads.get(target) : undefined;
    const hit = target ? out.perQuery[target] : undefined;
    hooks.onTool?.({
      tool: "pglite_explain",
      durationMs: performance.now() - t0,
      ok: out.ok,
      summary: !out.ok
        ? `What-if ${set.label}: could not build (${(out.error ?? "").slice(0, 120)})`
        : hit && base
          ? `What-if ${set.label}: ${target} ${base.medianMs.toFixed(2)} → ${hit.ms.toFixed(2)} ms${hit.indexesUsed.length ? ` via ${hit.indexesUsed.join(", ")}` : " (index not chosen by the planner)"} · rolled back`
          : `What-if ${set.label}: measured · rolled back`,
      detail: set.sqls.join(";\n"),
    });
    return out;
  }

  /** Replays the migration exactly as written on the seeded baseline (B becomes P), then frees the sandbox. */
  async probeOriginal(hooks: EngineHooks = {}): Promise<ProbeSummary> {
    const sb = this.box;
    const res = await runStatements(sb, this.migration, { trackRewrites: true, timeoutMs: 60_000 });
    const rewrites = res.runs.filter((r) => r.rewritten.length).map((r) => ({ statement: r.sql.replace(/\s+/g, " ").slice(0, 200), tables: r.rewritten }));
    const rows = Object.values(this.rowsByTable).reduce((a, b) => a + b, 0);
    hooks.onTool?.({
      tool: "migration_probe",
      durationMs: res.totalMs,
      ok: !res.failed,
      summary: res.failed
        ? `Migration as written FAILS on ${rows.toLocaleString("en-US")} realistic rows at statement ${res.failed.index + 1}: ${(res.failed.error ?? "").slice(0, 140)}`
        : `Replayed the migration as written on ${rows.toLocaleString("en-US")} rows: ${res.runs.length} statements in ${Math.round(res.totalMs)} ms${rewrites.length ? ` · table rewrite observed on ${[...new Set(rewrites.flatMap((r) => r.tables))].join(", ")}` : ""}`,
      detail: res.runs.map((r) => `${r.ok ? "" : "FAILED "}${Math.round(r.ms)}ms${r.rewritten.length ? " [rewrite]" : ""}  ${r.sql.replace(/\s+/g, " ").slice(0, 100)}`).join("\n"),
    });

    let intentDiff: SchemaChange[];
    if (!res.failed) {
      this.probeCatalog = await introspect(sb);
      intentDiff = diffCatalogs(this.baseline, this.probeCatalog);
      const volatileAdded = new Set(
        intentDiff
          .filter((c) => c.kind === "column_added" && c.defaultExpr !== null && !isConstantDefault(c.defaultExpr))
          .map((c) => `${(c as { table: string }).table}.${(c as { column: string }).column}`)
      );
      this.probeData = new Map();
      for (const t of this.probeCatalog.tables) {
        const cols = t.columns.map((c) => c.name).filter((c) => !volatileAdded.has(`${t.qualified}.${c}`));
        this.probeData.set(t.qualified, await tableFingerprint(sb, t, cols));
      }
      for (const q of this.workload) {
        if (q.type === "READ") {
          try {
            this.referenceDigests.set(q.id, { ok: true, digest: await sb.digest(q.sql, { keepRows: true }) });
          } catch (e) {
            this.referenceDigests.set(q.id, { ok: false, error: (e as Error).message });
          }
        } else {
          this.referenceWrites.set(q.id, await writeCompat(sb, q.sql));
        }
      }
    } else {
      intentDiff = diffCatalogs(this.baseline, this.target);
      this.probeData = null;
      for (const [k, v] of this.baselineDigests) this.referenceDigests.set(k, v);
      for (const [k, v] of this.baselineCompat) this.referenceWrites.set(k, v);
    }

    const scan0 = performance.now();
    const findings = await classifyLocks(this.migration, {
      baseline: this.baseline,
      hotTables: this.hotTables,
      runs: res.runs,
      rowsByTable: this.rowsByTable,
      idPrefix: "lh",
    });
    const blocking = findings.filter((f) => f.blocking).length;
    hooks.onTool?.({
      tool: "ast_lock_scan",
      durationMs: performance.now() - scan0,
      ok: blocking === 0,
      summary: findings.length
        ? `${findings.length} lock finding${findings.length === 1 ? "" : "s"} (${blocking} blocking): ${[...new Set(findings.map((f) => f.rule))].join(", ")}`
        : "No lock hazards in the migration as written",
    });

    this.probe = {
      ok: !res.failed,
      error: res.failed?.error,
      failedStatement: res.failed?.sql,
      runs: res.runs,
      totalMs: res.totalMs,
      rewrites,
      intentDiff,
      findings,
    };
    sb.close();
    this.sb = null;
    return this.probe;
  }

  private ref(): VerifyReference {
    if (this.reference) return this.reference;
    if (!this.snapshot || !this.probe) throw new Error("Baseline snapshot and probe are required before verification.");
    this.reference = {
      snapshot: this.snapshot,
      baseline: this.baseline,
      baselineData: this.baselineData,
      intentDiff: this.probe.intentDiff,
      probeOk: this.probe.ok,
      probeError: this.probe.error,
      probeData: this.probeData,
      referenceDigests: this.referenceDigests,
      referenceLabel: this.probe.ok ? "migration as written" : "seeded baseline (the migration as written fails on data)",
      referenceWrites: this.referenceWrites,
      baselineReads: this.baselineReads,
      workload: this.workload,
      targetQueryId: this.targetQueryId,
      hotTables: this.hotTables,
      rowsByTable: this.rowsByTable,
      irreversible: this.irreversible,
      gates: { ...(this.input.gates ?? config.gates) },
    };
    return this.reference;
  }

  /** Runs the three gates on a fresh sandbox restored from the seeded snapshot. */
  verify(proposal: PatchProposal, hooks: EngineHooks = {}): Promise<VerificationResult> {
    return verifyProposal(this.ref(), proposal, hooks);
  }

  close(): void {
    this.sb?.close();
    this.sb = null;
  }
}
