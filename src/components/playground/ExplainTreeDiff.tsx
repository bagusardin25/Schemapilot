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
          <span className="tone-text shrink-0">{node.actualTimeMs.toFixed(1)} ms</span>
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
        <span className={cn("tone-text font-mono-code text-xs", tone)}>{tree.actualTimeMs.toFixed(1)} ms</span>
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
    <div className="space-y-4">
      {/* Execution plans, side by side */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <PlanPane title="Before · EXPLAIN (ANALYZE, BUFFERS)" tree={beforeTree} tone="tone-bad" />
        <PlanPane title="After · verified patch" tree={afterTree} tone="tone-ok" />
      </div>

      {/* Read and write latency per workload query */}
      <figure className="min-w-0 rounded-lg border border-line bg-sunken p-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-[13px] font-medium text-fg">Workload latency, before and after</h3>
            <p className="mt-0.5 text-xs text-fg-subtle">
              Median execution time in milliseconds across 3 sandbox runs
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
              {/* Values are printed on the bars so nothing depends on hover */}
              <Bar
                dataKey="Before"
                fill="var(--fg-faint)"
                radius={[3, 3, 0, 0]}
                maxBarSize={38}
                isAnimationActive={!reduceMotion}
                label={{ position: "top", fill: "var(--fg-muted)", fontSize: 10 }}
              />
              <Bar
                dataKey="After"
                fill="var(--accent)"
                radius={[3, 3, 0, 0]}
                maxBarSize={38}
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
