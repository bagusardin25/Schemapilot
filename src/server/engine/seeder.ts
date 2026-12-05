import { parse } from "libpg-query";
import { config } from "../config";
import type { Sandbox } from "../sandbox/client";
import { columnRef, lastName, literalOf, quoteIdent, type ConstValue } from "../sql/ast";
import { filterLiterals, type QueryAnalysis } from "../sql/analyze";
import type { PgNode } from "../sql/parser";
import { findTable, rowCounts, type CatalogSnapshot, type ColumnInfo, type TableInfo } from "./introspect";

/**
 * Deterministic synthetic data generator. Every value is derived from hashint8(row number,
 * column salt), so the same inputs always produce the same dataset. Value domains come from
 * the schema (types, CHECK, FK, UNIQUE, enums), from constraints the migration will add, and
 * from literals in the workload (filtered values become selective minorities, the way queue
 * states and unsettled flags look in production).
 */

export interface SeedHintColumn {
  column: string;
  values?: { value: string; weight: number }[];
  nullFraction?: number;
}

export interface SeedHints {
  tables?: { table: string; rows?: number; columns?: SeedHintColumn[] }[];
  rationale?: string;
}

export interface ColumnPlan {
  column: string;
  note: string;
}

export interface TablePlan {
  table: TableInfo;
  rows: number;
  columns: ColumnPlan[];
  sql: string;
  role: "fact" | "parent";
}

export interface SeedPlan {
  tables: TablePlan[];
  quietWindowsSec: number[];
  usedHints: boolean;
}

export interface SeedResult {
  rowsByTable: Record<string, number>;
  totalRows: number;
  durationMs: number;
  perTableMs: Record<string, number>;
}

export class SeedError extends Error {
  constructor(
    readonly table: string,
    message: string
  ) {
    super(message);
    this.name = "SeedError";
  }
}

const SPAN_SEC = 365 * 86400;
const TENANT_RE = /(^|_)(workspace|tenant|org|organization|organisation|account|team|company|project|merchant|store|shop)s?$/;

const VOCAB: { re: RegExp; values: string[] }[] = [
  { re: /(^|_)status$|(^|_)state$/, values: ["completed", "shipped", "cancelled", "refunded", "failed"] },
  { re: /event_type|event_name|action$/, values: ["page.view", "api.request", "auth.login", "billing.charge", "error.timeout", "job.run"] },
  { re: /(^|_)(type|kind|category)$/, values: ["standard", "express", "bulk", "internal"] },
  { re: /(^|_)(tier|plan)$/, values: ["standard", "pro", "enterprise", "free"] },
  { re: /currency/, values: ["USD", "EUR", "SGD", "GBP", "IDR"] },
  { re: /direction|side$/, values: ["credit", "debit"] },
  { re: /region|zone$/, values: ["us-east", "eu-west", "ap-southeast", "us-west"] },
  { re: /(^|_)role$/, values: ["member", "admin", "owner", "viewer"] },
  { re: /country/, values: ["US", "ID", "SG", "DE", "GB", "JP"] },
  { re: /priority|severity|level$/, values: ["low", "medium", "high", "critical"] },
  { re: /channel|source|platform$/, values: ["web", "ios", "android", "api"] },
  { re: /(^|_)method$/, values: ["GET", "POST", "PUT", "DELETE"] },
  { re: /(^|_)env(ironment)?$/, values: ["production", "staging", "development"] },
  { re: /(^|_)lang(uage)?$|locale/, values: ["en", "id", "de", "ja"] },
];

function sqlString(s: string) {
  return `'${s.replace(/'/g, "''")}'`;
}

function valueSql(v: ConstValue): string {
  switch (v.kind) {
    case "int":
      return String(v.value);
    case "float":
      return v.value;
    case "string":
      return sqlString(v.value);
    case "bool":
      return v.value ? "TRUE" : "FALSE";
    case "null":
      return "NULL";
  }
}

function valueKey(v: ConstValue) {
  return v.kind === "null" ? "null" : `${v.kind}:${String(v.value)}`;
}

/** Uniform [0,1) value for row g.i and a column-specific salt. */
function u(salt: number) {
  return `((hashint8(g.i::bigint * 7919 + ${salt}) & 2147483647)::float8 / 2147483648.0)`;
}

interface FkSpec {
  columns: string[];
  refTable: TableInfo;
  refColumns: string[];
}

interface Bounds {
  min?: number;
  max?: number;
  exclude: number[];
  inList?: string[];
}

interface CheckSpec {
  expr: string;
  columns: string[];
  bounds: Map<string, Bounds>;
}

interface TableConstraints {
  pk: string[];
  uniqueCols: Set<string>;
  uniqueSets: string[][];
  fks: FkSpec[];
  checks: CheckSpec[];
  notNull: Set<string>;
}

function stripCheck(def: string): string {
  return def.replace(/^CHECK\s*/i, "").replace(/\s+NOT VALID\s*$/i, "").trim();
}

async function analyzeCheck(expr: string): Promise<{ columns: string[]; bounds: Map<string, Bounds> }> {
  const bounds = new Map<string, Bounds>();
  const columns = new Set<string>();
  let tree: PgNode;
  try {
    tree = await parse(`SELECT ${expr}`);
  } catch {
    return { columns: [], bounds };
  }
  const target = tree?.stmts?.[0]?.stmt?.SelectStmt?.targetList?.[0]?.ResTarget?.val;
  const visitCols = (n: PgNode) => {
    if (!n || typeof n !== "object") return;
    if (Array.isArray(n)) return n.forEach(visitCols);
    for (const [k, v] of Object.entries(n)) {
      if (k === "ColumnRef") {
        const c = columnRef(v);
        if (c && c.column !== "*") columns.add(c.column);
      } else if (v && typeof v === "object") visitCols(v);
    }
  };
  visitCols(target);
  const b = (col: string) => {
    if (!bounds.has(col)) bounds.set(col, { exclude: [] });
    return bounds.get(col)!;
  };
  const conj: PgNode[] = [];
  const split = (n: PgNode) => {
    if (n?.BoolExpr?.boolop === "AND_EXPR") n.BoolExpr.args.forEach(split);
    else conj.push(n);
  };
  split(target);
  const num = (v: ConstValue | null) => (v && (v.kind === "int" || v.kind === "float") ? Number(v.value) : null);
  for (const c of conj) {
    const e = c?.A_Expr;
    if (!e) continue;
    const op = lastName(e.name);
    if (e.kind === "AEXPR_OP_ANY" && op === "=" && e.lexpr?.ColumnRef) {
      const col = columnRef(e.lexpr.ColumnRef)?.column;
      const items: PgNode[] = e.rexpr?.A_ArrayExpr?.elements ?? e.rexpr?.TypeCast?.arg?.A_ArrayExpr?.elements ?? [];
      const vals = items.map((i) => literalOf(i)).filter((v): v is ConstValue => !!v && v.kind !== "null");
      if (col && vals.length) b(col).inList = vals.map((v) => String((v as { value: unknown }).value));
      continue;
    }
    if (e.kind === "AEXPR_IN" && e.lexpr?.ColumnRef) {
      const col = columnRef(e.lexpr.ColumnRef)?.column;
      const vals = (e.rexpr?.List?.items ?? []).map((i: PgNode) => literalOf(i)).filter((v: ConstValue | null) => v && v.kind !== "null");
      if (col && vals.length) b(col).inList = vals.map((v: ConstValue) => String((v as { value: unknown }).value));
      continue;
    }
    if (e.kind !== "AEXPR_OP") continue;
    let col: string | undefined;
    let val: number | null = null;
    let effOp = op;
    if (e.lexpr?.ColumnRef) {
      col = columnRef(e.lexpr.ColumnRef)?.column;
      val = num(literalOf(e.rexpr));
    } else if (e.rexpr?.ColumnRef) {
      col = columnRef(e.rexpr.ColumnRef)?.column;
      val = num(literalOf(e.lexpr));
      effOp = ({ "<": ">", ">": "<", "<=": ">=", ">=": "<=" } as Record<string, string>)[op] ?? op;
    }
    if (!col || val === null) continue;
    const bb = b(col);
    if (effOp === ">") bb.min = Math.max(bb.min ?? -Infinity, val + 1e-9);
    else if (effOp === ">=") bb.min = Math.max(bb.min ?? -Infinity, val);
    else if (effOp === "<") bb.max = Math.min(bb.max ?? Infinity, val - 1e-9);
    else if (effOp === "<=") bb.max = Math.min(bb.max ?? Infinity, val);
    else if (effOp === "<>" || effOp === "!=") bb.exclude.push(val);
  }
  return { columns: [...columns], bounds };
}

async function constraintsFor(bt: TableInfo, baseline: CatalogSnapshot, target: CatalogSnapshot | null): Promise<TableConstraints> {
  const tt = target?.tables.find((t) => t.qualified === bt.qualified);
  const baseCols = new Set(bt.columns.map((c) => c.name));
  const pk = bt.constraints.find((c) => c.type === "p")?.columns ?? [];
  const uniqueSets: string[][] = [];
  const addUnique = (cols: string[]) => {
    if (cols.length && cols.every((c) => baseCols.has(c))) uniqueSets.push(cols);
  };
  for (const t of [bt, tt]) {
    if (!t) continue;
    for (const c of t.constraints) if (c.type === "u" || c.type === "p") addUnique(c.columns);
    for (const i of t.indexes) if (i.unique && !i.predicate && !i.columns.some((c) => c.startsWith("("))) addUnique(i.columns);
  }
  const fks: FkSpec[] = [];
  const seenFk = new Set<string>();
  for (const t of [bt, tt]) {
    if (!t) continue;
    for (const c of t.constraints) {
      if (c.type !== "f" || !c.refTable || !c.refColumns) continue;
      if (!c.columns.every((x) => baseCols.has(x))) continue;
      const ref = findTable(baseline, c.refTable);
      if (!ref) continue;
      const key = c.columns.join(",");
      if (seenFk.has(key)) continue;
      seenFk.add(key);
      fks.push({ columns: c.columns, refTable: ref, refColumns: c.refColumns });
    }
  }
  const checks: CheckSpec[] = [];
  const seenCheck = new Set<string>();
  for (const t of [bt, tt]) {
    if (!t) continue;
    for (const c of t.constraints) {
      if (c.type !== "c") continue;
      const expr = stripCheck(c.def);
      if (seenCheck.has(expr)) continue;
      seenCheck.add(expr);
      const a = await analyzeCheck(expr);
      if (!a.columns.length || !a.columns.every((x) => baseCols.has(x))) continue;
      checks.push({ expr, columns: a.columns, bounds: a.bounds });
    }
  }
  const notNull = new Set<string>(bt.columns.filter((c) => c.notNull).map((c) => c.name));
  for (const c of tt?.columns ?? []) if (c.notNull && baseCols.has(c.name)) notNull.add(c.name);
  for (const c of pk) notNull.add(c);
  return {
    pk,
    uniqueCols: new Set(uniqueSets.filter((s) => s.length === 1).map((s) => s[0])),
    uniqueSets,
    fks,
    checks,
    notNull,
  };
}

function isSerial(c: ColumnInfo) {
  return Boolean(c.identity) || Boolean(c.generated) || /^nextval\(/i.test(c.defaultExpr ?? "");
}

function defaultLiteral(c: ColumnInfo): string | null {
  const m = /^'((?:[^']|'')*)'(::[\w ."]+)?$/.exec(c.defaultExpr ?? "");
  if (m) return m[1].replace(/''/g, "'");
  if (/^(true|false)$/i.test(c.defaultExpr ?? "")) return c.defaultExpr!.toLowerCase();
  return null;
}

function weighted(values: { sql: string; w: number }[], salt: number): string {
  const total = values.reduce((s, v) => s + v.w, 0);
  if (values.length === 1) return values[0].sql;
  let acc = 0;
  const parts = values.slice(0, -1).map((v) => {
    acc += v.w / total;
    return `WHEN ${u(salt)} < ${acc.toFixed(6)} THEN ${v.sql}`;
  });
  return `(CASE ${parts.join(" ")} ELSE ${values[values.length - 1].sql} END)`;
}

function pct(w: number, total: number) {
  return `${Math.round((w / total) * 1000) / 10}%`;
}

interface Ctx {
  table: TableInfo;
  rows: number;
  cons: TableConstraints;
  where: Map<string, ConstValue[]>;
  other: Map<string, ConstValue[]>;
  json: Map<string, { key: string; value: ConstValue }[]>;
  hints: Map<string, SeedHintColumn>;
  quiet: number[];
  saltBase: number;
  fkIndex: Map<string, { cte: string; col: string }>;
  correlatedTsUsed: boolean;
}

function numericRange(name: string): [number, number, number] {
  if (/cents|amount|total|price|balance|cost|revenue|fee|value$/.test(name)) return [100, 100_000, 2];
  if (/latency|duration|elapsed|_ms$|millis|response_time/.test(name)) return [1, 2_000, 3];
  if (/qty|quantity|count|num_|items|seats/.test(name)) return [1, 10, 1.5];
  if (/(^|_)age$/.test(name)) return [18, 90, 1];
  if (/score|rating|stars/.test(name)) return [1, 5, 1];
  if (/pct|percent|ratio/.test(name)) return [0, 100, 1];
  if (/year/.test(name)) return [2015, 2026, 1];
  if (/port$/.test(name)) return [1024, 65_535, 1];
  if (/version|attempt|retries|retry/.test(name)) return [1, 20, 2];
  if (/^lat/.test(name)) return [-90, 90, 1];
  if (/^(lng|lon)/.test(name)) return [-180, 180, 1];
  return [1, 10_000, 1.5];
}

function typeLimit(c: ColumnInfo): number {
  if (c.baseType === "int2") return 32_767;
  if (c.baseType === "int4") return 2_147_483_647;
  if (c.baseType === "numeric" && c.numericScale !== null) {
    const m = /numeric\((\d+),(\d+)\)/.exec(c.type);
    if (m) return 10 ** (Number(m[1]) - Number(m[2])) - 1;
  }
  return Number.MAX_SAFE_INTEGER;
}

function boundsFor(ctx: Ctx, col: string): Bounds {
  const out: Bounds = { exclude: [] };
  for (const ch of ctx.cons.checks) {
    const b = ch.bounds.get(col);
    if (!b) continue;
    if (b.min !== undefined) out.min = Math.max(out.min ?? -Infinity, b.min);
    if (b.max !== undefined) out.max = Math.min(out.max ?? Infinity, b.max);
    out.exclude.push(...b.exclude);
    if (b.inList) out.inList = b.inList;
  }
  return out;
}

function categorical(
  ctx: Ctx,
  c: ColumnInfo,
  salt: number,
  domain: string[],
  opts: { cast: string }
): { expr: string; note: string } {
  const whereVals = (ctx.where.get(c.name) ?? []).map((v) => String((v as { value: unknown }).value));
  const otherVals = (ctx.other.get(c.name) ?? []).map((v) => String((v as { value: unknown }).value));
  const hint = ctx.hints.get(c.name);
  const def = defaultLiteral(c);
  const entries: { v: string; w: number }[] = [];
  const has = (v: string) => entries.some((e) => e.v === v);
  // Filtered values are rare in production (pending orders, unsettled rows, error events).
  whereVals.forEach((v, i) => {
    if (!has(v)) entries.push({ v, w: 0.06 + 0.03 * (i % 3) });
  });
  const minority = entries.reduce((s, e) => s + e.w, 0);
  const rest: { v: string; w: number }[] = [];
  const pushRest = (v: string, w: number) => {
    if (!has(v) && !rest.some((r) => r.v === v)) rest.push({ v, w });
  };
  if (hint?.values?.length) {
    for (const hv of hint.values) if (domain.length === 0 || domain.includes(hv.value)) pushRest(hv.value, Math.max(0.001, hv.weight));
  }
  if (def) pushRest(def, 3);
  domain.forEach((v, i) => pushRest(v, 1 / (i + 2.5)));
  for (const v of otherVals) pushRest(v, 0.3);
  if (!rest.length && !entries.length) return { expr: "NULL", note: "no domain" };
  const restTotal = rest.reduce((s, r) => s + r.w, 0) || 1;
  const remaining = Math.max(0.05, 1 - minority);
  for (const r of rest) entries.push({ v: r.v, w: (r.w / restTotal) * remaining });
  const total = entries.reduce((s, e) => s + e.w, 0);
  const expr = `CAST(${weighted(entries.map((e) => ({ sql: sqlString(e.v), w: e.w })), salt)} AS ${opts.cast})`;
  const note = entries
    .slice(0, 6)
    .map((e) => `${e.v} ${pct(e.w, total)}`)
    .join(" · ");
  return { expr, note };
}

function timestampExpr(ctx: Ctx, c: ColumnInfo, salt: number): { expr: string; note: string } {
  const name = c.name;
  const createdLike = /^(created|inserted|occurred|recorded|logged|posted|happened)(_at|_on|_time|_ts)?$|^(ts|timestamp|event_time)$/.test(name);
  let age: string;
  let note: string;
  if (createdLike && !ctx.correlatedTsUsed) {
    ctx.correlatedTsUsed = true;
    age = `greatest(60, (1 - (g.i - 1)::float8 / ${Math.max(1, ctx.rows)}) * ${SPAN_SEC} + (${u(salt)} - 0.5) * 86400)`;
    note = "last 365 days, ascending with insertion order";
  } else {
    age = `greatest(60, ${u(salt)} * ${SPAN_SEC})`;
    note = "uniform over last 365 days";
  }
  if (ctx.quiet.length) {
    age = `sp_quiet_age(${age}, ARRAY[${ctx.quiet.join(",")}]::float8[])`;
    note += `, quiet windows at ${ctx.quiet.map((s) => fmtDuration(s)).join("/")}`;
  }
  const base = c.baseType === "timestamptz" ? "now()" : c.baseType === "date" ? "current_date" : "localtimestamp";
  if (c.baseType === "date") {
    if (/birth|dob/.test(name)) {
      return { expr: `(current_date - (6570 + floor(${u(salt)} * 22630))::int)`, note: "ages 18–80" };
    }
    return { expr: `(current_date - floor((${age}) / 86400)::int)`, note };
  }
  return { expr: `(${base} - make_interval(secs => ${age}))`, note };
}

function fmtDuration(s: number) {
  if (s % 86400 === 0) return `${s / 86400}d`;
  if (s % 3600 === 0) return `${s / 3600}h`;
  if (s % 60 === 0) return `${s / 60}m`;
  return `${s}s`;
}

/** SQL expression (in terms of g.i) for one column, or null to let the column default apply. */
function columnExpr(ctx: Ctx, c: ColumnInfo, salt: number): { expr: string; note: string } | null {
  const name = c.name.toLowerCase();
  const cast = c.type;
  const unique = ctx.cons.uniqueCols.has(c.name);
  const whereVals = ctx.where.get(c.name) ?? [];
  const otherVals = ctx.other.get(c.name) ?? [];
  const bounds = boundsFor(ctx, c.name);

  // Enum and CHECK IN-lists define a closed domain.
  if (c.enumLabels?.length) return categorical(ctx, c, salt, c.enumLabels, { cast });
  if (bounds.inList?.length) return categorical(ctx, c, salt, bounds.inList, { cast });

  switch (c.category) {
    case "B": {
      const lit = whereVals.find((v) => v.kind === "bool");
      const hint = ctx.hints.get(c.name)?.values?.find((v) => v.value === "true");
      if (lit && lit.kind === "bool") {
        return {
          expr: lit.value ? `(${u(salt)} < 0.1)` : `(${u(salt)} >= 0.1)`,
          note: `${lit.value ? "true" : "false"} 10% (filtered value kept selective)`,
        };
      }
      const def = defaultLiteral(c);
      const pTrue = hint ? Math.min(0.95, Math.max(0.05, hint.weight)) : def === "true" ? 0.8 : def === "false" ? 0.2 : 0.5;
      return { expr: `(${u(salt)} < ${pTrue})`, note: `true ${Math.round(pTrue * 100)}%` };
    }
    case "N": {
      const isInt = ["int2", "int4", "int8"].includes(c.baseType);
      const isFloat = ["float4", "float8"].includes(c.baseType);
      const numLits = [
        ...new Set(
          [...whereVals, ...otherVals]
            .filter((v) => v.kind === "int" || v.kind === "float")
            .map((v) => Number((v as { value: unknown }).value))
        ),
      ];
      if (unique) return { expr: isInt ? `g.i` : `CAST(g.i AS ${cast})`, note: "unique sequence" };
      let [lo, hi, skew] = numericRange(name);
      let note = "";
      const idLike = /(^|_)id$/.test(name) || numLits.some((n) => Math.abs(n) >= 100 && Number.isInteger(n) && !/cents|amount|total|price/.test(name));
      if (idLike && numLits.length) {
        const maxLit = Math.max(...numLits.map(Math.abs));
        lo = 1;
        hi = Math.max(Math.ceil(ctx.rows / 25), Math.ceil(maxLit + 25));
        skew = 1;
        note = `ids 1–${hi.toLocaleString("en-US")} (covers ${numLits.slice(0, 3).join(", ")})`;
      } else if (numLits.length) {
        hi = Math.max(hi, ...numLits.map((n) => Math.ceil(Math.abs(n) * 2)));
      }
      if (bounds.min !== undefined) lo = Math.max(lo, isInt ? Math.ceil(bounds.min) : bounds.min);
      if (bounds.max !== undefined) hi = Math.min(hi, isInt ? Math.floor(bounds.max) : bounds.max);
      hi = Math.min(hi, typeLimit(c));
      if (hi < lo) hi = lo;
      const scale = c.numericScale ?? (isFloat ? 3 : 0);
      let expr: string;
      if (isInt) expr = `(${lo} + floor(power(${u(salt)}, ${skew}) * ${hi - lo + 1}))::bigint`;
      else expr = `round((${lo} + power(${u(salt)}, ${skew}) * ${hi - lo})::numeric, ${scale})`;
      for (const ex of bounds.exclude) {
        const alt = ex + 1 <= hi ? ex + 1 : ex - 1;
        expr = `(CASE WHEN ${expr} = ${ex} THEN ${alt} ELSE ${expr} END)`;
      }
      return { expr: `CAST(${expr} AS ${cast})`, note: note || `${lo.toLocaleString("en-US")}–${hi.toLocaleString("en-US")}${skew > 1 ? " (skewed low)" : ""}` };
    }
    case "D": {
      if (c.baseType === "time" || c.baseType === "timetz") {
        return { expr: `CAST(make_time(floor(${u(salt)} * 24)::int, floor(${u(salt + 1)} * 60)::int, 0) AS ${cast})`, note: "time of day" };
      }
      if (c.baseType === "interval") {
        return { expr: `make_interval(mins => floor(${u(salt)} * 600)::int)`, note: "0–10h" };
      }
      return timestampExpr(ctx, c, salt);
    }
    case "S": {
      const lits = [...whereVals, ...otherVals].filter((v) => v.kind === "string").map((v) => String((v as { value: unknown }).value));
      const vocab = VOCAB.find((x) => x.re.test(name));
      if (unique) {
        const gen = /email/.test(name)
          ? `'user' || g.i || '@example.com'`
          : /url|link/.test(name)
            ? `'https://example.com/r/' || g.i`
            : `${sqlString(`${c.name}-`)} || g.i`;
        const fixed = lits.slice(0, 20);
        const expr = fixed.length
          ? `(CASE g.i ${fixed.map((v, i) => `WHEN ${i + 1} THEN ${sqlString(v)}`).join(" ")} ELSE ${gen} END)`
          : gen;
        return { expr: `CAST(${expr} AS ${cast})`, note: fixed.length ? `unique, includes ${fixed.slice(0, 2).join(", ")}` : "unique" };
      }
      if (vocab || ctx.hints.get(c.name)?.values?.length || defaultLiteral(c) !== null) {
        return categorical(ctx, c, salt, vocab?.values ?? [], { cast });
      }
      let gen: string;
      if (/email/.test(name)) gen = `'user' || (1 + floor(${u(salt + 2)} * ${ctx.rows}))::int || '@example.com'`;
      else if (/(^|_)(name|title|label|display_name|full_name)$/.test(name)) gen = `${sqlString(`${c.name.replace(/_/g, " ")} `)} || (1 + floor(${u(salt + 2)} * ${Math.max(10, Math.floor(ctx.rows / 3))}))::int`;
      else if (/slug|code|sku|handle|username|key$|token|ref/.test(name)) gen = `${sqlString(`${c.name}-`)} || (1 + floor(${u(salt + 2)} * ${Math.max(10, ctx.rows)}))::int`;
      else if (/url|link/.test(name)) gen = `'https://example.com/p/' || (1 + floor(${u(salt + 2)} * 500))::int`;
      else if (/phone/.test(name)) gen = `'+1555' || lpad(((g.i * 7919) % 10000000)::text, 7, '0')`;
      else if (/description|body|content|note|comment|message|text|summary/.test(name)) gen = `'note ' || md5(g.i::text)`;
      else gen = `${sqlString(`${c.name}-`)} || (1 + floor(${u(salt + 2)} * 200))::int`;
      if (lits.length) {
        const whereSet = new Set(whereVals.map((v) => String((v as { value: unknown }).value)));
        const parts = lits.slice(0, 8).map((v) => ({ sql: sqlString(v), w: whereSet.has(v) ? 0.05 : 0.1 }));
        const used = parts.reduce((s, p) => s + p.w, 0);
        const expr = weighted([...parts, { sql: gen, w: Math.max(0.2, 1 - used) }], salt);
        return { expr: `CAST(${expr} AS ${cast})`, note: `includes ${lits.slice(0, 3).join(", ")}` };
      }
      return { expr: `CAST(${gen} AS ${cast})`, note: "synthetic text" };
    }
    case "U": {
      if (c.baseType === "uuid") {
        const lits = [...whereVals, ...otherVals].filter((v) => v.kind === "string").map((v) => String((v as { value: unknown }).value));
        const gen = `md5(${sqlString(`${ctx.table.name}.${c.name}:`)} || g.i)::uuid`;
        if (lits.length && !unique) {
          const parts = lits.slice(0, 5).map((v) => ({ sql: `${sqlString(v)}::uuid`, w: 0.1 }));
          return { expr: weighted([...parts, { sql: gen, w: 1 - 0.1 * parts.length }], salt), note: `includes ${lits[0]}` };
        }
        return { expr: gen, note: "deterministic uuid" };
      }
      if (c.baseType === "jsonb" || c.baseType === "json") {
        const keys = ctx.json.get(c.name) ?? [];
        const byKey = new Map<string, ConstValue[]>();
        for (const k of keys) {
          if (!byKey.has(k.key)) byKey.set(k.key, []);
          const list = byKey.get(k.key)!;
          if (!list.some((x) => valueKey(x) === valueKey(k.value))) list.push(k.value);
        }
        const pairs: string[] = [];
        let s = salt + 10;
        for (const [key, vals] of byKey) {
          const options = vals.map((v) => ({ sql: valueSql(v), w: 0.25 / vals.length }));
          const synthetic =
            vals[0]?.kind === "int"
              ? `floor(${u(s + 1)} * 100)::int`
              : `${sqlString(`${key}-`)} || (1 + floor(${u(s + 1)} * 5))::int`;
          pairs.push(`${sqlString(key)}, ${weighted([...options, { sql: synthetic, w: 0.75 }], s)}`);
          s += 2;
        }
        if (!pairs.length) {
          pairs.push(`'source', ${weighted(["web", "ios", "android", "api"].map((v, i) => ({ sql: sqlString(v), w: 1 / (i + 1) })), s)}`);
          pairs.push(`'v', (g.i % 100)`);
        }
        const obj = `jsonb_build_object(${pairs.join(", ")})`;
        return { expr: c.baseType === "json" ? `${obj}::json` : obj, note: `object with keys ${[...byKey.keys(), ...(byKey.size ? [] : ["source", "v"])].join(", ")}` };
      }
      return null;
    }
    case "A": {
      if (/^_(text|varchar)$/.test(c.baseType)) return { expr: `ARRAY['tag-' || (1 + floor(${u(salt)} * 20))::int]::${cast}`, note: "1 tag" };
      if (/^_int[248]$/.test(c.baseType)) return { expr: `ARRAY[(1 + floor(${u(salt)} * 100))::int]::${cast}`, note: "1 element" };
      return null;
    }
    case "I": {
      return { expr: `CAST('10.' || ((g.i / 65536) % 256) || '.' || ((g.i / 256) % 256) || '.' || (g.i % 256) AS ${cast})`, note: "10.x.y.z" };
    }
    default: {
      if (c.baseType === "bytea") return { expr: `decode(md5(g.i::text), 'hex')`, note: "16 bytes" };
      return null;
    }
  }
}

function topoOrder(tables: TableInfo[], deps: Map<string, Set<string>>): TableInfo[] {
  const remaining = new Map(tables.map((t) => [t.qualified, t]));
  const out: TableInfo[] = [];
  while (remaining.size) {
    const ready = [...remaining.values()].filter((t) =>
      [...(deps.get(t.qualified) ?? [])].every((d) => d === t.qualified || !remaining.has(d))
    );
    const pick = ready.length ? ready : [[...remaining.values()].sort((a, b) => a.name.localeCompare(b.name))[0]];
    for (const t of pick.sort((a, b) => a.name.localeCompare(b.name))) {
      out.push(t);
      remaining.delete(t.qualified);
    }
  }
  return out;
}

export interface SeedInput {
  baseline: CatalogSnapshot;
  target: CatalogSnapshot | null;
  analyses: QueryAnalysis[];
  targetRows: number;
  hints?: SeedHints | null;
}

export async function buildSeedPlan(input: SeedInput): Promise<SeedPlan> {
  const { baseline, target, analyses } = input;
  const targetRows = Math.max(1000, Math.min(input.targetRows, 60_000));
  const tables = baseline.tables;
  const cons = new Map<string, TableConstraints>();
  for (const t of tables) cons.set(t.qualified, await constraintsFor(t, baseline, target));

  // Literal domains from the workload, propagated through foreign keys to parent keys.
  const lits = filterLiterals(analyses);
  const where = new Map<string, Map<string, ConstValue[]>>();
  const other = new Map<string, Map<string, ConstValue[]>>();
  const add = (m: Map<string, Map<string, ConstValue[]>>, table: string, col: string, v: ConstValue) => {
    if (!m.has(table)) m.set(table, new Map());
    const inner = m.get(table)!;
    if (!inner.has(col)) inner.set(col, []);
    const list = inner.get(col)!;
    if (!list.some((x) => valueKey(x) === valueKey(v))) list.push(v);
  };
  for (const l of lits.values()) {
    const t = findTable(baseline, l.table);
    if (!t) continue;
    for (const v of l.where) add(where, t.qualified, l.column, v);
    for (const v of l.other) add(other, t.qualified, l.column, v);
  }
  const requiredKeys = new Map<string, ConstValue[]>();
  for (const t of tables) {
    for (const fk of cons.get(t.qualified)!.fks) {
      if (fk.columns.length !== 1) continue;
      const vals = [...(where.get(t.qualified)?.get(fk.columns[0]) ?? []), ...(other.get(t.qualified)?.get(fk.columns[0]) ?? [])];
      const key = `${fk.refTable.qualified}.${fk.refColumns[0]}`;
      for (const v of vals) {
        if (!requiredKeys.has(key)) requiredKeys.set(key, []);
        const list = requiredKeys.get(key)!;
        if (!list.some((x) => valueKey(x) === valueKey(v))) list.push(v);
      }
    }
  }
  const json = new Map<string, Map<string, { key: string; value: ConstValue }[]>>();
  for (const a of analyses) {
    for (const j of a.jsonLiterals) {
      const t = findTable(baseline, j.table);
      if (!t) continue;
      if (!json.has(t.qualified)) json.set(t.qualified, new Map());
      const inner = json.get(t.qualified)!;
      if (!inner.has(j.column)) inner.set(j.column, []);
      inner.get(j.column)!.push({ key: j.key, value: j.value });
    }
  }

  // Quiet windows: keep timestamps away from now() - <interval> boundaries used by the workload.
  const quiet = [...new Set(analyses.flatMap((a) => a.intervalsSec))].filter((s) => s >= 300 && s <= SPAN_SEC).sort((a, b) => a - b);

  const hintMap = new Map<string, { rows?: number; cols: Map<string, SeedHintColumn> }>();
  for (const ht of input.hints?.tables ?? []) {
    const t = findTable(baseline, ht.table);
    if (!t) continue;
    hintMap.set(t.qualified, { rows: ht.rows, cols: new Map((ht.columns ?? []).map((c) => [c.column, c])) });
  }

  // Row counts: leaf (fact) tables get the target, referenced (parent) tables a tenth, tenant-like tables a few dozen.
  const referenced = new Set<string>();
  const deps = new Map<string, Set<string>>();
  for (const t of tables) {
    const set = new Set<string>();
    for (const fk of cons.get(t.qualified)!.fks) {
      set.add(fk.refTable.qualified);
      if (fk.refTable.qualified !== t.qualified) referenced.add(fk.refTable.qualified);
    }
    deps.set(t.qualified, set);
  }
  const facts = tables.filter((t) => !referenced.has(t.qualified));
  const factRows = Math.max(1000, Math.round(Math.min(targetRows, 150_000 / Math.max(1, facts.length))));
  const rowsFor = (t: TableInfo): number => {
    const hinted = hintMap.get(t.qualified)?.rows;
    let rows: number;
    if (!referenced.has(t.qualified)) rows = factRows;
    else if (TENANT_RE.test(t.name)) rows = 25;
    else rows = Math.max(10, Math.round(targetRows / 10));
    if (hinted && Number.isFinite(hinted)) rows = Math.round(Math.min(Math.max(hinted, 10), referenced.has(t.qualified) ? factRows : 60_000));
    // Parents must contain every key the workload references.
    for (const col of cons.get(t.qualified)!.pk) {
      const req = requiredKeys.get(`${t.qualified}.${col}`) ?? [];
      const nums = req.filter((v) => v.kind === "int").map((v) => Number((v as { value: unknown }).value));
      if (nums.length) rows = Math.max(rows, Math.max(...nums) + 5);
      rows = Math.max(rows, req.length + 5);
    }
    return rows;
  };

  const ordered = topoOrder(tables, deps);
  const plans: TablePlan[] = [];
  let tableSalt = 1;
  for (const t of ordered) {
    const tc = cons.get(t.qualified)!;
    const rows = rowsFor(t);
    const ctx: Ctx = {
      table: t,
      rows,
      cons: tc,
      where: where.get(t.qualified) ?? new Map(),
      other: other.get(t.qualified) ?? new Map(),
      json: json.get(t.qualified) ?? new Map(),
      hints: hintMap.get(t.qualified)?.cols ?? new Map(),
      quiet,
      saltBase: tableSalt * 1000,
      fkIndex: new Map(),
      correlatedTsUsed: false,
    };
    tableSalt++;

    const ctes: string[] = [];
    const fromExtra: string[] = [];
    const colExprs: { col: ColumnInfo; expr: string; note: string }[] = [];
    let salt = ctx.saltBase;

    // Foreign keys: pick parent keys from an array, skewed toward the first (hot) keys.
    tc.fks.forEach((fk, i) => {
      const cte = `fk_${i + 1}`;
      const req = fk.refColumns.length === 1 ? requiredKeys.get(`${fk.refTable.qualified}.${fk.refColumns[0]}`) ?? [] : [];
      const refCol = fk.refTable.columns.find((c) => c.name === fk.refColumns[0]);
      const order = req.length && refCol
        ? `(${quoteIdent(fk.refColumns[0])} = ANY(ARRAY[${req.map(valueSql).join(", ")}]::${refCol.type}[])) DESC, ${quoteIdent(fk.refColumns[0])}`
        : fk.refColumns.map(quoteIdent).join(", ");
      const aggs = fk.refColumns.map((rc, k) => `array_agg(${quoteIdent(rc)} ORDER BY ${order}) AS c${k}`).join(", ");
      ctes.push(`${cte} AS (SELECT ${aggs}, count(*)::int AS n FROM ${fk.refTable.qualified})`);
      fromExtra.push(cte);
      fk.columns.forEach((col, k) => ctx.fkIndex.set(col, { cte, col: `c${k}` }));
    });

    for (const c of t.columns) {
      salt += 7;
      if (isSerial(c)) continue;
      const fkRef = ctx.fkIndex.get(c.name);
      let gen: { expr: string; note: string } | null;
      if (fkRef) {
        const fk = tc.fks.find((f) => f.columns.includes(c.name))!;
        const fkSalt = ctx.saltBase + 500 + tc.fks.indexOf(fk);
        const skew = TENANT_RE.test(fk.refTable.name) ? 2.2 : 1.8;
        gen = {
          expr: `${fkRef.cte}.${fkRef.col}[1 + floor(power(${u(fkSalt)}, ${skew}) * ${fkRef.cte}.n)::int]`,
          note: `→ ${fk.refTable.name}.${fk.refColumns.join(",")} (skewed hot keys)`,
        };
      } else if (tc.pk.length === 1 && tc.pk[0] === c.name) {
        const req = requiredKeys.get(`${t.qualified}.${c.name}`) ?? [];
        if (c.baseType === "uuid") {
          const gen0 = `md5(${sqlString(`${t.name}:`)} || g.i)::uuid`;
          const strs = req.filter((v) => v.kind === "string");
          gen = {
            expr: strs.length ? `(CASE g.i ${strs.map((v, i) => `WHEN ${i + 1} THEN ${valueSql(v)}::uuid`).join(" ")} ELSE ${gen0} END)` : gen0,
            note: strs.length ? `uuid keys incl. ${String((strs[0] as { value: unknown }).value)}` : "uuid keys",
          };
        } else if (c.category === "S") {
          const strs = req.filter((v) => v.kind === "string");
          const gen0 = `${sqlString(`${t.name}-`)} || g.i`;
          gen = {
            expr: `CAST(${strs.length ? `(CASE g.i ${strs.map((v, i) => `WHEN ${i + 1} THEN ${valueSql(v)}`).join(" ")} ELSE ${gen0} END)` : gen0} AS ${c.type})`,
            note: "text keys",
          };
        } else {
          gen = { expr: `CAST(g.i AS ${c.type})`, note: `1–${rows}` };
        }
      } else {
        gen = columnExpr(ctx, c, salt);
      }
      if (!gen) {
        if (c.defaultExpr || !c.notNull) continue;
        throw new SeedError(t.name, `Cannot synthesize values for ${t.name}.${c.name} (${c.type}); add a DEFAULT or make it nullable.`);
      }
      const hintNull = ctx.hints.get(c.name)?.nullFraction;
      if (!tc.notNull.has(c.name) && !tc.pk.includes(c.name)) {
        const isFilter = (ctx.where.get(c.name) ?? []).length > 0;
        const lifecycle = c.category === "D" && /_at$/.test(c.name) && !/^(created|updated|inserted|occurred)/.test(c.name);
        const nf = hintNull !== undefined ? Math.min(0.9, Math.max(0, hintNull)) : fkRef ? 0.05 : lifecycle ? 0.5 : isFilter ? 0.05 : 0.1;
        if (nf > 0) {
          gen = { expr: `(CASE WHEN ${u(salt + 3)} < ${nf} THEN NULL ELSE ${gen.expr} END)`, note: `${gen.note}; ${Math.round(nf * 100)}% NULL` };
        }
      }
      colExprs.push({ col: c, expr: gen.expr, note: gen.note });
    }

    const cols = colExprs.map((x) => quoteIdent(x.col.name));
    const generated = new Set(colExprs.map((x) => x.col.name));
    const filters = tc.checks
      .filter((ch) => ch.columns.every((c) => generated.has(c)))
      .map((ch) => `coalesce((${ch.expr}), true)`);
    let sql: string;
    if (!cols.length) {
      // Only defaulted columns (e.g. a bare serial table): evaluate the first default per row.
      const dc = t.columns.find((c) => c.defaultExpr);
      if (!dc) continue;
      sql = `INSERT INTO ${t.qualified} (${quoteIdent(dc.name)}) SELECT ${dc.defaultExpr} FROM generate_series(1, ${rows}) AS g(i) ON CONFLICT DO NOTHING`;
    } else {
      const inner = `SELECT ${colExprs.map((x) => `${x.expr} AS ${quoteIdent(x.col.name)}`).join(",\n       ")}\n  FROM generate_series(1, ${rows}) AS g(i)${fromExtra.length ? `, ${fromExtra.join(", ")}` : ""}`;
      sql =
        `${ctes.length ? `WITH ${ctes.join(",\n     ")}\n` : ""}INSERT INTO ${t.qualified} (${cols.join(", ")})\n` +
        `SELECT ${cols.join(", ")} FROM (\n  ${inner}\n) AS s${filters.length ? `\nWHERE ${filters.join(" AND ")}` : ""}\nON CONFLICT DO NOTHING`;
    }

    plans.push({
      table: t,
      rows,
      role: referenced.has(t.qualified) ? "parent" : "fact",
      columns: colExprs.map((x) => ({ column: x.col.name, note: x.note })),
      sql,
    });
  }

  return { tables: plans, quietWindowsSec: quiet, usedHints: hintMap.size > 0 };
}

const QUIET_FN = `CREATE OR REPLACE FUNCTION sp_quiet_age(a float8, bounds float8[]) RETURNS float8
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE b float8;
BEGIN
  FOREACH b IN ARRAY bounds LOOP
    IF a BETWEEN b - 2700 AND b + 300 THEN a := a + 3600; END IF;
  END LOOP;
  RETURN a;
END $$`;

/** Executes a seed plan, then VACUUM ANALYZEs every table so plans and index-only scans are realistic. */
export async function executeSeedPlan(
  sb: Sandbox,
  plan: SeedPlan,
  catalog: CatalogSnapshot,
  onTable?: (table: string, rows: number, ms: number) => void
): Promise<SeedResult> {
  const t0 = performance.now();
  const perTableMs: Record<string, number> = {};
  await sb.exec(`SET session_replication_role = replica`);
  await sb.exec(QUIET_FN);
  try {
    for (const tp of plan.tables) {
      const s = performance.now();
      try {
        await sb.exec(tp.sql, { timeoutMs: config.sandbox.seedTimeoutMs });
      } catch (e) {
        throw new SeedError(tp.table.name, `Seeding ${tp.table.name} failed: ${(e as Error).message}`);
      }
      perTableMs[tp.table.name] = Math.round(performance.now() - s);
      onTable?.(tp.table.name, tp.rows, perTableMs[tp.table.name]);
    }
  } finally {
    await sb.exec(`DROP FUNCTION IF EXISTS sp_quiet_age(float8, float8[])`).catch(() => undefined);
    await sb.exec(`SET session_replication_role = DEFAULT`).catch(() => undefined);
  }
  for (const t of catalog.tables) await sb.exec(`VACUUM ANALYZE ${t.qualified}`, { timeoutMs: config.sandbox.seedTimeoutMs });
  const counts = await rowCounts(sb, catalog);
  return {
    rowsByTable: counts,
    totalRows: Object.values(counts).reduce((s, n) => s + n, 0),
    durationMs: Math.round(performance.now() - t0),
    perTableMs,
  };
}

export function describeSeedPlan(plan: SeedPlan, result?: SeedResult): string[] {
  return plan.tables.map((tp) => {
    const n = result?.rowsByTable[tp.table.name] ?? tp.rows;
    const cols = tp.columns
      .filter((c) => !/^(uuid keys|1–|text keys|deterministic uuid|synthetic text|unique)/.test(c.note))
      .slice(0, 4)
      .map((c) => `${c.column}: ${c.note}`)
      .join("; ");
    return `${tp.table.name} ${n.toLocaleString("en-US")} rows${cols ? ` — ${cols}` : ""}`;
  });
}
