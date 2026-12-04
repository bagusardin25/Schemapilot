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

const SEVERITY_TONE: Record<ExplainPlanNode["severity"], string> = {
  danger: "tone-bad",
  warning: "tone-amber",
  optimal: "tone-ok",
};

function PlanNodeCard({ node, depth = 0 }: { node: ExplainPlanNode; depth?: number }) {
  return (
    <div style={{ marginLeft: depth > 0 ? 16 : 0 }} className="mt-2 min-w-0 first:mt-0">
      <div
        className={cn(
          "tinted rounded-xl p-3 font-mono-code text-xs",
          SEVERITY_TONE[node.severity]
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2">
            <span className="font-bold text-fg">{node.nodeType}</span>
            {node.relation && <span className="text-fg-muted">on {node.relation}</span>}
          </div>
          <span className="tone-text rounded-full px-2 py-0.5 text-[11px] font-bold [background:color-mix(in_oklab,var(--tone)_20%,transparent)]">
            {node.actualTimeMs.toFixed(1)} ms
          </span>
        </div>

        {node.indexName && (
          <div className="wrap-anywhere mt-1 text-[11px] text-ok">using {node.indexName}</div>
        )}

        {node.filter && (
          <div className="wrap-anywhere mt-1 text-[11px] text-fg-muted">{node.filter}</div>
        )}

        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-fg-muted">
          <span>rows={formatNum(node.actualRows)}</span>
          <span>hit={formatNum(node.sharedHitBlocks)}</span>
          <span className={node.sharedReadBlocks > 0 ? "font-semibold text-bad" : "text-ok"}>
            read={formatNum(node.sharedReadBlocks)} blk
          </span>
        </div>
      </div>

      {node.children?.map((child, i) => (
        <PlanNodeCard key={`${child.nodeType}-${i}`} node={child} depth={depth + 1} />
      ))}
    </div>
  );
}

export function ExplainTreeDiff({
  beforeTree,
  afterTree,
  queryProofs,
}: {
  beforeTree: ExplainPlanNode;
  afterTree: ExplainPlanNode;
  queryProofs: QueryEquivalence[];
}) {
  const reduceMotion = useReducedMotion();

  const chartData = queryProofs.map((q) => ({
    name: `${q.queryId} (${q.type})`,
    Before: q.beforeMs,
    After: q.afterMs,
  }));

  return (
    <div className="space-y-5">
      {/* Side-by-Side Execution Plan Tree */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div className="min-w-0 rounded-xl border border-bad-solid/30 bg-sunken p-3.5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
            <span className="font-mono-code text-[11px] font-bold uppercase tracking-wider text-bad">
              BEFORE · Baseline EXPLAIN (ANALYZE, BUFFERS)
            </span>
            <span className="font-mono-code text-xs font-bold text-bad">
              {beforeTree.actualTimeMs.toFixed(1)} ms
            </span>
          </div>
          <PlanNodeCard node={beforeTree} />
        </div>

        <div className="min-w-0 rounded-xl border border-ok-solid/35 bg-sunken p-3.5">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
            <span className="font-mono-code text-[11px] font-bold uppercase tracking-wider text-ok">
              AFTER · Verified Patch EXPLAIN (ANALYZE, BUFFERS)
            </span>
            <span className="font-mono-code text-xs font-bold text-ok">
              {afterTree.actualTimeMs.toFixed(1)} ms
            </span>
          </div>
          <PlanNodeCard node={afterTree} />
        </div>
      </div>

      {/* Read vs Write Latency Tradeoff Chart (Recharts) */}
      <figure className="min-w-0 rounded-xl border border-line bg-sunken p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="font-display text-sm font-bold text-fg">
              Workload Latency Comparison (Read Speedup vs. Write Budget)
            </h3>
            <p className="font-mono-code text-[11px] text-fg-subtle">
              Median execution time in milliseconds across 3x PGlite runs
            </p>
          </div>
          <div className="flex items-center gap-4 font-mono-code text-[11px]" aria-hidden="true">
            <span className="inline-flex items-center gap-1.5 text-bad">
              <span className="h-2.5 w-2.5 rounded-sm bg-bad-solid" />
              Before (ms)
            </span>
            <span className="inline-flex items-center gap-1.5 text-ok">
              <span className="h-2.5 w-2.5 rounded-sm bg-ok-solid" />
              After (ms)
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
              <CartesianGrid stroke="var(--line)" strokeDasharray="3 3" />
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
                  borderRadius: "12px",
                  fontSize: "12px",
                  color: "var(--fg)",
                  boxShadow: "var(--elev-pop)",
                }}
                labelStyle={{ color: "var(--fg)", fontWeight: 700 }}
              />
              {/* Values are printed on the bars so nothing depends on hover */}
              <Bar
                dataKey="Before"
                fill="var(--bad-solid)"
                radius={[6, 6, 0, 0]}
                maxBarSize={42}
                isAnimationActive={!reduceMotion}
                label={{ position: "top", fill: "var(--fg-muted)", fontSize: 10 }}
              />
              <Bar
                dataKey="After"
                fill="var(--ok-solid)"
                radius={[6, 6, 0, 0]}
                maxBarSize={42}
                isAnimationActive={!reduceMotion}
                label={{ position: "top", fill: "var(--fg-muted)", fontSize: 10 }}
              />
            </BarChart>
          </ResponsiveContainer>
        </div>

        {/* Same numbers for screen readers; the bars above are decorative for them */}
        <figcaption className="sr-only">
          Median execution time per query, before and after the verified patch.{" "}
          {queryProofs
            .map((q) => `${q.queryId} (${q.type}): ${q.beforeMs} ms before, ${q.afterMs} ms after.`)
            .join(" ")}
        </figcaption>
      </figure>
    </div>
  );
}
