import type { Sandbox } from "../sandbox/client";

/** Tables, columns and constraints of the rebuilt project, read from PostgreSQL's own catalog. */

export interface ColumnInfo {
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
  /** Length limit of varchar(n) and char(n). */
  maxLength: number | null;
  enumLabels?: string[];
}

export interface ConstraintInfo {
  name: string;
  /** p primary, u unique, f foreign, c check, x exclusion, n not-null, t trigger */
  type: string;
  def: string;
  columns: string[];
  refTable?: string;
  refColumns?: string[];
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  constraints: ConstraintInfo[];
  /** Columns that are part of a unique index. */
  uniqueColumns: string[];
}

/** Every table of the public schema. */
export async function introspect(sb: Sandbox): Promise<TableInfo[]> {
  const tables = await sb.query<{ oid: number; name: string }>(
    `SELECT c.oid::int AS oid, c.relname::text AS name FROM pg_class c
      WHERE c.relkind IN ('r', 'p') AND c.relnamespace = 'public'::regnamespace ORDER BY c.relname`
  );
  const oids = `ARRAY[${tables.rows.map((r) => r.oid).join(",") || "0"}]::oid[]`;

  const [cols, cons, unique] = await Promise.all([
    sb.query<{ table_oid: number; name: string; type: string; base_type: string; category: string; not_null: boolean; default_expr: string | null; identity: string; generated: string; typmod: number; enum_labels: string[] | null }>(
      `SELECT a.attrelid::int AS table_oid, a.attname::text AS name,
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
        WHERE a.attrelid = ANY(${oids}) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attrelid, a.attnum`
    ),
    sb.query<{ table_oid: number; name: string; type: string; def: string; columns: string[]; ref_table: string | null; ref_columns: string[] }>(
      `SELECT con.conrelid::int AS table_oid, con.conname::text AS name, con.contype::text AS type, pg_get_constraintdef(con.oid) AS def,
              ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(n, o)
                      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.o) AS columns,
              CASE WHEN con.confrelid <> 0 THEN con.confrelid::regclass::text END AS ref_table,
              ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(n, o)
                      JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.o) AS ref_columns
         FROM pg_constraint con
        WHERE con.conrelid = ANY(${oids})
        ORDER BY con.conrelid, con.conname`
    ),
    sb.query<{ table_oid: number; name: string }>(
      `SELECT DISTINCT i.indrelid::int AS table_oid, a.attname::text AS name
         FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY k(n, o)
         JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n
        WHERE i.indisunique AND k.o <= i.indnkeyatts AND i.indrelid = ANY(${oids})`
    ),
  ]);

  return tables.rows.map(({ oid, name }) => ({
    name,
    columns: cols.rows
      .filter((c) => c.table_oid === oid)
      .map((c) => ({
        name: c.name,
        type: c.type,
        baseType: c.base_type,
        category: c.category,
        notNull: c.not_null,
        defaultExpr: c.default_expr,
        identity: c.identity ?? "",
        generated: c.generated ?? "",
        maxLength: ["varchar", "bpchar"].includes(c.base_type) && c.typmod > 4 ? c.typmod - 4 : null,
        enumLabels: c.enum_labels ?? undefined,
      })),
    constraints: cons.rows
      .filter((c) => c.table_oid === oid)
      .map((c) => ({ name: c.name, type: c.type, def: c.def, columns: c.columns ?? [], refTable: c.ref_table ?? undefined, refColumns: c.ref_columns?.length ? c.ref_columns : undefined })),
    uniqueColumns: unique.rows.filter((u) => u.table_oid === oid).map((u) => u.name),
  }));
}
