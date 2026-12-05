import type { ExplainPlanNode } from "@/lib/types";
import type { Sandbox } from "../sandbox/client";
import { tokenize } from "../sql/parser";
import type { WorkloadQuery } from "../sql/workload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type RawPlan = Record<string, any>;

export interface ReadMeasurement {
  queryId: string;
  ok: boolean;
  error?: string;
  medianMs: number;
  runsMs: number[];
  planningMs: number;
  sharedHit: number;
  sharedRead: number;
  buffers: number;
  rows: number;
  rootNodeType: string;
  /** Short plan shape, e.g. "Limit ← Sort ← Seq Scan on orders". */
  shape: string;
  indexesUsed: string[];
  seqScans: { relation: string; rows: number }[];
  tree: ExplainPlanNode | null;
  /** Trimmed JSON plan for agent context. */
  compactPlan?: unknown;
}

export interface WriteMeasurement {
  queryId: string;
  ok: boolean;
  error?: string;
  errorCode?: string;
  mode: "batched" | "single";
  batchRows: number;
  /** Median statement execution time (ms). */
  medianMs: number;
  /** Mean of the fastest three statement times (ms) — the noise-robust cost estimate. */
  lowMs: number;
  /** Cost per written row derived from `lowMs` (ms). */
  perRowMs: number;
  runsMs: number[];
  buffersPerRow: number;
  affectedRows: number;
}

const WORST = { optimal: 0, warning: 1, danger: 2 } as const;
type Sev = keyof typeof WORST;
const worst = (a: Sev, b: Sev): Sev => (WORST[a] >= WORST[b] ? a : b);

function nodeLabel(p: RawPlan): string {
  let t: string = p["Node Type"];
  if (t === "Aggregate") {
    t = p.Strategy === "Hashed" ? "HashAggregate" : p.Strategy === "Sorted" ? "GroupAggregate" : p.Strategy === "Mixed" ? "MixedAggregate" : "Aggregate";
  }
  if (t === "Sort" && p["Sort Method"]) t = `Sort (${p["Sort Method"]})`;
  if ((t === "Index Scan" || t === "Index Only Scan") && p["Scan Direction"] === "Backward") t += " Backward";
  if (p["Parent Relationship"] === "SubPlan" || p["Parent Relationship"] === "InitPlan") {
    t = `${p["Subplan Name"] ?? p["Parent Relationship"]} → ${t}`;
  }
  return t;
}

function condText(p: RawPlan): string | undefined {
  const parts: string[] = [];
  for (const key of ["Index Cond", "Recheck Cond", "Hash Cond", "Merge Cond", "Join Filter", "Filter"]) {
    if (p[key]) parts.push(`${key}: ${p[key]}`);
  }
  if (p["Rows Removed by Filter"]) parts.push(`Rows Removed by Filter: ${p["Rows Removed by Filter"] * (p["Actual Loops"] ?? 1)}`);
  if (p["Heap Fetches"] !== undefined && p["Node Type"] === "Index Only Scan") parts.push(`Heap Fetches: ${p["Heap Fetches"]}`);
  if (!parts.length) return undefined;
  const s = parts.join(" · ");
  return s.length > 220 ? `${s.slice(0, 217)}…` : s;
}

function ownSeverity(p: RawPlan, rootMs: number): Sev | null {
  const type: string = p["Node Type"];
  const loops = p["Actual Loops"] ?? 1;
  const removed = (p["Rows Removed by Filter"] ?? 0) * loops;
  const scanned = (p["Actual Rows"] ?? 0) * loops + removed;
  const ms = (p["Actual Total Time"] ?? 0) * loops;
  if (type === "Seq Scan") return scanned >= 5000 ? "danger" : scanned >= 1000 ? "warning" : "optimal";
  if (type === "Sort") {
    if (p["Sort Space Type"] === "Disk") return "danger";
    return rootMs > 1 && ms > rootMs * 0.3 ? "warning" : "optimal";
  }
  if (type === "Bitmap Heap Scan") {
    const lost = ((p["Rows Removed by Index Recheck"] ?? 0) + (p["Rows Removed by Filter"] ?? 0)) * loops;
    return lost > 5000 ? "warning" : "optimal";
  }
  if (type === "Index Scan" || type === "Index Only Scan" || type === "Bitmap Index Scan") {
    if (removed > 5000 || (p["Heap Fetches"] ?? 0) * loops > 5000) return "warning";
    if (type !== "Bitmap Index Scan" && loops > 1 && scanned > 20_000) return "warning";
    return "optimal";
  }
  return null;
}

export function toPlanTree(p: RawPlan, rootMs: number): ExplainPlanNode {
  const loops = p["Actual Loops"] ?? 1;
  const children = (p.Plans ?? []).map((c: RawPlan) => toPlanTree(c, rootMs));
  const own = ownSeverity(p, rootMs);
  let severity: Sev = own ?? "optimal";
  if (own === null) for (const c of children) severity = worst(severity, c.severity);
  return {
    nodeType: nodeLabel(p),
    relation: p["Relation Name"],
    indexName: p["Index Name"],
    actualTimeMs: Math.round((p["Actual Total Time"] ?? 0) * loops * 1000) / 1000,
    actualRows: Math.round((p["Actual Rows"] ?? 0) * loops),
    sharedHitBlocks: p["Shared Hit Blocks"] ?? 0,
    sharedReadBlocks: p["Shared Read Blocks"] ?? 0,
    filter: condText(p),
    severity,
    children: children.length ? children : undefined,
  };
}

function collect(p: RawPlan, acc: { indexes: Set<string>; seq: { relation: string; rows: number }[] }) {
  if (p["Index Name"]) acc.indexes.add(p["Index Name"]);
  if (p["Node Type"] === "Seq Scan") {
    const loops = p["Actual Loops"] ?? 1;
    acc.seq.push({ relation: p["Relation Name"], rows: ((p["Actual Rows"] ?? 0) + (p["Rows Removed by Filter"] ?? 0)) * loops });
  }
  for (const c of p.Plans ?? []) collect(c, acc);
}

function shapeOf(p: RawPlan, depth = 0): string {
  const label = `${nodeLabel(p)}${p["Relation Name"] ? ` on ${p["Relation Name"]}` : ""}${p["Index Name"] ? ` using ${p["Index Name"]}` : ""}`;
  const kids: RawPlan[] = p.Plans ?? [];
  if (!kids.length || depth > 3) return label;
  return `${label} ← ${kids.map((k) => shapeOf(k, depth + 1)).join(" + ")}`;
}

function compact(p: RawPlan, depth = 0): unknown {
  const keep = ["Node Type", "Relation Name", "Index Name", "Alias", "Strategy", "Sort Key", "Index Cond", "Filter", "Hash Cond", "Join Type", "Actual Rows", "Actual Loops", "Actual Total Time", "Rows Removed by Filter", "Shared Hit Blocks", "Shared Read Blocks", "Subplan Name", "Group Key"];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (p[k] !== undefined) out[k] = p[k];
  if (p.Plans?.length && depth < 6) out.Plans = p.Plans.map((c: RawPlan) => compact(c, depth + 1));
  return out;
}

async function explainOnce(sb: Sandbox, sql: string): Promise<RawPlan> {
  const res = await sb.query<Record<string, unknown>>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`);
  const cell = Object.values(res.rows[0] ?? {})[0];
  const parsed = typeof cell === "string" ? JSON.parse(cell) : cell;
  return (Array.isArray(parsed) ? parsed[0] : parsed) as RawPlan;
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** READ benchmark: one warm-up, then the median of `runs` EXPLAIN (ANALYZE, BUFFERS) executions. */
export async function measureRead(sb: Sandbox, queryId: string, sql: string, runs = 3): Promise<ReadMeasurement> {
  try {
    await explainOnce(sb, sql);
    const samples: RawPlan[] = [];
    for (let i = 0; i < runs; i++) samples.push(await explainOnce(sb, sql));
    const sorted = [...samples].sort((a, b) => a["Execution Time"] - b["Execution Time"]);
    const med = sorted[Math.floor(sorted.length / 2)];
    const plan: RawPlan = med.Plan;
    const acc = { indexes: new Set<string>(), seq: [] as { relation: string; rows: number }[] };
    collect(plan, acc);
    const hit = plan["Shared Hit Blocks"] ?? 0;
    const read = plan["Shared Read Blocks"] ?? 0;
    return {
      queryId,
      ok: true,
      medianMs: round3(median(samples.map((s) => s["Execution Time"]))),
      runsMs: samples.map((s) => round3(s["Execution Time"])),
      planningMs: round3(med["Planning Time"] ?? 0),
      sharedHit: hit,
      sharedRead: read,
      buffers: hit + read,
      rows: plan["Actual Rows"] ?? 0,
      rootNodeType: nodeLabel(plan),
      shape: shapeOf(plan),
      indexesUsed: [...acc.indexes],
      seqScans: acc.seq,
      tree: toPlanTree(plan, med["Execution Time"] ?? 0),
      compactPlan: compact(plan),
    };
  } catch (e) {
    return {
      queryId,
      ok: false,
      error: (e as Error).message,
      medianMs: 0,
      runsMs: [],
      planningMs: 0,
      sharedHit: 0,
      sharedRead: 0,
      buffers: 0,
      rows: 0,
      rootNodeType: "error",
      shape: "error",
      indexesUsed: [],
      seqScans: [],
      tree: null,
    };
  }
}

function round3(n: number) {
  return Math.round(n * 1000) / 1000;
}

export const WRITE_BATCH = 500;

/**
 * Rewrites a single-row `INSERT ... VALUES (...)` into an INSERT ... SELECT over
 * generate_series so per-row write cost can be measured above timer noise.
 */
export async function batchedInsert(q: WorkloadQuery, rows = WRITE_BATCH): Promise<string | null> {
  const n = q.node;
  if (q.kind !== "InsertStmt" || n.onConflictClause || n.withClause) return null;
  const values = n.selectStmt?.SelectStmt?.valuesLists;
  if (!values || values.length !== 1) return null;
  if (JSON.stringify(values).includes("SetToDefault")) return null;
  const toks = await tokenize(q.sql);
  const vi = toks.findIndex((t) => t.keyword === "VALUES");
  if (vi < 0 || toks[vi + 1]?.text !== "(") return null;
  let depth = 0;
  let close = -1;
  for (let i = vi + 1; i < toks.length; i++) {
    if (toks[i].text === "(") depth++;
    else if (toks[i].text === ")") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return null;
  const inner = q.sql.slice(toks[vi + 1].end, toks[close].start);
  const prefix = q.sql.slice(0, toks[vi].start).trimEnd();
  const suffix = q.sql.slice(toks[close].end).trim();
  return `${prefix} SELECT ${inner} FROM generate_series(1, ${rows}) AS sp_g${suffix ? ` ${suffix}` : ""}`;
}

/** Mean of the fastest k samples: sandbox noise (JIT tier-up, GC, scheduling) only ever adds time. */
export function lowMean(xs: number[], k = 3): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b).slice(0, Math.max(1, Math.min(k, xs.length)));
  return s.reduce((a, b) => a + b, 0) / s.length;
}

/**
 * WRITE benchmark inside SAVEPOINT/ROLLBACK so the dataset never changes. Batched mode
 * (500 rows per statement) when the statement is a single-row INSERT; otherwise single
 * executions. The cost estimate is the mean of the fastest three runs (`lowMs`); the median
 * is kept for display. `inTransaction` runs inside the caller's open transaction (what-if).
 */
export async function measureWrite(
  sb: Sandbox,
  q: WorkloadQuery,
  opts: { batch?: number; warm?: number; runs?: number; inTransaction?: boolean; mode?: "batched" | "single" } = {}
): Promise<WriteMeasurement> {
  const batchRows = opts.batch ?? WRITE_BATCH;
  const batched = opts.mode === "single" ? null : await batchedInsert(q, batchRows);
  const attempt = async (sql: string, warm: number, runs: number) => {
    const times: number[] = [];
    let buffers = 0;
    let affected = 0;
    if (!opts.inTransaction) await sb.exec("BEGIN");
    try {
      for (let i = 0; i < warm + runs; i++) {
        await sb.exec("SAVEPOINT sp_bench");
        let plan: RawPlan;
        try {
          plan = await explainOnce(sb, sql);
        } finally {
          await sb.exec("ROLLBACK TO SAVEPOINT sp_bench").catch(() => undefined);
        }
        if (i >= warm) {
          times.push(plan["Execution Time"]);
          buffers += (plan.Plan?.["Shared Hit Blocks"] ?? 0) + (plan.Plan?.["Shared Read Blocks"] ?? 0);
          affected = plan.Plan?.["Actual Rows"] ?? affected;
        }
      }
    } finally {
      if (!opts.inTransaction) await sb.exec("ROLLBACK").catch(() => undefined);
    }
    return { times, buffers: buffers / Math.max(1, runs), affected };
  };
  const fail = (e: unknown, mode: "batched" | "single"): WriteMeasurement => ({
    queryId: q.id,
    ok: false,
    error: (e as Error).message,
    errorCode: (e as { code?: string }).code,
    mode,
    batchRows: 1,
    medianMs: 0,
    lowMs: 0,
    perRowMs: 0,
    runsMs: [],
    buffersPerRow: 0,
    affectedRows: 0,
  });

  if (batched) {
    try {
      const r = await attempt(batched, opts.warm ?? 3, opts.runs ?? 9);
      const low = lowMean(r.times);
      return {
        queryId: q.id,
        ok: true,
        mode: "batched",
        batchRows,
        medianMs: round3(median(r.times)),
        lowMs: round3(low),
        perRowMs: low / batchRows,
        runsMs: r.times.map(round3),
        buffersPerRow: r.buffers / batchRows,
        affectedRows: 1,
      };
    } catch (e) {
      // A forced mode must stay comparable with the measurement it is paired with.
      if (opts.mode === "batched") return fail(e, "batched");
      // Unique constraints reject repeated literal rows (23505): replay single statements.
      const single = await attemptSingle();
      return single.ok || (e as { code?: string }).code === "23505" ? single : fail(e, "batched");
    }
  }
  return attemptSingle();

  async function attemptSingle(): Promise<WriteMeasurement> {
    try {
      const r = await attempt(q.sql, opts.warm ?? 3, Math.max(opts.runs ?? 0, 21));
      const low = lowMean(r.times, 5);
      return {
        queryId: q.id,
        ok: true,
        mode: "single",
        batchRows: 1,
        medianMs: round3(median(r.times)),
        lowMs: round3(low),
        perRowMs: low / Math.max(1, r.affected || 1),
        runsMs: r.times.map(round3),
        buffersPerRow: r.buffers,
        affectedRows: r.affected,
      };
    } catch (e) {
      return fail(e, "single");
    }
  }
}

/** Runs a WRITE once inside a savepoint to prove it still works on a schema; returns affected rows. */
export async function writeCompat(sb: Sandbox, sql: string): Promise<{ ok: boolean; affected: number; error?: string }> {
  await sb.exec("BEGIN");
  try {
    const res = await sb.exec(sql);
    const last = res[res.length - 1];
    return { ok: true, affected: last?.affectedRows || last?.rowCount || 0 };
  } catch (e) {
    return { ok: false, affected: 0, error: (e as Error).message };
  } finally {
    await sb.exec("ROLLBACK").catch(() => undefined);
  }
}
