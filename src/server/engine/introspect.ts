import { createHash } from "node:crypto";
import type { Sandbox } from "../sandbox/client";
import { quoteIdent } from "../sql/ast";

export interface ColumnInfo {
  num: number;
  name: string;
  /** format_type output, e.g. "numeric(18,2)", "timestamp with time zone". */
  type: string;
  /** pg_type.typname of the column type (or of the domain's base type). */
  baseType: string;
  /** pg_type.typcategory: N numeric, S string, D datetime, B boolean, U user (uuid/json), E enum, A array ... */
  category: string;
  notNull: boolean;
  defaultExpr: string | null;
  identity: string;
  generated: string;
  /** typmod-derived length limit for varchar(n)/char(n). */
  maxLength: number | null;
  numericScale: number | null;
  enumLabels?: string[];
}

export interface ConstraintInfo {
  name: string;
  /** p primary, u unique, f foreign, c check, x exclusion, n not-null, t trigger */
  type: string;
  def: string;
  validated: boolean;
  columns: string[];
  refTable?: string;
  refColumns?: string[];
}

export interface IndexInfo {
  name: string;
  def: string;
  unique: boolean;
  primary: boolean;
  valid: boolean;
  method: string;
  columns: string[];
  include: string[];
  predicate: string | null;
  constraint: string | null;
  sizeBytes: number;
}

export interface TableInfo {
  oid: number;
  schema: string;
  name: string;
  /** Quoted name, schema-qualified when not in public. */
  qualified: string;
  relfilenode: string;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  indexes: IndexInfo[];
  triggers: string[];
  sizeBytes: number;
}

export interface CatalogSnapshot {
  tables: TableInfo[];
  enums: Record<string, string[]>;
  functions: string[];
  views: { name: string; def: string }[];
}

const USER_NS = `n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'`;

function qualify(schema: string, name: string) {
  return schema === "public" ? quoteIdent(name) : `${quoteIdent(schema)}.${quoteIdent(name)}`;
}

/** Reads tables, columns, constraints, indexes, triggers, enums, functions and views. */
export async function introspect(sb: Sandbox): Promise<CatalogSnapshot> {
  const tablesRes = await sb.query<{
    oid: number;
    schema: string;
    name: string;
    relfilenode: string;
    size_bytes: number;
  }>(
    `SELECT c.oid::int AS oid, n.nspname::text AS schema, c.relname::text AS name, c.relfilenode::text AS relfilenode,
            pg_total_relation_size(c.oid)::float8 AS size_bytes
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND ${USER_NS}
      ORDER BY n.nspname, c.relname`
  );
  const oids = tablesRes.rows.map((r) => r.oid);
  const oidList = `ARRAY[${oids.join(",") || "0"}]::oid[]`;

  const [cols, cons, idx, trg, enums, funcs, views] = await Promise.all([
    sb.query<{
      table_oid: number;
      num: number;
      name: string;
      type: string;
      base_type: string;
      category: string;
      not_null: boolean;
      default_expr: string | null;
      identity: string;
      generated: string;
      typmod: number;
      enum_labels: string[] | null;
    }>(
      `SELECT a.attrelid::int AS table_oid, a.attnum::int AS num, a.attname::text AS name,
              format_type(a.atttypid, a.atttypmod) AS type,
              coalesce(bt.typname, t.typname)::text AS base_type,
              coalesce(bt.typcategory, t.typcategory)::text AS category,
              a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS default_expr,
              a.attidentity::text AS identity, a.attgenerated::text AS generated, a.atttypmod::int AS typmod,
              CASE WHEN t.typtype = 'e' THEN ARRAY(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) END AS enum_labels
         FROM pg_attribute a
         JOIN pg_type t ON t.oid = a.atttypid
         LEFT JOIN pg_type bt ON t.typtype = 'd' AND bt.oid = t.typbasetype
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = ANY(${oidList}) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attrelid, a.attnum`
    ),
    sb.query<{
      table_oid: number;
      name: string;
      type: string;
      validated: boolean;
      def: string;
      columns: string[];
      ref_table: string | null;
      ref_columns: string[];
    }>(
      `SELECT con.conrelid::int AS table_oid, con.conname::text AS name, con.contype::text AS type,
              con.convalidated AS validated, pg_get_constraintdef(con.oid) AS def,
              ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o) AS columns,
              CASE WHEN con.confrelid <> 0 THEN con.confrelid::regclass::text END AS ref_table,
              ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.o) AS ref_columns
         FROM pg_constraint con
        WHERE con.conrelid = ANY(${oidList})
        ORDER BY con.conrelid, con.conname`
    ),
    sb.query<{
      table_oid: number;
      name: string;
      def: string;
      unique: boolean;
      primary: boolean;
      valid: boolean;
      method: string;
      nkey: number;
      cols: string[];
      predicate: string | null;
      constraint_name: string | null;
      size_bytes: number;
    }>(
      `SELECT i.indrelid::int AS table_oid, ic.relname::text AS name, pg_get_indexdef(i.indexrelid) AS def,
              i.indisunique AS unique, i.indisprimary AS primary, i.indisvalid AS valid, am.amname::text AS method,
              i.indnkeyatts::int AS nkey,
              ARRAY(SELECT coalesce(a.attname::text, pg_get_indexdef(i.indexrelid, k.o::int, true))
                      FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o)
                      LEFT JOIN pg_attribute a ON k.n > 0 AND a.attrelid = i.indrelid AND a.attnum = k.n
                     ORDER BY k.o) AS cols,
              pg_get_expr(i.indpred, i.indrelid) AS predicate,
              (SELECT c.conname::text FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p','u','x') LIMIT 1) AS constraint_name,
              pg_relation_size(i.indexrelid)::float8 AS size_bytes
         FROM pg_index i
         JOIN pg_class ic ON ic.oid = i.indexrelid
         JOIN pg_am am ON am.oid = ic.relam
        WHERE i.indrelid = ANY(${oidList})
        ORDER BY i.indrelid, ic.relname`
    ),
    sb.query<{ table_oid: number; name: string }>(
      `SELECT tgrelid::int AS table_oid, tgname::text AS name FROM pg_trigger
        WHERE NOT tgisinternal AND tgrelid = ANY(${oidList}) ORDER BY tgrelid, tgname`
    ),
    sb.query<{ name: string; labels: string[] }>(
      `SELECT t.typname::text AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE ${USER_NS} GROUP BY t.typname ORDER BY t.typname`
    ),
    sb.query<{ sig: string }>(
      `SELECT p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE ${USER_NS} ORDER BY 1`
    ),
    sb.query<{ name: string; def: string }>(
      `SELECT c.relname::text AS name, pg_get_viewdef(c.oid) AS def
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND ${USER_NS} ORDER BY 1`
    ),
  ]);

  const tables: TableInfo[] = tablesRes.rows.map((t) => ({
    oid: t.oid,
    schema: t.schema,
    name: t.name,
    qualified: qualify(t.schema, t.name),
    relfilenode: t.relfilenode,
    sizeBytes: Number(t.size_bytes) || 0,
    columns: [],
    constraints: [],
    indexes: [],
    triggers: [],
  }));
  const byOid = new Map(tables.map((t) => [t.oid, t]));

  for (const c of cols.rows) {
    const t = byOid.get(c.table_oid);
    if (!t) continue;
    const typmod = Number(c.typmod);
    const isVarlen = ["varchar", "bpchar"].includes(c.base_type);
    const isNumeric = c.base_type === "numeric";
    t.columns.push({
      num: c.num,
      name: c.name,
      type: c.type,
      baseType: c.base_type,
      category: c.category,
      notNull: c.not_null,
      defaultExpr: c.default_expr,
      identity: c.identity ?? "",
      generated: c.generated ?? "",
      maxLength: isVarlen && typmod > 4 ? typmod - 4 : null,
      numericScale: isNumeric && typmod > 4 ? (typmod - 4) & 0xffff : null,
      enumLabels: c.enum_labels ?? undefined,
    });
  }
  for (const c of cons.rows) {
    const t = byOid.get(c.table_oid);
    if (!t) continue;
    t.constraints.push({
      name: c.name,
      type: c.type,
      def: c.def,
      validated: c.validated,
      columns: c.columns ?? [],
      refTable: c.ref_table ?? undefined,
      refColumns: c.ref_columns?.length ? c.ref_columns : undefined,
    });
  }
  for (const i of idx.rows) {
    const t = byOid.get(i.table_oid);
    if (!t) continue;
    const all = i.cols ?? [];
    t.indexes.push({
      name: i.name,
      def: i.def,
      unique: i.unique,
      primary: i.primary,
      valid: i.valid,
      method: i.method,
      columns: all.slice(0, i.nkey),
      include: all.slice(i.nkey),
      predicate: i.predicate,
      constraint: i.constraint_name,
      sizeBytes: Number(i.size_bytes) || 0,
    });
  }
  for (const tr of trg.rows) byOid.get(tr.table_oid)?.triggers.push(tr.name);

  return {
    tables,
    enums: Object.fromEntries(enums.rows.map((e) => [e.name, e.labels])),
    functions: funcs.rows.map((f) => f.sig),
    views: views.rows,
  };
}

export function findTable(cat: CatalogSnapshot, name: string): TableInfo | undefined {
  const bare = name.replace(/"/g, "");
  const short = bare.includes(".") ? bare.split(".").pop()! : bare;
  return (
    cat.tables.find((t) => t.qualified === name || t.name === bare) ??
    cat.tables.find((t) => `${t.schema}.${t.name}` === bare) ??
    cat.tables.find((t) => t.name === short)
  );
}

export function findColumn(t: TableInfo | undefined, column: string): ColumnInfo | undefined {
  return t?.columns.find((c) => c.name === column);
}

/** Canonical description of the schema; identical catalogs produce identical fingerprints. */
export function canonicalSchema(cat: CatalogSnapshot) {
  const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
  return {
    tables: [...cat.tables].sort(byName).map((t) => ({
      name: t.qualified,
      columns: [...t.columns]
        .sort(byName)
        .map((c) => [c.name, c.type, c.notNull, c.defaultExpr ?? null, c.identity, c.generated]),
      // NOT NULL constraints (PG18+) are covered by the column's notNull flag; their names follow column renames inconsistently.
      constraints: t.constraints
        .filter((c) => c.type !== "n")
        .sort(byName)
        .map((c) => [c.name, c.type, c.def, c.validated]),
      indexes: [...t.indexes].sort(byName).map((i) => [i.name, i.def, i.valid]),
      triggers: [...t.triggers].sort(),
    })),
    enums: cat.enums,
    functions: [...cat.functions].sort(),
    views: [...cat.views].sort(byName).map((v) => [v.name, v.def]),
  };
}

export function schemaFingerprint(cat: CatalogSnapshot): string {
  return createHash("sha256").update(JSON.stringify(canonicalSchema(cat))).digest("hex");
}

/** Relation file nodes of every table; a change between two snapshots proves a table rewrite. */
export async function relfilenodes(sb: Sandbox): Promise<Map<string, string>> {
  const res = await sb.query<{ name: string; node: string }>(
    `SELECT CASE WHEN n.nspname = 'public' THEN c.relname::text ELSE n.nspname || '.' || c.relname END AS name,
            c.relfilenode::text AS node
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'm') AND ${USER_NS}`
  );
  return new Map(res.rows.map((r) => [r.name, r.node]));
}

export interface TableFingerprint {
  rows: number;
  hash: string;
  columns: string[];
}

/**
 * Order-independent fingerprint of a table's contents over the given columns
 * (sorted by name so column order changes do not matter).
 */
export async function tableFingerprint(sb: Sandbox, table: TableInfo, columns: string[]): Promise<TableFingerprint> {
  const sorted = [...new Set(columns)].sort();
  if (!sorted.length) {
    const r = await sb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table.qualified}`);
    return { rows: r.rows[0]?.n ?? 0, hash: "empty", columns: [] };
  }
  const rowExpr = `ROW(${sorted.map(quoteIdent).join(", ")})::text`;
  const res = await sb.query<{ n: number; h1: string; h2: string }>(
    `SELECT count(*)::int AS n,
            coalesce(sum(hashtextextended(${rowExpr}, 0)), 0)::text AS h1,
            coalesce(sum(hashtextextended(${rowExpr}, 7)), 0)::text AS h2
       FROM ${table.qualified}`,
    [],
    { timeoutMs: 30_000 }
  );
  const r = res.rows[0];
  return { rows: r?.n ?? 0, hash: `${r?.h1 ?? 0}:${r?.h2 ?? 0}`, columns: sorted };
}

export async function rowCounts(sb: Sandbox, cat: CatalogSnapshot): Promise<Record<string, number>> {
  if (!cat.tables.length) return {};
  const sql = cat.tables
    .map((t) => `SELECT ${`'${t.name.replace(/'/g, "''")}'`}::text AS name, count(*)::int AS n FROM ${t.qualified}`)
    .join(" UNION ALL ");
  const res = await sb.query<{ name: string; n: number }>(sql, [], { timeoutMs: 30_000 });
  return Object.fromEntries(res.rows.map((r) => [r.name, r.n]));
}

/* ------------------------------------------------------------------------------------------ */
/* Schema diff                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export type SchemaChange =
  | { kind: "table_added"; table: string }
  | { kind: "table_dropped"; table: string }
  | { kind: "column_added"; table: string; column: string; type: string; notNull: boolean; defaultExpr: string | null }
  | { kind: "column_dropped"; table: string; column: string; type: string }
  | { kind: "column_type"; table: string; column: string; from: string; to: string }
  | { kind: "column_not_null"; table: string; column: string; notNull: boolean }
  | { kind: "column_default"; table: string; column: string; from: string | null; to: string | null }
  | { kind: "constraint_added"; table: string; name: string; type: string; def: string; validated: boolean }
  | { kind: "constraint_dropped"; table: string; name: string; type: string; def: string }
  | { kind: "constraint_validated"; table: string; name: string }
  | { kind: "index_added"; table: string; index: IndexInfo }
  | { kind: "index_dropped"; table: string; index: IndexInfo }
  | { kind: "trigger_added"; table: string; name: string }
  | { kind: "trigger_dropped"; table: string; name: string }
  | { kind: "enum_changed"; name: string; from: string[]; to: string[] }
  | { kind: "function_added"; name: string }
  | { kind: "function_dropped"; name: string }
  | { kind: "view_changed"; name: string };

/** Index identity independent of its name: table, method, uniqueness, keys, INCLUDE and predicate. */
export function indexShape(table: string, idx: IndexInfo): string {
  const body = idx.def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON (ONLY )?\S+ /i, "");
  return `${table}|${idx.unique ? "u" : ""}|${body}`;
}

export function diffCatalogs(before: CatalogSnapshot, after: CatalogSnapshot): SchemaChange[] {
  const out: SchemaChange[] = [];
  const bTables = new Map(before.tables.map((t) => [t.qualified, t]));
  const aTables = new Map(after.tables.map((t) => [t.qualified, t]));

  for (const [name, at] of aTables) {
    const bt = bTables.get(name);
    if (!bt) {
      out.push({ kind: "table_added", table: name });
      continue;
    }
    const bCols = new Map(bt.columns.map((c) => [c.name, c]));
    const aCols = new Map(at.columns.map((c) => [c.name, c]));
    for (const [cn, ac] of aCols) {
      const bc = bCols.get(cn);
      if (!bc) {
        out.push({ kind: "column_added", table: name, column: cn, type: ac.type, notNull: ac.notNull, defaultExpr: ac.defaultExpr });
        continue;
      }
      if (bc.type !== ac.type) out.push({ kind: "column_type", table: name, column: cn, from: bc.type, to: ac.type });
      if (bc.notNull !== ac.notNull) out.push({ kind: "column_not_null", table: name, column: cn, notNull: ac.notNull });
      if ((bc.defaultExpr ?? null) !== (ac.defaultExpr ?? null)) {
        out.push({ kind: "column_default", table: name, column: cn, from: bc.defaultExpr, to: ac.defaultExpr });
      }
    }
    for (const [cn, bc] of bCols) {
      if (!aCols.has(cn)) out.push({ kind: "column_dropped", table: name, column: cn, type: bc.type });
    }

    const bCons = new Map(bt.constraints.filter((c) => c.type !== "n").map((c) => [c.name, c]));
    const aCons = new Map(at.constraints.filter((c) => c.type !== "n").map((c) => [c.name, c]));
    for (const [cn, ac] of aCons) {
      const bc = bCons.get(cn);
      if (!bc || bc.def !== ac.def || bc.type !== ac.type) {
        if (bc) out.push({ kind: "constraint_dropped", table: name, name: cn, type: bc.type, def: bc.def });
        out.push({ kind: "constraint_added", table: name, name: cn, type: ac.type, def: ac.def, validated: ac.validated });
      } else if (!bc.validated && ac.validated) {
        out.push({ kind: "constraint_validated", table: name, name: cn });
      }
    }
    for (const [cn, bc] of bCons) {
      if (!aCons.has(cn)) out.push({ kind: "constraint_dropped", table: name, name: cn, type: bc.type, def: bc.def });
    }

    const bIdx = new Map(bt.indexes.map((i) => [i.name, i]));
    const aIdx = new Map(at.indexes.map((i) => [i.name, i]));
    for (const [iname, ai] of aIdx) {
      const bi = bIdx.get(iname);
      if (!bi || bi.def !== ai.def) {
        if (bi) out.push({ kind: "index_dropped", table: name, index: bi });
        out.push({ kind: "index_added", table: name, index: ai });
      }
    }
    for (const [iname, bi] of bIdx) {
      if (!aIdx.has(iname)) out.push({ kind: "index_dropped", table: name, index: bi });
    }

    const bTr = new Set(bt.triggers);
    const aTr = new Set(at.triggers);
    for (const tr of aTr) if (!bTr.has(tr)) out.push({ kind: "trigger_added", table: name, name: tr });
    for (const tr of bTr) if (!aTr.has(tr)) out.push({ kind: "trigger_dropped", table: name, name: tr });
  }
  for (const name of bTables.keys()) {
    if (!aTables.has(name)) out.push({ kind: "table_dropped", table: name });
  }

  for (const [en, labels] of Object.entries(after.enums)) {
    const prev = before.enums[en] ?? [];
    if (JSON.stringify(prev) !== JSON.stringify(labels)) out.push({ kind: "enum_changed", name: en, from: prev, to: labels });
  }
  const bF = new Set(before.functions);
  const aF = new Set(after.functions);
  for (const f of aF) if (!bF.has(f)) out.push({ kind: "function_added", name: f });
  for (const f of bF) if (!aF.has(f)) out.push({ kind: "function_dropped", name: f });
  const bV = new Map(before.views.map((v) => [v.name, v.def]));
  for (const v of after.views) if (bV.get(v.name) !== v.def) out.push({ kind: "view_changed", name: v.name });
  return out;
}

export function describeChange(c: SchemaChange): string {
  switch (c.kind) {
    case "table_added":
      return `table ${c.table} added`;
    case "table_dropped":
      return `table ${c.table} dropped`;
    case "column_added":
      return `column ${c.table}.${c.column} ${c.type}${c.notNull ? " NOT NULL" : ""}${c.defaultExpr ? ` DEFAULT ${c.defaultExpr}` : ""} added`;
    case "column_dropped":
      return `column ${c.table}.${c.column} dropped`;
    case "column_type":
      return `column ${c.table}.${c.column} type ${c.from} → ${c.to}`;
    case "column_not_null":
      return `column ${c.table}.${c.column} ${c.notNull ? "SET NOT NULL" : "DROP NOT NULL"}`;
    case "column_default":
      return `column ${c.table}.${c.column} default ${c.from ?? "none"} → ${c.to ?? "none"}`;
    case "constraint_added":
      return `constraint ${c.name} on ${c.table} added (${c.def}${c.validated ? "" : ", NOT VALID"})`;
    case "constraint_dropped":
      return `constraint ${c.name} on ${c.table} dropped`;
    case "constraint_validated":
      return `constraint ${c.name} on ${c.table} validated`;
    case "index_added":
      return `index ${c.index.name} added (${c.index.def})`;
    case "index_dropped":
      return `index ${c.index.name} dropped`;
    case "trigger_added":
      return `trigger ${c.name} on ${c.table} added`;
    case "trigger_dropped":
      return `trigger ${c.name} on ${c.table} dropped`;
    case "enum_changed":
      return `enum ${c.name} labels changed`;
    case "function_added":
      return `function ${c.name} added`;
    case "function_dropped":
      return `function ${c.name} dropped`;
    case "view_changed":
      return `view ${c.name} changed`;
  }
}
