import { columnRef, funcName, isTimeDependent, lastName, literalOf, stringValue, type ConstValue } from "./ast";
import type { PgNode } from "./parser";

/**
 * Structural analysis of workload queries: which columns each query block filters, joins,
 * sorts and groups on, with literals and time windows. Drives both the seeder (value domains,
 * quiet windows) and the deterministic index advisor.
 */

export interface SchemaLookup {
  /** Column names of a table, or undefined if the table is unknown. */
  columns(table: string): string[] | undefined;
}

export interface ColRef {
  table: string;
  column: string;
}

export type PredKind = "eq" | "in" | "range" | "bool" | "null" | "notnull" | "neq" | "corr" | "join" | "nonsargable" | "other";

export interface Predicate {
  kind: PredKind;
  table: string;
  column: string;
  op: string;
  values: ConstValue[];
  /** Function or cast wrapping the column (nonsargable predicates). */
  fn?: string;
  /** The value side reads the clock (now(), CURRENT_DATE, ...). */
  timeRelative?: boolean;
  /** Seconds of the interval in `now() - interval 'N'` style windows. */
  intervalSec?: number;
  other?: ColRef;
  /** Top-level conjunct of WHERE (index-usable) as opposed to nested in OR/CASE. */
  topLevel: boolean;
  node: PgNode;
}

export interface QueryBlock {
  id: number;
  role: "main" | "scalar_subquery" | "exists" | "in_subquery" | "cte" | "union_arm" | "derived";
  depth: number;
  parent: QueryBlock | null;
  tables: { alias: string; table: string }[];
  predicates: Predicate[];
  orderBy: { table: string; column: string; desc: boolean }[];
  groupBy: ColRef[];
  aggregates: { fn: string; table?: string; column?: string }[];
  refs: Map<string, Set<string>>;
  limit: number | null;
  correlated: boolean;
  /** Columns compared against literal values (any context). */
  hasSelectStar: boolean;
}

export interface LiteralUse {
  table: string;
  column: string;
  value: ConstValue;
  context: "where" | "select" | "insert" | "set";
}

export interface JsonLiteralUse {
  table: string;
  column: string;
  key: string;
  value: ConstValue;
}

export interface QueryAnalysis {
  blocks: QueryBlock[];
  literals: LiteralUse[];
  jsonLiterals: JsonLiteralUse[];
  intervalsSec: number[];
  dmlTarget?: string;
  insertColumns?: string[];
}

const CMP_OPS = new Set(["=", "<", ">", "<=", ">=", "<>", "!="]);
const FLIP: Record<string, string> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=", "=": "=", "<>": "<>", "!=": "!=" };
const AGGS = new Set(["count", "sum", "avg", "min", "max", "array_agg", "string_agg", "bool_and", "bool_or", "jsonb_agg", "json_agg"]);

const UNIT_SEC: Record<string, number> = {
  s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
  m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
  h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
  d: 86400, day: 86400, days: 86400,
  w: 604800, week: 604800, weeks: 604800,
  mon: 2592000, mons: 2592000, month: 2592000, months: 2592000,
  y: 31536000, yr: 31536000, yrs: 31536000, year: 31536000, years: 31536000,
};

/** Seconds in an interval literal such as '7 days', '1 hour 30 minutes' or '2 weeks'. */
export function parseIntervalSeconds(text: string): number | null {
  const re = /(-?\d+(?:\.\d+)?)\s*([a-z]+)/gi;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const unit = UNIT_SEC[m[2].toLowerCase()];
    if (!unit) return null;
    total += Number(m[1]) * unit;
    matched = true;
  }
  return matched ? total : null;
}

function isIntervalCast(n: PgNode): string | null {
  const tc = n?.TypeCast;
  if (!tc) return null;
  const t = lastName(tc.typeName?.names).toLowerCase();
  if (t !== "interval") return null;
  const v = tc.arg?.A_Const ? literalOf({ A_Const: tc.arg.A_Const }) : null;
  return v && v.kind === "string" ? v.value : null;
}

/** All interval literal durations appearing anywhere in the node. */
function collectIntervals(node: PgNode, out: number[]) {
  const visit = (n: PgNode) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(visit);
    const iv = isIntervalCast(n);
    if (iv) {
      const s = parseIntervalSeconds(iv);
      if (s && s > 0) out.push(s);
    }
    for (const v of Object.values(n)) if (v && typeof v === "object") visit(v);
  };
  visit(node);
}

interface Scope {
  block: QueryBlock;
  outer: Scope | null;
}

export class WorkloadAnalyzer {
  private nextId = 1;
  constructor(private readonly schema: SchemaLookup) {}

  analyze(stmtKind: string, node: PgNode): QueryAnalysis {
    const result: QueryAnalysis = { blocks: [], literals: [], jsonLiterals: [], intervalsSec: [] };
    collectIntervals(node, result.intervalsSec);
    if (stmtKind === "SelectStmt") {
      this.selectBlock(node, "main", null, result);
    } else if (stmtKind === "InsertStmt") {
      const table = this.relName(node.relation);
      result.dmlTarget = table;
      const cols: string[] = (node.cols ?? []).map((c: PgNode) => c.ResTarget?.name).filter(Boolean);
      result.insertColumns = cols;
      const sel = node.selectStmt?.SelectStmt;
      if (sel?.valuesLists) {
        for (const row of sel.valuesLists) {
          const items: PgNode[] = row.List?.items ?? [];
          items.forEach((item, i) => {
            const v = literalOf(item);
            const col = cols[i];
            if (v && col && v.kind !== "null") result.literals.push({ table, column: col, value: v, context: "insert" });
            if (v?.kind === "string" && col && /^\s*\{/.test(v.value)) this.jsonFromLiteral(table, col, v.value, result);
          });
        }
      } else if (sel) {
        this.selectBlock(sel, "derived", null, result);
      }
    } else if (stmtKind === "UpdateStmt" || stmtKind === "DeleteStmt") {
      const table = this.relName(node.relation);
      result.dmlTarget = table;
      const block = this.newBlock("main", null, result);
      block.tables.push({ alias: node.relation?.alias?.aliasname ?? node.relation?.relname, table });
      const extra = stmtKind === "UpdateStmt" ? node.fromClause : node.usingClause;
      for (const f of extra ?? []) this.fromItem(f, block, null, result);
      const scope: Scope = { block, outer: null };
      if (stmtKind === "UpdateStmt") {
        for (const t of node.targetList ?? []) {
          const rt = t.ResTarget;
          if (!rt?.name) continue;
          this.addRef(block, table, rt.name);
          const v = literalOf(rt.val);
          if (v && v.kind !== "null") result.literals.push({ table, column: rt.name, value: v, context: "set" });
          this.scanExpr(rt.val, scope, result, "select");
        }
      }
      if (node.whereClause) this.whereClause(node.whereClause, scope, result);
    }
    return result;
  }

  private relName(rv: PgNode): string {
    if (!rv) return "";
    return rv.schemaname && rv.schemaname !== "public" ? `${rv.schemaname}.${rv.relname}` : rv.relname;
  }

  private newBlock(role: QueryBlock["role"], parent: QueryBlock | null, result: QueryAnalysis): QueryBlock {
    const b: QueryBlock = {
      id: this.nextId++,
      role,
      depth: parent ? parent.depth + 1 : 0,
      parent,
      tables: [],
      predicates: [],
      orderBy: [],
      groupBy: [],
      aggregates: [],
      refs: new Map(),
      limit: null,
      correlated: false,
      hasSelectStar: false,
    };
    result.blocks.push(b);
    return b;
  }

  private addRef(b: QueryBlock, table: string, column: string) {
    if (!b.refs.has(table)) b.refs.set(table, new Set());
    b.refs.get(table)!.add(column);
  }

  private selectBlock(sel: PgNode, role: QueryBlock["role"], outer: Scope | null, result: QueryAnalysis): QueryBlock | null {
    if (!sel) return null;
    if (sel.op && sel.op !== "SETOP_NONE") {
      this.selectBlock(sel.larg, "union_arm", outer, result);
      this.selectBlock(sel.rarg, "union_arm", outer, result);
      return null;
    }
    for (const cte of sel.withClause?.ctes ?? []) {
      const q = cte.CommonTableExpr?.ctequery?.SelectStmt;
      if (q) this.selectBlock(q, "cte", outer, result);
    }
    const block = this.newBlock(role, outer?.block ?? null, result);
    const scope: Scope = { block, outer };
    for (const f of sel.fromClause ?? []) this.fromItem(f, block, scope, result);

    for (const t of sel.targetList ?? []) {
      const val = t.ResTarget?.val;
      if (val?.ColumnRef?.fields?.some((f: PgNode) => f.A_Star)) {
        block.hasSelectStar = true;
        for (const tb of block.tables) for (const c of this.schema.columns(tb.table) ?? []) this.addRef(block, tb.table, c);
        continue;
      }
      this.scanExpr(val, scope, result, "select");
    }
    if (sel.whereClause) this.whereClause(sel.whereClause, scope, result);
    if (sel.havingClause) this.scanExpr(sel.havingClause, scope, result, "where");
    for (const g of sel.groupClause ?? []) {
      const r = g.ColumnRef ? this.resolve(g.ColumnRef, scope) : null;
      if (r && r.scope === scope) block.groupBy.push(r.ref);
      this.scanExpr(g, scope, result, "select");
    }
    for (const s of sel.sortClause ?? []) {
      const sb = s.SortBy;
      const r = sb?.node?.ColumnRef ? this.resolve(sb.node.ColumnRef, scope) : null;
      if (r && r.scope === scope) block.orderBy.push({ ...r.ref, desc: sb.sortby_dir === "SORTBY_DESC" });
      this.scanExpr(sb?.node, scope, result, "select");
    }
    const lim = literalOf(sel.limitCount);
    if (lim?.kind === "int") block.limit = lim.value;
    return block;
  }

  private fromItem(f: PgNode, block: QueryBlock, scope: Scope | null, result: QueryAnalysis) {
    if (f.RangeVar) {
      const table = this.relName(f.RangeVar);
      block.tables.push({ alias: f.RangeVar.alias?.aliasname ?? f.RangeVar.relname, table });
    } else if (f.JoinExpr) {
      this.fromItem(f.JoinExpr.larg, block, scope, result);
      this.fromItem(f.JoinExpr.rarg, block, scope, result);
      if (f.JoinExpr.quals && scope) this.whereClause(f.JoinExpr.quals, scope, result);
    } else if (f.RangeSubselect) {
      this.selectBlock(f.RangeSubselect.subquery?.SelectStmt, "derived", scope?.outer ?? null, result);
    }
  }

  /** Resolves a ColumnRef against the current scope chain (inner-most first). */
  private resolve(ref: PgNode, scope: Scope): { ref: ColRef; scope: Scope } | null {
    const cr = columnRef(ref);
    if (!cr || cr.column === "*") return null;
    for (let s: Scope | null = scope; s; s = s.outer) {
      if (cr.table) {
        const t = s.block.tables.find((x) => x.alias === cr.table || x.table === cr.table);
        if (t) return { ref: { table: t.table, column: cr.column }, scope: s };
      } else {
        const hits = s.block.tables.filter((x) => (this.schema.columns(x.table) ?? []).includes(cr.column));
        if (hits.length === 1) return { ref: { table: hits[0].table, column: cr.column }, scope: s };
        if (hits.length > 1) return null;
      }
    }
    return null;
  }

  private scanExpr(n: PgNode, scope: Scope, result: QueryAnalysis, context: "where" | "select") {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) {
      for (const x of n) this.scanExpr(x, scope, result, context);
      return;
    }
    for (const [k, raw] of Object.entries(n)) {
      if (!raw || typeof raw !== "object") continue;
      const v: PgNode = raw;
      if (k === "ColumnRef") {
        const r = this.resolve(v, scope);
        if (r) {
          this.addRef(r.scope.block, r.ref.table, r.ref.column);
          if (r.scope !== scope) scope.block.correlated = true;
        }
        continue;
      }
      if (k === "SubLink") {
        const role =
          v.subLinkType === "EXISTS_SUBLINK" ? "exists" : v.subLinkType === "ANY_SUBLINK" ? "in_subquery" : "scalar_subquery";
        if (v.testexpr) this.scanExpr(v.testexpr, scope, result, context);
        this.selectBlock(v.subselect?.SelectStmt, role, scope, result);
        continue;
      }
      if (k === "FuncCall") {
        const fn = funcName(v);
        if (AGGS.has(fn)) {
          const arg = v.args?.[0];
          const r = arg?.ColumnRef ? this.resolve(arg.ColumnRef, scope) : null;
          scope.block.aggregates.push({ fn, table: r?.ref.table, column: r?.ref.column });
        }
      }
      if (k === "A_Expr") this.literalsFromExpr(v, scope, result, context);
      this.scanExpr(v, scope, result, context);
    }
  }

  private literalsFromExpr(e: PgNode, scope: Scope, result: QueryAnalysis, context: "where" | "select") {
    const op = lastName(e.name);
    const sides: [PgNode, PgNode][] = [
      [e.lexpr, e.rexpr],
      [e.rexpr, e.lexpr],
    ];
    for (const [colSide, valSide] of sides) {
      // JSON path: payload ->> 'key' = 'value'
      if (colSide?.A_Expr && ["->>", "->"].includes(lastName(colSide.A_Expr.name)) && colSide.A_Expr.lexpr?.ColumnRef) {
        const r = this.resolve(colSide.A_Expr.lexpr.ColumnRef, scope);
        const key = literalOf(colSide.A_Expr.rexpr);
        const v = literalOf(valSide);
        if (r && key?.kind === "string" && v && v.kind !== "null") {
          result.jsonLiterals.push({ table: r.ref.table, column: r.ref.column, key: key.value, value: v });
        }
        continue;
      }
      const target = colSide?.ColumnRef ?? colSide?.TypeCast?.arg?.ColumnRef;
      if (!target) continue;
      const r = this.resolve(target, scope);
      if (!r) continue;
      const ctx = context === "where" ? "where" : "select";
      if (e.kind === "AEXPR_IN" && colSide === e.lexpr) {
        for (const item of valSide?.List?.items ?? []) {
          const v = literalOf(item);
          if (v && v.kind !== "null") result.literals.push({ table: r.ref.table, column: r.ref.column, value: v, context: ctx });
        }
      } else if (e.kind === "AEXPR_BETWEEN" && colSide === e.lexpr) {
        for (const item of valSide?.List?.items ?? []) {
          const v = literalOf(item);
          if (v && v.kind !== "null") result.literals.push({ table: r.ref.table, column: r.ref.column, value: v, context: ctx });
        }
      } else if (e.kind === "AEXPR_OP" && CMP_OPS.has(op)) {
        const v = literalOf(valSide);
        if (v && v.kind !== "null") result.literals.push({ table: r.ref.table, column: r.ref.column, value: v, context: ctx });
      }
    }
  }

  private jsonFromLiteral(table: string, column: string, text: string, result: QueryAnalysis) {
    try {
      const obj = JSON.parse(text);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        for (const [key, val] of Object.entries(obj)) {
          if (typeof val === "string") result.jsonLiterals.push({ table, column, key, value: { kind: "string", value: val } });
          else if (typeof val === "number" && Number.isInteger(val)) result.jsonLiterals.push({ table, column, key, value: { kind: "int", value: val } });
        }
      }
    } catch {
      /* not JSON */
    }
  }

  private whereClause(w: PgNode, scope: Scope, result: QueryAnalysis) {
    const conj: PgNode[] = [];
    const split = (n: PgNode) => {
      if (n?.BoolExpr?.boolop === "AND_EXPR") n.BoolExpr.args.forEach(split);
      else conj.push(n);
    };
    split(w);
    for (const c of conj) {
      const p = this.classify(c, scope);
      if (p) scope.block.predicates.push(p);
    }
    this.scanExpr(w, scope, result, "where");
  }

  /** Classifies a top-level conjunct into an index-relevant predicate. */
  private classify(n: PgNode, scope: Scope): Predicate | null {
    const base = { topLevel: true, node: n, values: [] as ConstValue[] };
    const own = (ref: PgNode) => {
      const r = this.resolve(ref, scope);
      return r && r.scope === scope ? r : null;
    };

    if (n?.ColumnRef) {
      const r = own(n.ColumnRef);
      return r ? { ...base, kind: "bool", table: r.ref.table, column: r.ref.column, op: "=", values: [{ kind: "bool", value: true }] } : null;
    }
    if (n?.BoolExpr?.boolop === "NOT_EXPR" && n.BoolExpr.args?.[0]?.ColumnRef) {
      const r = own(n.BoolExpr.args[0].ColumnRef);
      return r ? { ...base, kind: "bool", table: r.ref.table, column: r.ref.column, op: "=", values: [{ kind: "bool", value: false }] } : null;
    }
    if (n?.BooleanTest?.arg?.ColumnRef) {
      const r = own(n.BooleanTest.arg.ColumnRef);
      const t = n.BooleanTest.booltesttype;
      if (r && (t === "IS_TRUE" || t === "IS_FALSE")) {
        return { ...base, kind: "bool", table: r.ref.table, column: r.ref.column, op: "=", values: [{ kind: "bool", value: t === "IS_TRUE" }] };
      }
      return null;
    }
    if (n?.NullTest?.arg?.ColumnRef) {
      const r = own(n.NullTest.arg.ColumnRef);
      if (!r) return null;
      const isNull = n.NullTest.nulltesttype === "IS_NULL";
      return { ...base, kind: isNull ? "null" : "notnull", table: r.ref.table, column: r.ref.column, op: isNull ? "IS NULL" : "IS NOT NULL" };
    }
    const e = n?.A_Expr;
    if (!e) return null;
    const op = lastName(e.name);

    if (e.kind === "AEXPR_IN" && e.lexpr?.ColumnRef) {
      const r = own(e.lexpr.ColumnRef);
      if (!r) return null;
      const values = (e.rexpr?.List?.items ?? []).map((i: PgNode) => literalOf(i)).filter(Boolean) as ConstValue[];
      if (op === "<>") return { ...base, kind: "neq", table: r.ref.table, column: r.ref.column, op: "NOT IN", values };
      return { ...base, kind: "in", table: r.ref.table, column: r.ref.column, op: "IN", values };
    }
    if ((e.kind === "AEXPR_BETWEEN" || e.kind === "AEXPR_BETWEEN_SYM") && e.lexpr?.ColumnRef) {
      const r = own(e.lexpr.ColumnRef);
      if (!r) return null;
      const items = e.rexpr?.List?.items ?? [];
      const values = items.map((i: PgNode) => literalOf(i)).filter(Boolean) as ConstValue[];
      return { ...base, kind: "range", table: r.ref.table, column: r.ref.column, op: "BETWEEN", values, timeRelative: items.some(isTimeDependent) };
    }
    if (e.kind !== "AEXPR_OP" || !CMP_OPS.has(op)) return null;

    for (const [colSide, valSide, flipped] of [
      [e.lexpr, e.rexpr, false],
      [e.rexpr, e.lexpr, true],
    ] as [PgNode, PgNode, boolean][]) {
      const effOp = flipped ? FLIP[op] : op;
      // Function- or cast-wrapped column: not index-usable unless rewritten / expression index.
      const wrapped = colSide?.FuncCall?.args?.length === 1 && colSide.FuncCall.args[0]?.ColumnRef
        ? { fn: funcName(colSide.FuncCall), ref: colSide.FuncCall.args[0].ColumnRef }
        : colSide?.TypeCast?.arg?.ColumnRef
          ? { fn: `cast:${lastName(colSide.TypeCast.typeName?.names).toLowerCase()}`, ref: colSide.TypeCast.arg.ColumnRef }
          : null;
      if (wrapped) {
        const r = own(wrapped.ref);
        if (r && !this.refsOwnColumns(valSide, scope)) {
          return {
            ...base,
            kind: "nonsargable",
            table: r.ref.table,
            column: r.ref.column,
            op: effOp,
            fn: wrapped.fn,
            timeRelative: isTimeDependent(valSide),
            intervalSec: this.intervalOf(valSide),
            values: [literalOf(valSide)].filter(Boolean) as ConstValue[],
          };
        }
        continue;
      }
      if (!colSide?.ColumnRef) continue;
      const r = own(colSide.ColumnRef);
      if (!r) continue;
      if (valSide?.ColumnRef) {
        const o = this.resolve(valSide.ColumnRef, scope);
        if (!o) return null;
        if (o.scope !== scope) {
          scope.block.correlated = true;
          return { ...base, kind: effOp === "=" ? "corr" : "other", table: r.ref.table, column: r.ref.column, op: effOp, other: o.ref };
        }
        if (o.ref.table !== r.ref.table) {
          return { ...base, kind: effOp === "=" ? "join" : "other", table: r.ref.table, column: r.ref.column, op: effOp, other: o.ref };
        }
        return null;
      }
      if (this.refsOwnColumns(valSide, scope)) continue;
      const v = literalOf(valSide);
      const values = v ? [v] : [];
      if (effOp === "=") {
        return { ...base, kind: v?.kind === "bool" ? "bool" : "eq", table: r.ref.table, column: r.ref.column, op: "=", values };
      }
      if (effOp === "<>" || effOp === "!=") return { ...base, kind: "neq", table: r.ref.table, column: r.ref.column, op: "<>", values };
      return {
        ...base,
        kind: "range",
        table: r.ref.table,
        column: r.ref.column,
        op: effOp,
        values,
        timeRelative: isTimeDependent(valSide),
        intervalSec: this.intervalOf(valSide),
      };
    }
    return null;
  }

  private refsOwnColumns(n: PgNode, scope: Scope): boolean {
    let found = false;
    const visit = (x: PgNode) => {
      if (found || !x || typeof x !== "object") return;
      if (Array.isArray(x)) return x.forEach(visit);
      for (const [k, v] of Object.entries(x)) {
        if (k === "ColumnRef") {
          const r = this.resolve(v, scope);
          if (r && r.scope === scope) found = true;
        } else if (k !== "SubLink" && v && typeof v === "object") visit(v);
      }
    };
    visit(n);
    return found;
  }

  private intervalOf(n: PgNode): number | undefined {
    const out: number[] = [];
    collectIntervals(n, out);
    return out[0];
  }
}

/** Distinct (table, column) → values used in WHERE filters, de-duplicated. */
export function filterLiterals(analyses: QueryAnalysis[]) {
  const map = new Map<string, { table: string; column: string; where: ConstValue[]; other: ConstValue[] }>();
  for (const a of analyses) {
    for (const l of a.literals) {
      const key = `${l.table}.${l.column}`;
      if (!map.has(key)) map.set(key, { table: l.table, column: l.column, where: [], other: [] });
      const entry = map.get(key)!;
      const list = l.context === "where" ? entry.where : entry.other;
      if (!list.some((x) => JSON.stringify(x) === JSON.stringify(l.value))) list.push(l.value);
    }
  }
  return map;
}

export function literalText(v: ConstValue): string {
  switch (v.kind) {
    case "int":
      return String(v.value);
    case "float":
      return v.value;
    case "string":
      return v.value;
    case "bool":
      return v.value ? "true" : "false";
    case "null":
      return "null";
  }
}

export { stringValue };
