import { splitStatements, tokenize, type Token } from "../sql/parser";
import type { WorkloadQuery } from "../sql/workload";
import { findTable, type CatalogSnapshot } from "./introspect";

/**
 * Deterministic, provably-equivalent query rewrites. Today: day-granularity filters that wrap
 * a timestamp column in DATE()/::date (non-sargable, so no index can serve them) become plain
 * range predicates on the column itself:
 *
 *   DATE(c) >= D  ⇔  c >= D::date          DATE(c) >  D  ⇔  c >= D::date + 1
 *   DATE(c) <  D  ⇔  c <  D::date          DATE(c) <= D  ⇔  c <  D::date + 1
 *   DATE(c) =  D  ⇔  c >= D::date AND c < D::date + 1
 *
 * These hold for any session time zone because both sides convert through the same zone. The
 * rewrite only fires when D is day-aligned (CURRENT_DATE arithmetic with day/week/month/year
 * intervals, date literals, or an explicit ::date cast); anything else is left untouched.
 * Gate 2 still re-checks every rewritten query against the original on real data.
 */

export interface QueryRewrite {
  queryId: string;
  sql: string;
  changes: string[];
}

const CMP = new Set([">=", ">", "<=", "<", "="]);
const PRED_START_KW = new Set(["WHERE", "AND", "OR", "NOT", "ON", "HAVING", "WHEN"]);
const END_KW = new Set([
  "AND", "OR", "GROUP", "ORDER", "LIMIT", "HAVING", "OFFSET", "FETCH", "WINDOW", "UNION",
  "INTERSECT", "EXCEPT", "RETURNING", "FOR", "THEN", "WHEN", "ELSE", "END",
]);
const ALIGNED_UNIT = /^(day|days|d|week|weeks|w|mon|mons|month|months|y|yr|yrs|year|years)$/i;
const CLOCK_FN = new Set(["now", "transaction_timestamp", "statement_timestamp", "clock_timestamp", "localtimestamp", "current_timestamp"]);

type Kind = "date" | "aligned_ts" | "int" | "interval" | "other";

function lower(t: Token | undefined) {
  return t ? (t.text.startsWith('"') ? t.text.slice(1, -1) : t.text.toLowerCase()) : "";
}

function alignedInterval(lit: string): boolean {
  const body = lit.replace(/^'|'$/g, "").trim();
  const re = /(-?\d+)\s*([a-z]+)/gi;
  let m: RegExpExecArray | null;
  let any = false;
  let consumed = "";
  while ((m = re.exec(body))) {
    if (!ALIGNED_UNIT.test(m[2])) return false;
    any = true;
    consumed += m[0];
  }
  return any && consumed.replace(/\s+/g, "").length === body.replace(/\s+/g, "").length;
}

/**
 * Tiny recursive-descent typer over tokens [i, end): returns the index after the parsed
 * expression and the expression's alignment kind. Grammar (subset of SQL):
 *   expr := term (('+'|'-') term)*
 *   term := atom ('::' 'date')?
 *   atom := CURRENT_DATE | ICONST | INTERVAL 'n unit' | 'YYYY-MM-DD' | DATE 'YYYY-MM-DD'
 *         | clockfn() | CURRENT_TIMESTAMP | LOCALTIMESTAMP | '(' expr ')'
 */
function parseExpr(toks: Token[], i: number): { next: number; kind: Kind } | null {
  const first = parseTerm(toks, i);
  if (!first) return null;
  let { next, kind } = first;
  while (toks[next] && (toks[next].text === "+" || toks[next].text === "-")) {
    const op = toks[next].text;
    const rhs = parseTerm(toks, next + 1);
    if (!rhs) return null;
    if (kind === "date" && rhs.kind === "int") kind = "date";
    else if (kind === "date" && rhs.kind === "interval") kind = "aligned_ts";
    else if (kind === "aligned_ts" && rhs.kind === "interval") kind = "aligned_ts";
    else if (op === "+" && kind === "int" && rhs.kind === "date") kind = "date";
    else if (op === "+" && kind === "interval" && (rhs.kind === "date" || rhs.kind === "aligned_ts")) kind = "aligned_ts";
    else if (kind === "int" && rhs.kind === "int") kind = "int";
    else kind = "other";
    next = rhs.next;
  }
  return { next, kind };
}

function parseTerm(toks: Token[], i: number): { next: number; kind: Kind } | null {
  const atom = parseAtom(toks, i);
  if (!atom) return null;
  if (toks[atom.next]?.text === "::" && lower(toks[atom.next + 1]) === "date") {
    return { next: atom.next + 2, kind: atom.kind === "other" ? "other" : "date" };
  }
  return atom;
}

function parseAtom(toks: Token[], i: number): { next: number; kind: Kind } | null {
  const t = toks[i];
  if (!t) return null;
  if (t.keyword === "CURRENT_DATE") return { next: i + 1, kind: "date" };
  if (t.kind === "ICONST") return { next: i + 1, kind: "int" };
  if (t.keyword === "INTERVAL" && toks[i + 1]?.kind === "SCONST") {
    return { next: i + 2, kind: alignedInterval(toks[i + 1].text) ? "interval" : "other" };
  }
  if (t.kind === "SCONST" && /^'\d{4}-\d{2}-\d{2}'$/.test(t.text)) return { next: i + 1, kind: "date" };
  if (lower(t) === "date" && toks[i + 1]?.kind === "SCONST" && /^'\d{4}-\d{2}-\d{2}'$/.test(toks[i + 1].text)) {
    return { next: i + 2, kind: "date" };
  }
  if (t.keyword === "CURRENT_TIMESTAMP" || t.keyword === "LOCALTIMESTAMP") return { next: i + 1, kind: "other" };
  if (CLOCK_FN.has(lower(t)) && toks[i + 1]?.text === "(" && toks[i + 2]?.text === ")") return { next: i + 3, kind: "other" };
  if (t.text === "(") {
    const inner = parseExpr(toks, i + 1);
    if (!inner || toks[inner.next]?.text !== ")") return null;
    return { next: inner.next + 1, kind: inner.kind };
  }
  return null;
}

/** Column reference starting at token i: ident ('.' ident)*. */
function parseColumn(toks: Token[], i: number): { next: number; column: string } | null {
  if (toks[i]?.kind !== "IDENT") return null;
  let k = i;
  let column = lower(toks[k]);
  while (toks[k + 1]?.text === "." && toks[k + 2]?.kind === "IDENT") {
    k += 2;
    column = lower(toks[k]);
  }
  return { next: k + 1, column };
}

function isTemporalColumn(column: string, tables: string[], catalog: CatalogSnapshot): boolean {
  return tables.some((t) => {
    const info = findTable(catalog, t);
    const col = info?.columns.find((c) => c.name === column);
    return Boolean(col && col.category === "D" && ["timestamptz", "timestamp", "date"].includes(col.baseType));
  });
}

/** Rewrites non-sargable DATE(col)/col::date comparisons. Returns null when nothing changed. */
export async function sargableRewrite(q: WorkloadQuery, catalog: CatalogSnapshot): Promise<QueryRewrite | null> {
  if (q.type !== "READ" && q.kind !== "UpdateStmt" && q.kind !== "DeleteStmt") return null;
  const sql = q.sql;
  const toks = await tokenize(sql);
  const edits: { start: number; end: number; text: string; note: string }[] = [];

  for (let i = 0; i < toks.length; i++) {
    const prev = toks[i - 1];
    const startsPredicate = !prev || PRED_START_KW.has(prev.keyword) || prev.text === "(";
    if (!startsPredicate) continue;

    // Form A: DATE ( col ) op rhs     Form B: col :: date op rhs
    let colText = "";
    let column = "";
    let opIdx = -1;
    if (lower(toks[i]) === "date" && toks[i + 1]?.text === "(") {
      const col = parseColumn(toks, i + 2);
      if (!col || toks[col.next]?.text !== ")") continue;
      colText = sql.slice(toks[i + 2].start, toks[col.next - 1].end);
      column = col.column;
      opIdx = col.next + 1;
    } else {
      const col = parseColumn(toks, i);
      if (!col || toks[col.next]?.text !== "::" || lower(toks[col.next + 1]) !== "date") continue;
      colText = sql.slice(toks[i].start, toks[col.next - 1].end);
      column = col.column;
      opIdx = col.next + 2;
    }
    const op = toks[opIdx]?.text;
    if (!op || !CMP.has(op)) continue;
    const rhs = parseExpr(toks, opIdx + 1);
    if (!rhs || (rhs.kind !== "date" && rhs.kind !== "aligned_ts")) continue;
    const after = toks[rhs.next];
    const ends = !after || END_KW.has(after.keyword) || [")", ";", ","].includes(after.text);
    if (!ends) continue;
    if (!isTemporalColumn(column, q.tables, catalog)) continue;

    const rhsText = sql.slice(toks[opIdx + 1].start, toks[rhs.next - 1].end).trim();
    const d = `(${rhsText})::date`;
    const replacement =
      op === ">=" ? `${colText} >= ${d}`
      : op === ">" ? `${colText} >= ${d} + 1`
      : op === "<" ? `${colText} < ${d}`
      : op === "<=" ? `${colText} < ${d} + 1`
      : `(${colText} >= ${d} AND ${colText} < ${d} + 1)`;
    const original = sql.slice(toks[i].start, toks[rhs.next - 1].end);
    edits.push({
      start: toks[i].start,
      end: toks[rhs.next - 1].end,
      text: replacement,
      note: `${original.replace(/\s+/g, " ")} → ${replacement} (sargable range on ${column}; identical rows in every time zone)`,
    });
    i = rhs.next - 1;
  }

  if (!edits.length) return null;
  let out = sql;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  try {
    const parsed = await splitStatements(out, "Rewritten query");
    if (parsed.length !== 1) return null;
  } catch {
    return null;
  }
  return { queryId: q.id, sql: out, changes: edits.map((e) => e.note) };
}
