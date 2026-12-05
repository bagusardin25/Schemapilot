import type { Sandbox } from "../sandbox/client";
import { literalToSql, quoteIdent, type ConstValue } from "../sql/ast";
import { literalText, type Predicate, type QueryAnalysis, type QueryBlock } from "../sql/analyze";
import { findTable, type CatalogSnapshot, type IndexInfo, type TableInfo } from "./introspect";

/**
 * Deterministic index advisor. For every query block it derives the classic btree layout —
 * equality keys first (most shared across the workload first), then one range / ORDER BY /
 * MIN-MAX column — adds narrow INCLUDE columns for index-only scans, and turns selective
 * state filters (booleans, small enums used with a single literal everywhere) into partial
 * index predicates. Candidates are merged per table; the lab then measures each one for real
 * ("what-if": build inside a transaction, EXPLAIN ANALYZE, roll back) before anything is chosen.
 */

export interface AdvisorQuery {
  id: string;
  type: "READ" | "WRITE";
  analysis: QueryAnalysis;
}

export interface ColumnStat {
  avgWidth: number;
  nDistinct: number;
  nullFrac: number;
}

export interface AdvisorStats {
  /** Row counts keyed by qualified table name. */
  rows: Record<string, number>;
  /** pg_stats keyed by `${qualified}.${column}`. */
  columns: Record<string, ColumnStat>;
  /** Fraction of rows matching `column = literal`, keyed by `${qualified}.${column}=${literalText}`. */
  selectivity: Record<string, number>;
}

export interface IndexCandidate {
  /** Unique, name-independent identity. */
  key: string;
  name: string;
  /** Qualified (quoted) table name. */
  table: string;
  tableName: string;
  columns: string[];
  include: string[];
  where: string | null;
  /** CREATE INDEX CONCURRENTLY IF NOT EXISTS ... (production form). */
  sql: string;
  /** Plain CREATE INDEX for what-if experiments inside a transaction. */
  whatIfSql: string;
  rollback: string;
  reason: string;
  queries: string[];
  /** Every column the index touches (keys, INCLUDE, predicate) — used to order builds after column swaps. */
  refColumns: string[];
  variant: "block" | "merged" | "covering" | "full";
}

const MAX_KEYS = 4;
const MAX_INCLUDE = 4;
const MIN_ROWS = 2000;
const PARTIAL_MAX_SELECTIVITY = 0.3;
const PARTIAL_MAX_DISTINCT = 20;
const WIDE_TYPES = new Set(["json", "jsonb", "bytea", "xml", "tsvector", "tsquery", "hstore", "geometry", "geography"]);

function statKey(t: TableInfo, column: string) {
  return `${t.qualified}.${column}`;
}

function selKey(t: TableInfo, column: string, v: ConstValue) {
  return `${t.qualified}.${column}=${literalText(v)}`;
}

/** Collects predicates of every block of every query (top-level conjuncts only). */
function allPredicates(queries: AdvisorQuery[]): { q: AdvisorQuery; b: QueryBlock; p: Predicate }[] {
  const out: { q: AdvisorQuery; b: QueryBlock; p: Predicate }[] = [];
  for (const q of queries) for (const b of q.analysis.blocks) for (const p of b.predicates) if (p.topLevel) out.push({ q, b, p });
  return out;
}

/** Row counts, pg_stats and literal selectivities, measured on the seeded baseline. */
export async function gatherStats(
  sb: Sandbox,
  catalog: CatalogSnapshot,
  queries: AdvisorQuery[],
  rowsByTable: Record<string, number>
): Promise<AdvisorStats> {
  const rows: Record<string, number> = {};
  for (const t of catalog.tables) rows[t.qualified] = rowsByTable[t.name] ?? 0;

  const columns: Record<string, ColumnStat> = {};
  const st = await sb.query<{ schema: string; t: string; c: string; w: number; nd: number; nf: number }>(
    `SELECT schemaname::text AS schema, tablename::text AS t, attname::text AS c, avg_width::int AS w,
            n_distinct::float8 AS nd, null_frac::float8 AS nf
       FROM pg_stats WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`
  );
  for (const r of st.rows) {
    const t = catalog.tables.find((x) => x.name === r.t && x.schema === r.schema);
    if (!t) continue;
    const n = rows[t.qualified] ?? 0;
    columns[statKey(t, r.c)] = {
      avgWidth: Number(r.w) || 0,
      nDistinct: r.nd < 0 ? Math.round(-r.nd * n) : Number(r.nd) || 0,
      nullFrac: Number(r.nf) || 0,
    };
  }

  // Exact selectivity of every equality/boolean literal the workload filters on.
  const byTable = new Map<string, { t: TableInfo; items: { key: string; expr: string }[] }>();
  for (const { p } of allPredicates(queries)) {
    if (p.kind !== "eq" && p.kind !== "bool") continue;
    if (p.values.length !== 1 || p.values[0].kind === "null") continue;
    const t = findTable(catalog, p.table);
    if (!t || !t.columns.some((c) => c.name === p.column)) continue;
    const key = selKey(t, p.column, p.values[0]);
    if (!byTable.has(t.qualified)) byTable.set(t.qualified, { t, items: [] });
    const entry = byTable.get(t.qualified)!;
    if (!entry.items.some((i) => i.key === key)) entry.items.push({ key, expr: `${quoteIdent(p.column)} = ${literalToSql(p.values[0])}` });
  }
  const selectivity: Record<string, number> = {};
  for (const { t, items } of byTable.values()) {
    const list = items.slice(0, 24);
    const sql = `SELECT count(*)::float8 AS n, ${list.map((it, i) => `count(*) FILTER (WHERE ${it.expr})::float8 AS s${i}`).join(", ")} FROM ${t.qualified}`;
    try {
      const res = await sb.query<Record<string, number>>(sql, [], { timeoutMs: 20_000 });
      const r = res.rows[0];
      const n = Number(r?.n) || 0;
      list.forEach((it, i) => {
        selectivity[it.key] = n ? Number(r[`s${i}`]) / n : 0;
      });
    } catch {
      /* literal not comparable with the column type: no partial-index decision for it */
    }
  }
  return { rows, columns, selectivity };
}

interface BlockNeed {
  table: TableInfo;
  queryId: string;
  role: QueryBlock["role"];
  eq: string[];
  partial: { column: string; value: ConstValue; selectivity: number } | null;
  tail: { column: string; why: "range" | "order" | "minmax" } | null;
  refs: string[];
  limit: number | null;
  selectStar: boolean;
}

function sameTable(name: string, t: TableInfo, catalog: CatalogSnapshot) {
  return findTable(catalog, name)?.qualified === t.qualified;
}

function constrainedColumns(t: TableInfo): Set<string> {
  const out = new Set<string>();
  for (const c of t.constraints) if (["p", "u", "f"].includes(c.type)) c.columns.forEach((x) => out.add(x));
  return out;
}

function isNarrow(t: TableInfo, column: string, stats: AdvisorStats): boolean {
  const col = t.columns.find((c) => c.name === column);
  if (!col) return false;
  if (col.category === "A" || WIDE_TYPES.has(col.baseType)) return false;
  if (col.category === "S") {
    const w = stats.columns[statKey(t, column)]?.avgWidth ?? 64;
    return w <= 32;
  }
  return true;
}

function roleLabel(role: QueryBlock["role"]) {
  switch (role) {
    case "main":
      return "";
    case "scalar_subquery":
      return " (correlated subquery)";
    case "exists":
      return " (EXISTS subquery)";
    case "in_subquery":
      return " (IN subquery)";
    case "cte":
      return " (CTE)";
    case "union_arm":
      return " (UNION arm)";
    case "derived":
      return " (derived table)";
  }
}

function indexName(t: TableInfo, keys: string[], partial: boolean, covering: boolean, taken: Set<string>): string {
  const base = `idx_${t.name}_${keys.join("_")}${partial ? "_partial" : ""}`.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase().slice(0, 59);
  let name = base;
  if (taken.has(name) && covering) name = `${base}_cov`;
  let k = 2;
  while (taken.has(name)) name = `${base}_${k++}`;
  taken.add(name);
  return name;
}

function coveredByExisting(c: { columns: string[]; include: string[]; where: string | null }, existing: IndexInfo[]): string | null {
  for (const e of existing) {
    if (!e.valid || e.method !== "btree") continue;
    if ((e.predicate ?? null) !== null && c.where === null) continue;
    if (c.where !== null && (e.predicate ?? null) === null) continue;
    if (c.where !== null && e.predicate && !e.predicate.replace(/[()\s]/g, "").includes(c.where.replace(/[()\s"]/g, ""))) continue;
    if (c.columns.length > e.columns.length) continue;
    if (!c.columns.every((k, i) => e.columns[i] === k)) continue;
    const all = new Set([...e.columns, ...e.include]);
    if (c.include.every((x) => all.has(x))) return e.name;
  }
  return null;
}

export interface AdviseInput {
  /** Schema the indexes will be built on (after the migration). */
  catalog: CatalogSnapshot;
  /** Indexes that already exist (baseline + constraint-backed ones the migration adds). */
  existing: Map<string, IndexInfo[]>;
  queries: AdvisorQuery[];
  stats: AdvisorStats;
  /** Index names that are already taken (baseline, migration). */
  takenNames: Set<string>;
}

/** Returns merged index candidates, best-first per table (no measurement yet). */
export function adviseIndexes(input: AdviseInput): IndexCandidate[] {
  const { catalog, queries, stats } = input;
  const preds = allPredicates(queries);

  // How many blocks filter each column by equality — shared columns lead composite keys.
  const eqUse = new Map<string, number>();
  for (const { p } of preds) {
    if (!["eq", "in", "corr", "bool"].includes(p.kind)) continue;
    const t = findTable(catalog, p.table);
    if (t) eqUse.set(statKey(t, p.column), (eqUse.get(statKey(t, p.column)) ?? 0) + 1);
  }

  // A column qualifies as a partial-index predicate only if every use of it in the workload
  // compares it with the same literal and it looks like a state flag, not a key.
  const partialOk = (t: TableInfo, column: string): { value: ConstValue; selectivity: number } | null => {
    const col = t.columns.find((c) => c.name === column);
    if (!col) return null;
    if (constrainedColumns(t).has(column)) return null;
    const isBool = col.baseType === "bool";
    const nd = stats.columns[statKey(t, column)]?.nDistinct ?? Infinity;
    if (!isBool && !(["S", "E"].includes(col.category) && nd <= PARTIAL_MAX_DISTINCT)) return null;
    const uses = preds.filter(({ p }) => p.column === column && sameTable(p.table, t, catalog));
    if (!uses.length) return null;
    const first = uses[0].p;
    if (first.values.length !== 1) return null;
    const lit = literalText(first.values[0]);
    const consistent = uses.every(({ p }) => (p.kind === "eq" || p.kind === "bool") && p.values.length === 1 && literalText(p.values[0]) === lit);
    if (!consistent) return null;
    const sel = stats.selectivity[selKey(t, column, first.values[0])];
    if (sel === undefined || sel <= 0 || sel > PARTIAL_MAX_SELECTIVITY) return null;
    return { value: first.values[0], selectivity: sel };
  };

  const needs: BlockNeed[] = [];
  for (const q of queries) {
    for (const b of q.analysis.blocks) {
      const seen = new Set<string>();
      for (const tb of b.tables) {
        const t = findTable(catalog, tb.table);
        if (!t || seen.has(t.qualified)) continue;
        seen.add(t.qualified);
        if ((stats.rows[t.qualified] ?? 0) < MIN_ROWS) continue;
        const mine = b.predicates.filter((p) => p.topLevel && sameTable(p.table, t, catalog));

        let partial: BlockNeed["partial"] = null;
        for (const p of mine) {
          if (p.kind !== "eq" && p.kind !== "bool") continue;
          const ok = partialOk(t, p.column);
          if (ok && (!partial || ok.selectivity < partial.selectivity)) partial = { column: p.column, ...ok };
        }
        const eqCols = [
          ...new Set(
            mine
              .filter((p) => ["eq", "in", "corr"].includes(p.kind) || (p.kind === "bool" && p.column !== partial?.column))
              .map((p) => p.column)
              .filter((c) => c !== partial?.column)
          ),
        ].sort((a, b2) => {
          const ua = eqUse.get(statKey(t, a)) ?? 0;
          const ub = eqUse.get(statKey(t, b2)) ?? 0;
          if (ua !== ub) return ub - ua;
          const da = stats.columns[statKey(t, a)]?.nDistinct ?? 0;
          const db = stats.columns[statKey(t, b2)]?.nDistinct ?? 0;
          return db - da;
        });

        const ranges = mine.filter((p) => p.kind === "range" && !eqCols.includes(p.column));
        const orderOnT = b.orderBy.length > 0 && b.orderBy.every((o) => sameTable(o.table, t, catalog)) ? b.orderBy[0].column : null;
        let tail: BlockNeed["tail"] = null;
        const rangeCol = (ranges.find((r) => r.column === orderOnT) ?? ranges.find((r) => r.timeRelative) ?? ranges[0])?.column;
        if (rangeCol) tail = { column: rangeCol, why: "range" };
        else if (orderOnT && b.limit !== null && !eqCols.includes(orderOnT)) tail = { column: orderOnT, why: "order" };
        else {
          const mm = b.aggregates.find((a) => (a.fn === "max" || a.fn === "min") && a.column && a.table && sameTable(a.table, t, catalog));
          const groupOk = b.groupBy.every((g) => eqCols.includes(g.column));
          if (mm?.column && groupOk && !eqCols.includes(mm.column)) tail = { column: mm.column, why: "minmax" };
        }
        if (!eqCols.length && !tail && !partial) continue;

        needs.push({
          table: t,
          queryId: q.id,
          role: b.role,
          eq: eqCols,
          partial,
          tail,
          refs: [...(b.refs.get(tb.table) ?? [])].filter((c) => t.columns.some((x) => x.name === c)),
          limit: b.limit,
          selectStar: b.hasSelectStar,
        });
      }
    }
  }

  // Block needs → raw candidates.
  type Raw = Omit<IndexCandidate, "name" | "sql" | "whatIfSql" | "rollback" | "key"> & { reasons: string[]; refsByBlock: string[][] };
  const raws: Raw[] = [];
  for (const n of needs) {
    const t = n.table;
    let keys = [...n.eq];
    if (n.tail && !keys.includes(n.tail.column)) keys.push(n.tail.column);
    if (!keys.length && n.partial) {
      const pk = t.constraints.find((c) => c.type === "p")?.columns[0];
      const g = n.refs.find((c) => c !== n.partial!.column) ?? pk;
      if (!g) continue;
      keys = [g];
    }
    keys = keys.slice(0, MAX_KEYS);
    let include = n.selectStar ? [] : n.refs.filter((c) => !keys.includes(c) && c !== n.partial?.column);
    if (include.length > MAX_INCLUDE || include.some((c) => !isNarrow(t, c, stats))) include = [];
    const where = n.partial ? `${quoteIdent(n.partial.column)} = ${literalToSql(n.partial.value)}` : null;

    const parts: string[] = [];
    if (n.eq.length) parts.push(`equality on ${n.eq.join(", ")}`);
    if (n.tail?.why === "range") parts.push(`range on ${n.tail.column}`);
    if (n.tail?.why === "order") parts.push(`ORDER BY ${n.tail.column}${n.limit !== null ? ` LIMIT ${n.limit}` : ""}`);
    if (n.tail?.why === "minmax") parts.push(`MIN/MAX(${n.tail.column}) read from the end of the index`);
    if (n.partial) parts.push(`partial WHERE ${n.partial.column} = ${literalText(n.partial.value)} (${(n.partial.selectivity * 100).toFixed(1)}% of rows)`);
    if (include.length) parts.push(`INCLUDE ${include.join(", ")} for index-only scans`);

    raws.push({
      table: t.qualified,
      tableName: t.name,
      columns: keys,
      include,
      where,
      reason: "",
      reasons: [`${n.queryId}${roleLabel(n.role)}: ${parts.join("; ")}`],
      queries: [n.queryId],
      refColumns: [],
      refsByBlock: [n.refs],
      variant: "block",
    });
  }

  // Merge identical keys (union INCLUDE when it stays narrow), then prefix-subsumption.
  const merged: Raw[] = [];
  for (const r of raws) {
    const same = merged.find((m) => m.table === r.table && m.where === r.where && m.columns.join(",") === r.columns.join(","));
    if (!same) {
      merged.push({ ...r });
      continue;
    }
    const t = findTable(catalog, r.table)!;
    const union = [...new Set([...same.include, ...r.include])];
    same.include = union.length <= MAX_INCLUDE && union.every((c) => isNarrow(t, c, stats)) ? union : same.include.length >= r.include.length ? same.include : r.include;
    same.reasons.push(...r.reasons);
    same.queries = [...new Set([...same.queries, ...r.queries])];
    same.refsByBlock.push(...r.refsByBlock);
    same.variant = "merged";
  }
  const survivors = merged.filter(
    (a) =>
      !merged.some(
        (b) =>
          b !== a &&
          b.table === a.table &&
          b.where === a.where &&
          b.columns.length > a.columns.length &&
          a.columns.every((c, i) => b.columns[i] === c) &&
          a.include.every((c) => b.columns.includes(c) || b.include.includes(c))
      )
  );
  for (const s of survivors) {
    for (const a of merged) {
      if (a === s || survivors.includes(a)) continue;
      if (a.table === s.table && a.where === s.where && a.columns.every((c, i) => s.columns[i] === c)) {
        s.reasons.push(...a.reasons);
        s.queries = [...new Set([...s.queries, ...a.queries])];
      }
    }
  }

  // Variants: a covering form that also carries the columns other blocks on the table need,
  // and a non-partial form of every partial candidate.
  const variants: Raw[] = [];
  for (const s of survivors) {
    const t = findTable(catalog, s.table)!;
    const others = survivors.filter((o) => o !== s && o.table === s.table);
    if (others.length) {
      const extra = [...new Set(others.flatMap((o) => o.refsByBlock.flat()))].filter(
        (c) => !s.columns.includes(c) && !s.include.includes(c) && isNarrow(t, c, stats) && !(s.where ?? "").includes(quoteIdent(c))
      );
      const include = [...s.include, ...extra];
      if (extra.length && include.length <= MAX_INCLUDE) {
        variants.push({
          ...s,
          include,
          reasons: [...s.reasons, `covering variant: also carries ${extra.join(", ")} so the other ${others.length === 1 ? "block" : "blocks"} on ${t.name} can use it`],
          queries: [...new Set([...s.queries, ...others.flatMap((o) => o.queries)])],
          variant: "covering",
        });
      }
    }
    if (s.where) {
      const col = t.columns.find((c) => s.where!.startsWith(quoteIdent(c.name)) || s.where!.startsWith(c.name))?.name;
      if (col && s.columns.length < MAX_KEYS) {
        variants.push({
          ...s,
          columns: [...s.columns, col],
          where: null,
          reasons: [...s.reasons, `non-partial variant keyed on ${col}`],
          variant: "full",
        });
      }
    }
  }

  const taken = new Set(input.takenNames);
  const out: IndexCandidate[] = [];
  for (const r of [...survivors, ...variants]) {
    const t = findTable(catalog, r.table)!;
    const existing = input.existing.get(t.qualified) ?? [];
    if (coveredByExisting(r, existing)) continue;
    const key = `${r.table}|${r.columns.join(",")}|${r.include.join(",")}|${r.where ?? ""}`;
    if (out.some((o) => o.key === key)) continue;
    const name = indexName(t, r.columns, r.where !== null, r.include.length > 0, taken);
    const body = `ON ${t.qualified} (${r.columns.map(quoteIdent).join(", ")})${r.include.length ? ` INCLUDE (${r.include.map(quoteIdent).join(", ")})` : ""}${r.where ? ` WHERE ${r.where}` : ""}`;
    const whereCol = r.where ? t.columns.find((c) => r.where!.startsWith(quoteIdent(c.name)))?.name : undefined;
    out.push({
      key,
      name,
      table: t.qualified,
      tableName: t.name,
      columns: r.columns,
      include: r.include,
      where: r.where,
      sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quoteIdent(name)} ${body}`,
      whatIfSql: `CREATE INDEX ${quoteIdent(name)} ${body}`,
      rollback: `DROP INDEX CONCURRENTLY IF EXISTS ${t.schema !== "public" ? `${quoteIdent(t.schema)}.` : ""}${quoteIdent(name)}`,
      reason: r.reasons.join(" · "),
      queries: r.queries,
      refColumns: [...new Set([...r.columns, ...r.include, ...(whereCol ? [whereCol] : [])])],
      variant: r.variant,
    });
  }
  return out;
}
