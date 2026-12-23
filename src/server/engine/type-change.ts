import { columnRef, funcName, lastName, literalOf, literalToSql, quoteIdent, typeNameToSql } from "../sql/ast";
import type { PgNode } from "../sql/parser";

/**
 * SQL building blocks for a column type change done as a shadow-column swap: the check that no
 * value would be cut, and the part of the rollback that recovers what the application wrote
 * after the cutover, when only the new column was being filled.
 */

export function castTo(expr: string, type: string): string {
  return /^[\w".]+$/.test(expr) ? `${expr}::${type}` : `(${expr})::${type}`;
}

const NUMERIC = /^(smallint|integer|bigint|numeric|real|double precision)\b/;
const TEMPORAL = /^(date|time|timestamp|interval)\b/;
const hasZone = (type: string) => /with time zone/.test(type);

/** A cast whose result depends on session settings (TimeZone, DateStyle): it may not reproduce in another session. */
function sessionDependent(from: string, to: string): boolean {
  const a = TEMPORAL.test(from);
  const b = TEMPORAL.test(to);
  return (a || b) && !(a && b && hasZone(from) === hasZone(to));
}

interface Typed {
  sql: string;
  type: string;
}

const typed = (v: Typed, type: string): Typed => (v.type === type ? v : { sql: castTo(v.sql, type), type });

/**
 * Inverts a USING expression made of casts, arithmetic with one constant, AT TIME ZONE and
 * NULLIF. Null when it holds anything else: a guess would write wrong data into the old column.
 */
function invert(n: PgNode, column: string, oldType: string): { type: string; undo: (v: Typed) => Typed } | null {
  if (n?.ColumnRef) return columnRef(n.ColumnRef)?.column === column ? { type: oldType, undo: (v) => v } : null;

  if (n?.TypeCast) {
    const inner = invert(n.TypeCast.arg, column, oldType);
    const type = typeNameToSql(n.TypeCast.typeName);
    if (!inner || sessionDependent(inner.type, type)) return null;
    return { type, undo: (v) => inner.undo(typed(v, inner.type)) };
  }

  if (n?.A_Expr?.kind === "AEXPR_NULLIF") return literalOf(n.A_Expr.rexpr) ? invert(n.A_Expr.lexpr, column, oldType) : null;

  if (n?.A_Expr?.kind === "AEXPR_OP") {
    const op = lastName(n.A_Expr.name);
    const right = literalOf(n.A_Expr.rexpr);
    const left = literalOf(n.A_Expr.lexpr);
    // constant op x can only be undone the same way for + and *.
    const k = right ?? (op === "+" || op === "*" ? left : null);
    const back = { "*": "/", "/": "*", "+": "-", "-": "+" }[op];
    if (!k || !back || (k.kind !== "int" && k.kind !== "float") || (Number(k.value) === 0 && /[*/]/.test(op))) return null;
    const inner = invert(right ? n.A_Expr.lexpr : n.A_Expr.rexpr, column, oldType);
    if (!inner || !NUMERIC.test(inner.type)) return null;
    const constant = Number(k.value) < 0 ? `(${literalToSql(k)})` : literalToSql(k);
    // numeric, so that undoing a multiplication is not an integer division
    return { type: "numeric", undo: (v) => inner.undo(typed({ sql: `${typed(v, "numeric").sql} ${back} ${constant}`, type: "numeric" }, inner.type)) };
  }

  if (n?.FuncCall && funcName(n.FuncCall) === "timezone" && n.FuncCall.args?.length === 2) {
    const zone = literalOf(n.FuncCall.args[0]);
    const inner = invert(n.FuncCall.args[1], column, oldType);
    if (zone?.kind !== "string" || !inner || !/^timestamp\b/.test(inner.type)) return null;
    const type = hasZone(inner.type) ? "timestamp without time zone" : "timestamp with time zone";
    return { type, undo: (v) => inner.undo(typed({ sql: `${v.sql} AT TIME ZONE ${literalToSql(zone)}`, type: hasZone(type) ? "timestamp without time zone" : "timestamp with time zone" }, inner.type)) };
  }
  return null;
}

/** SQL that turns a value of the new type back into the old type, or null when no reverse is known. */
export function reverseConversion(using: PgNode | null | undefined, column: string, oldType: string, newType: string): ((value: string) => string) | null {
  const step = using ? invert(using, column, oldType) : { type: oldType, undo: (v: Typed) => v };
  if (!step || sessionDependent(step.type, newType)) return null;
  return (value) => typed(step.undo(typed({ sql: value, type: newType }, step.type)), oldType).sql;
}

const text = (s: string) => s.replace(/'/g, "''").replace(/%/g, "%%");

/**
 * Stops the migration before its first change when a value does not fit the shorter type.
 * `ALTER COLUMN ... TYPE varchar(n)` fails on such a row; trailing spaces are the one thing
 * PostgreSQL drops without an error.
 */
export function lengthPrecheck(table: { name: string; qualified: string }, column: string, newType: string): string | null {
  const m = /^(?:character varying|character)\((\d+)\)$/.exec(newType);
  const max = m ? Number(m[1]) : newType === "character" ? 1 : null;
  if (max === null) return null;
  return [
    `DO $$`,
    `DECLARE`,
    `  n bigint;`,
    `BEGIN`,
    `  SELECT count(*) INTO n FROM ${table.qualified} WHERE char_length(rtrim(${quoteIdent(column)}::text, ' ')) > ${max};`,
    `  IF n > 0 THEN`,
    `    RAISE EXCEPTION '${text(`${table.name}.${column}`)}: % row(s) are longer than ${max} characters. Shorten them or keep the wider type; nothing has been changed.', n;`,
    `  END IF;`,
    `END $$`,
  ].join("\n");
}

export interface CutoverRecovery {
  /** Runs first in the rollback, before anything is dropped. */
  prepare: string[];
  /** CHECK condition that holds once `prepare` succeeded; it covers the gap until the swap back. */
  guard: string;
  /** Removes what `prepare` installed, inside the swap-back transaction. */
  cleanup: string[];
}

/**
 * After the cutover only the new column is written, so the old one misses every later INSERT
 * and UPDATE. The rollback first syncs those rows back, and stops with the table still working
 * when one of them has no equivalent in the old type.
 */
export async function cutoverRecovery(input: {
  table: { name: string; qualified: string };
  column: string;
  legacy: string;
  oldType: string;
  newType: string;
  notNull: boolean;
  /** The migration's own conversion, applied to the given column reference. */
  forward: (ref: string) => Promise<string>;
  /** See `reverseConversion`. */
  reverse: ((value: string) => string) | null;
  fn: string;
  trigger: string;
  backfill: (setSql: string, whereSql: string) => string;
}): Promise<CutoverRecovery> {
  const { table, oldType, newType, notNull, reverse } = input;
  const col = quoteIdent(input.column);
  const old = quoteIdent(input.legacy);
  const fn = quoteIdent(input.fn);
  const trigger = quoteIdent(input.trigger);
  // Types without an equality operator, or whose equality ignores part of the value.
  const asText = /^(json|xml|citext|point|line|lseg|box|path|polygon|circle)$/.test(newType) ? "::text" : "";
  const compare = async (oldRef: string, op: string, newRef: string) =>
    `${castTo(await input.forward(oldRef), newType)}${asText} ${op} ${newRef}${asText}`;
  const outOfSync = `${await compare(old, "IS DISTINCT FROM", col)}${notNull ? ` OR ${old} IS NULL` : ""}`;

  // Never raises: an application write must not fail because a rollback is being prepared.
  const body = reverse
    ? [
        `BEGIN`,
        `  BEGIN`,
        `    NEW.${old} := ${reverse(`NEW.${col}`)};`,
        `    IF ${await compare(`NEW.${old}`, "IS DISTINCT FROM", `NEW.${col}`)} THEN`,
        `      NEW.${old} := NULL;`,
        `    END IF;`,
        `  EXCEPTION WHEN OTHERS THEN`,
        `    NEW.${old} := NULL;`,
        `  END;`,
        `  RETURN NEW;`,
        `END`,
      ]
    : [`BEGIN`, `  NEW.${old} := NULL;`, `  RETURN NEW;`, `END`];

  const name = text(`${table.name}.${input.column}`);
  // A time-zone conversion read back under other session settings looks like a changed row.
  const session = TEMPORAL.test(oldType) || TEMPORAL.test(newType) ? " If nothing was written, run it with the TimeZone and DateStyle the migration ran with." : "";
  const problem = reverse
    ? `${name}: % row(s) written after the cutover cannot be converted back to ${text(oldType)} without losing data (for example %).`
    : `${name}: % row(s) written after the cutover have no original value (for example %), and the conversion has no known reverse. Fill ${text(input.legacy)} for them, then run the rollback again.${session}`;

  return {
    prepare: [
      `-- Sync back what was written to ${table.name}.${input.column} after the cutover. If a row cannot be converted, the script stops here and the table keeps working on the new type\nSET lock_timeout = '2s'`,
      `CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$\n${body.join("\n")}\n$$`,
      `CREATE OR REPLACE TRIGGER ${trigger} BEFORE INSERT OR UPDATE OF ${col} ON ${table.qualified} FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
      `RESET lock_timeout`,
      // Assigning the column to itself fires the trigger above, so the conversion lives in one place.
      ...(reverse ? [input.backfill(`${col} = ${col}`, outOfSync)] : []),
      [
        `DO $$`,
        `DECLARE`,
        `  n bigint;`,
        `  example text;`,
        `BEGIN`,
        `  SELECT count(*), min(${col}::text) INTO n, example FROM ${table.qualified} WHERE ${outOfSync};`,
        `  IF n > 0 THEN`,
        `    RAISE EXCEPTION '${problem}', n, example;`,
        `  END IF;`,
        `END $$`,
      ].join("\n"),
    ],
    guard: notNull ? `${old} IS NOT NULL` : await compare(old, "IS NOT DISTINCT FROM", col),
    cleanup: [`DROP TRIGGER ${trigger} ON ${table.qualified}`, `DROP FUNCTION ${fn}()`],
  };
}
