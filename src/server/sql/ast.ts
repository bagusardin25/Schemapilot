import type { PgNode } from "./parser";

/** Depth-first walk over a libpg_query AST. The visitor gets every object node with its type key. */
export function walk(node: PgNode, visit: (type: string, value: PgNode, parentType: string | null) => void | false) {
  const stack: { n: PgNode; parent: string | null }[] = [{ n: node, parent: null }];
  while (stack.length) {
    const { n, parent } = stack.pop()!;
    if (Array.isArray(n)) {
      for (let i = n.length - 1; i >= 0; i--) stack.push({ n: n[i], parent });
      continue;
    }
    if (!n || typeof n !== "object") continue;
    for (const [key, value] of Object.entries(n)) {
      if (value && typeof value === "object") {
        // Node wrappers look like { SelectStmt: {...} } — their key starts with an upper-case letter.
        if (/^[A-Z]/.test(key) && !Array.isArray(value)) {
          const r = visit(key, value, parent);
          if (r === false) continue;
          stack.push({ n: value, parent: key });
        } else {
          stack.push({ n: value, parent });
        }
      }
    }
  }
}

export function stringValue(n: PgNode): string | undefined {
  if (!n) return undefined;
  if (typeof n === "string") return n;
  return n.String?.sval ?? n.sval;
}

/** Names in a qualified-name list ([{String:{sval}}...]). */
export function nameList(list: PgNode[] | undefined): string[] {
  return (list ?? []).map((x) => stringValue(x) ?? "").filter(Boolean);
}

export function lastName(list: PgNode[] | undefined): string {
  const names = nameList(list);
  return names[names.length - 1] ?? "";
}

/** ColumnRef → { table?, column } (column "*" for star refs). */
export function columnRef(ref: PgNode): { table?: string; column: string } | null {
  const fields: PgNode[] = ref?.fields ?? [];
  const parts = fields.map((f) => (f.A_Star ? "*" : stringValue(f) ?? ""));
  if (!parts.length) return null;
  if (parts.length === 1) return { column: parts[0] };
  return { table: parts[parts.length - 2], column: parts[parts.length - 1] };
}

export type ConstValue =
  | { kind: "int"; value: number }
  | { kind: "float"; value: string }
  | { kind: "string"; value: string }
  | { kind: "bool"; value: boolean }
  | { kind: "null" };

/** A_Const → literal value (protobuf omits zero values, so `ival: {}` means 0). */
export function constValue(c: PgNode): ConstValue | null {
  if (!c) return null;
  if (c.isnull) return { kind: "null" };
  if (c.ival !== undefined) return { kind: "int", value: Number(c.ival?.ival ?? 0) };
  if (c.fval !== undefined) return { kind: "float", value: String(c.fval?.fval ?? "0") };
  if (c.sval !== undefined) return { kind: "string", value: String(c.sval?.sval ?? "") };
  if (c.boolval !== undefined) return { kind: "bool", value: Boolean(c.boolval?.boolval) };
  return null;
}

/** Literal value of an expression if it is a constant, a typed constant or a negated number. */
export function literalOf(expr: PgNode): ConstValue | null {
  if (!expr) return null;
  if (expr.A_Const) return constValue(expr.A_Const);
  if (expr.TypeCast?.arg?.A_Const) return constValue(expr.TypeCast.arg.A_Const);
  if (expr.A_Expr?.kind === "AEXPR_OP" && !expr.A_Expr.lexpr && expr.A_Expr.rexpr?.A_Const) {
    const op = lastName(expr.A_Expr.name);
    const v = constValue(expr.A_Expr.rexpr.A_Const);
    if (op === "-" && v?.kind === "int") return { kind: "int", value: -v.value };
  }
  return null;
}

export function literalToSql(v: ConstValue): string {
  switch (v.kind) {
    case "int":
      return String(v.value);
    case "float":
      return v.value;
    case "string":
      return `'${v.value.replace(/'/g, "''")}'`;
    case "bool":
      return v.value ? "TRUE" : "FALSE";
    case "null":
      return "NULL";
  }
}

/** Relation names referenced anywhere in the node (FROM, JOIN, subqueries, DML targets). */
export function relationNames(node: PgNode): string[] {
  const names = new Set<string>();
  walk(node, (type, value) => {
    if (type === "RangeVar" && value.relname) names.add(value.relname);
  });
  return [...names];
}

export function funcName(fc: PgNode): string {
  return lastName(fc?.funcname).toLowerCase();
}

/** Whether the expression reads the clock (now(), CURRENT_DATE, ...). */
export function isTimeDependent(node: PgNode): boolean {
  let found = false;
  walk(node, (type, value) => {
    if (found) return false;
    if (type === "SQLValueFunction") found = true;
    if (type === "FuncCall") {
      const fn = funcName(value);
      if (["now", "clock_timestamp", "statement_timestamp", "transaction_timestamp", "timeofday"].includes(fn)) {
        found = true;
      }
    }
  });
  return found;
}

/** Type name of a TypeName node, e.g. "numeric(18,2)", "timestamptz". */
export function typeNameToSql(tn: PgNode): string {
  const names = nameList(tn?.names).filter((n) => n !== "pg_catalog");
  let base = names.join(".") || "unknown";
  const mods: string[] = (tn?.typmods ?? [])
    .map((m: PgNode) => {
      const v = m.A_Const ? constValue(m.A_Const) : null;
      return v && v.kind !== "null" ? String((v as { value: unknown }).value) : "";
    })
    .filter(Boolean);
  const aliases: Record<string, string> = {
    int4: "integer",
    int8: "bigint",
    int2: "smallint",
    float8: "double precision",
    float4: "real",
    bool: "boolean",
    timestamptz: "timestamp with time zone",
    timestamp: "timestamp without time zone",
    varchar: "character varying",
    bpchar: "character",
  };
  base = aliases[base] ?? base;
  const arr = tn?.arrayBounds?.length ? "[]" : "";
  return mods.length ? `${base}(${mods.join(",")})${arr}` : `${base}${arr}`;
}

const RESERVED = new Set(
  (
    "all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate column " +
    "concurrently constraint create cross current_catalog current_date current_role current_schema current_time " +
    "current_timestamp current_user default deferrable desc distinct do else end except false fetch for foreign " +
    "freeze from full grant group having ilike in initially inner intersect into is isnull join lateral leading left " +
    "like limit localtime localtimestamp natural not notnull null offset on only or order outer overlaps placing " +
    "primary references returning right select session_user similar some symmetric system_user table tablesample " +
    "then to trailing true union unique user using variadic verbose when where window with"
  ).split(" ")
);

export function quoteIdent(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`;
}
