import React from "react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import { formatNum } from "@/lib/utils";
import { AnimatedNumber, CrosshairRow, ScrollReveal } from "./ScrollPrimitives";

// Aggregates of the three recorded runs (src/lib/showcase). Nothing here is typed in by hand.
const REPORTS = PRESET_SCENARIOS.map((p) => p.report);
const sum = (pick: (r: (typeof REPORTS)[number]) => number) => REPORTS.reduce((n, r) => n + pick(r), 0);

const LOCKS_BEFORE = sum((r) => r.summary.locksEliminated);
const LOCKS_AFTER = sum((r) => r.remainingHazards ?? 0);
const PEAK_SPEEDUP = Math.max(...REPORTS.map((r) => r.summary.speedupMultiplier));
// Gate 2 hashes every READ of a workload against the migration as written, rewritten or not.
const READS = REPORTS.flatMap((r) => r.queryProofs.filter((q) => q.type === "READ"));
const MATCH_PCT = Math.round((READS.filter((q) => q.matched).length / READS.length) * 100);
// Per-audit figures only: the slowest run, the smallest and largest seed, the most tokens.
const SLOWEST_S = Math.max(...REPORTS.map((r) => r.totalDurationMs)) / 1000;
const ROWS_MIN = Math.min(...REPORTS.map((r) => r.rowsSeeded));
const ROWS_MAX = Math.max(...REPORTS.map((r) => r.rowsSeeded));
const ROWS_SPAN = ROWS_MIN === ROWS_MAX ? formatNum(ROWS_MAX) : `${formatNum(ROWS_MIN)}–${formatNum(ROWS_MAX)}`;
const TOKENS_MAX = Math.max(...REPORTS.map((r) => r.totalTokens));

const METRICS: { value: React.ReactNode; label: string }[] = [
  {
    value: (
      <>
        <AnimatedNumber target={LOCKS_BEFORE} />
        <span className="mx-[0.18em] text-fg-subtle">→</span>
        {LOCKS_AFTER}
      </>
    ),
    label: `blocking locks across the ${REPORTS.length} recorded migrations`,
  },
  {
    value: (
      <>
        <AnimatedNumber target={PEAK_SPEEDUP} decimals={Number.isInteger(PEAK_SPEEDUP) ? 0 : 1} delayMs={70} />×
      </>
    ),
    label: "peak read speedup, measured with EXPLAIN ANALYZE",
  },
  {
    value: (
      <>
        <AnimatedNumber target={MATCH_PCT} delayMs={140} />%
      </>
    ),
    label: `of the ${READS.length} workload reads return hash-identical rows after the patch`,
  },
  {
    value: (
      <>
        ≤ <AnimatedNumber target={SLOWEST_S} decimals={1} delayMs={210} /> s
      </>
    ),
    // Runs recorded on the deterministic engine used no tokens: the clause is left out then.
    label: `per recorded audit, each on ${ROWS_SPAN} seeded rows${TOKENS_MAX > 0 ? ` and ≤ ${formatNum(TOKENS_MAX)} LLM tokens` : ""}`,
  },
];

export function MetricsBand() {
  return (
    <section aria-label="Measured results of the recorded runs" className="relative border-b border-line">
      <div aria-hidden="true" className="blueprint-dots-soft" />
      <CrosshairRow position="top" />
      <CrosshairRow position="bottom" />

      <dl className="relative mx-auto grid max-w-7xl grid-cols-2 px-4 sm:px-6 lg:grid-cols-4 lg:px-8">
        {METRICS.map((metric, i) => (
          <div
            key={metric.label}
            className={[
              "flex min-w-0 flex-col-reverse justify-end gap-3 py-9 sm:py-11",
              i % 2 === 1 ? "border-l border-line pl-5 sm:pl-8" : "pr-5 sm:pr-8",
              i >= 2 ? "border-t border-line lg:border-t-0" : "",
              i === 2 ? "lg:border-l lg:pl-8" : "",
            ].join(" ")}
          >
            <ScrollReveal delay={i * 0.06} y={10} className="flex flex-col-reverse gap-3">
              <dt className="max-w-[15rem] text-[13px] leading-relaxed text-fg-muted sm:text-sm">
                {metric.label}
              </dt>
              <dd className="display-serif whitespace-nowrap text-[2.25rem] leading-none tracking-[-0.03em] [font-variant-numeric:lining-nums_tabular-nums] sm:text-[2.75rem]">
                {metric.value}
              </dd>
            </ScrollReveal>
          </div>
        ))}
      </dl>
    </section>
  );
}
