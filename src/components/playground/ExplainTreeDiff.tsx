"use client";

import React from "react";
import { useReducedMotion } from "motion/react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ExplainPlanNode, QueryEquivalence } from "@/lib/types";
import { cn, formatNum } from "@/lib/utils";

/** Milliseconds with enough digits to stay readable below 0.1 ms: 17.9 ms, 1.28 ms, 0.027 ms. */
function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms >= 10) return `${ms.toFixed(1)} ms`;
  if (ms >= 0.1) return `${ms.toFixed(2)} ms`;
  if (ms >= 0.001) return `${ms.toFixed(3)} ms`;
  return `${(ms * 1000).toFixed(2)} µs`;
}

/** Per-row write cost. Recorded in milliseconds, shown in microseconds below 0.1 ms: 0.0041 → 4.1 µs. */
function formatWriteCost(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 µs";
  if (ms >= 0.1) return formatMs(ms);
  return `${Number((ms * 1000).toFixed(ms >= 0.01 ? 1 : 2))} µs`;
}

/**
 * How the latency of a set of proofs was measured, read from their recorded method
 * ("… · latency: median of 3 EXPLAIN ANALYZE"). Null when it is missing or differs between them.
 */
function latencyMethod(queries: QueryEquivalence[]): string | null {
  const methods = new Set(queries.map((q) => q.method?.split("latency:")[1]?.split(",")[0]?.trim() ?? ""));
  const [only] = [...methods];
  return methods.size === 1 && only ? only.charAt(0).toUpperCase() + only.slice(1) : null;
}

const SEVERITY_TONE: Record<ExplainPlanNode["severity"], string> = {
  danger: "tone-bad",
  warning: "tone-amber",
  optimal: "tone-ok",
};

/** One plan node: a rule in its severity colour, then the node, its cost and its buffers. */
function PlanNode({ node, depth = 0 }: { node: ExplainPlanNode; depth?: number }) {
  return (
    <div className={cn("min-w-0", depth > 0 && "ml-3 border-l border-line pl-3")}>
      <div className={cn("relative mt-2 rounded-md py-1.5 pl-3 pr-1 font-mono-code text-xs", SEVERITY_TONE[node.severity])}>
        <span
          aria-hidden="true"
          className="absolute inset-y-1.5 left-0 w-0.5 rounded-full [background:var(--tone)]"
        />
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
            <span className="font-medium text-fg">{node.nodeType}</span>
            {node.relation && <span className="text-fg-subtle">on {node.relation}</span>}
          </div>
          <span className="tone-text shrink-0">{formatMs(node.actualTimeMs)}</span>
        </div>

        {node.indexName && <div className="wrap-anywhere mt-1 text-[11px] text-ok">using {node.indexName}</div>}

        {node.filter && <div className="wrap-anywhere mt-1 text-[11px] leading-relaxed text-fg-muted">{node.filter}</div>}

        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg-subtle">
          <span>rows {formatNum(node.actualRows)}</span>
          <span>hit {formatNum(node.sharedHitBlocks)}</span>
          <span className={node.sharedReadBlocks > 0 ? "text-bad" : undefined}>
            read {formatNum(node.sharedReadBlocks)} blk
          </span>
        </div>
      </div>

      {node.children?.map((child, i) => (
        <PlanNode key={`${child.nodeType}-${i}`} node={child} depth={depth + 1} />
      ))}
    </div>
  );
}

function PlanPane({ title, tree, tone }: { title: string; tree: ExplainPlanNode; tone: "tone-bad" | "tone-ok" }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-sunken">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
        <span className="text-xs font-medium text-fg">{title}</span>
        <span className={cn("tone-text font-mono-code text-xs", tone)}>{formatMs(tree.actualTimeMs)}</span>
      </div>
      <div className="px-3.5 pb-3.5 pt-1.5">
        <PlanNode node={tree} />
      </div>
    </div>
  );
}

export function ExplainTreeDiff({
  beforeTree,
  afterTree,
  queryProofs,
  targetQueryId,
}: {
  beforeTree: ExplainPlanNode;
  afterTree: ExplainPlanNode;
  queryProofs: QueryEquivalence[];
  /** The workload query both plans belong to (the slowest READ at baseline). */
  targetQueryId?: string;
}) {
  const reduceMotion = useReducedMotion();

  // READ latency (milliseconds per query) and WRITE cost (microseconds per row) are different
  // measurements on scales three orders of magnitude apart, so they never share an axis.
  const reads = queryProofs.filter((q) => q.type === "READ");
  const writes = queryProofs.filter((q) => q.type === "WRITE");
  const target = targetQueryId ? queryProofs.find((q) => q.queryId === targetQueryId) : undefined;
  const readMethod = latencyMethod(reads);
  const writeMethod = latencyMethod(writes);

  const chartData = reads.map((q) => ({
    name: q.queryId === targetQueryId ? `${q.queryId} · target` : q.queryId,
    Before: q.beforeMs,
    After: q.afterMs,
  }));

  return (
    <div className="space-y-4">
      {targetQueryId && (
        <p className="text-xs leading-relaxed text-fg-subtle">
          Plans of the target query, the slowest READ at baseline:{" "}
          <span className="font-mono-code font-medium text-fg">{targetQueryId}</span>
          {target ? <span className="text-fg-muted"> · {target.label}</span> : null}
        </p>
      )}

      {/* Execution plans, side by side (shown only when a READ query was benchmarked) */}
      {reads.length > 0 && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <PlanPane title="Before · EXPLAIN (ANALYZE, BUFFERS)" tree={beforeTree} tone="tone-bad" />
          <PlanPane title="After · patch applied" tree={afterTree} tone="tone-ok" />
        </div>
      )}

      {/* Read latency per workload query */}
      {reads.length > 0 && (
        <figure className="min-w-0 rounded-lg border border-line bg-sunken p-4">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-[13px] font-medium text-fg">Read latency, before and after</h3>
              <p className="mt-0.5 text-xs text-fg-subtle">
                {readMethod ?? "Execution time of each READ query"}, in milliseconds
              </p>
            </div>
            <div className="flex items-center gap-4 text-xs text-fg-muted" aria-hidden="true">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-fg-faint" />
                Before
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-accent" />
                After
              </span>
            </div>
          </div>

          <div className="h-[210px] w-full" aria-hidden="true">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={chartData}
                margin={{ top: 20, right: 12, left: -12, bottom: 0 }}
                accessibilityLayer={false}
              >
                <CartesianGrid stroke="var(--line)" vertical={false} />
                <XAxis
                  dataKey="name"
                  stroke="var(--fg-subtle)"
                  tick={{ fill: "var(--fg-subtle)", fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                />
                <YAxis
                  stroke="var(--fg-subtle)"
                  tick={{ fill: "var(--fg-subtle)", fontSize: 11 }}
                  tickLine={false}
                  axisLine={false}
                  unit="ms"
                />
                <Tooltip
                  cursor={{ fill: "var(--chart-cursor)" }}
                  contentStyle={{
                    backgroundColor: "var(--overlay)",
                    border: "1px solid var(--line-strong)",
                    borderRadius: "8px",
                    fontSize: "12px",
                    color: "var(--fg)",
                    boxShadow: "var(--elev-pop)",
                  }}
                  labelStyle={{ color: "var(--fg)", fontWeight: 500 }}
                />
                {/* Values are printed on the bars so nothing depends on hover; minPointSize
                    keeps a bar visible when the patched query is far faster than the baseline */}
                <Bar
                  dataKey="Before"
                  fill="var(--fg-faint)"
                  radius={[3, 3, 0, 0]}
                  maxBarSize={38}
                  minPointSize={2}
                  isAnimationActive={!reduceMotion}
                  label={{ position: "top", fill: "var(--fg-muted)", fontSize: 10 }}
                />
                <Bar
                  dataKey="After"
                  fill="var(--accent)"
                  radius={[3, 3, 0, 0]}
                  maxBarSize={38}
                  minPointSize={2}
                  isAnimationActive={!reduceMotion}
                  label={{ position: "top", fill: "var(--fg-muted)", fontSize: 10 }}
                />
              </BarChart>
            </ResponsiveContainer>
          </div>

          {/* Same numbers for screen readers; the bars above are decorative for them */}
          <figcaption className="sr-only">
            Execution time per READ query, before and after the patch.{" "}
            {reads.map((q) => `${q.queryId}: ${q.beforeMs} ms before, ${q.afterMs} ms after.`).join(" ")}
          </figcaption>
        </figure>
      )}

      {/* Write cost per row: its own scale and its own method, so it is listed, not charted */}
      {writes.length > 0 && (
        <div className="min-w-0 rounded-lg border border-line bg-sunken p-4">
          <h3 className="text-[13px] font-medium text-fg">Write cost per row, before and after</h3>
          <p className="mt-0.5 text-xs leading-relaxed text-fg-subtle">
            {writeMethod ?? "Per-row executor cost of each WRITE statement, replayed in the sandbox"}
          </p>
          <dl className="mt-3 divide-y divide-line border-t border-line">
            {writes.map((q) => (
              <div
                key={q.queryId}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2.5 text-xs last:pb-0"
              >
                <dt className="min-w-0">
                  <span className="font-mono-code font-medium text-fg">{q.queryId}</span>
                  <span className="wrap-anywhere ml-2 text-fg-subtle">{q.label}</span>
                </dt>
                <dd className="whitespace-nowrap font-mono-code text-fg">
                  <span className="text-fg-muted">{formatWriteCost(q.beforeMs)} →</span> {formatWriteCost(q.afterMs)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </div>
  );
}
