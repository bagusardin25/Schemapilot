"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  ArrowUpRight,
  CheckCircle2,
  Pause,
  Play,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { getPresetById } from "@/lib/presets";
import { formatNum } from "@/lib/utils";

// Receipts are read from the presets' recorded runs (src/lib/showcase).
const FLASH = getPresetById("flash-sale-lock");
const SAAS = getPresetById("saas-analytics-bottleneck");
const LEDGER = getPresetById("fintech-ledger-migration");
const SAAS_FIRST_WRITE = SAAS.report.iterationHistory?.[0]?.gates.find((g) => g.gate === "workload_benchmark")?.metrics
  .writeOverheadPct as number | undefined;
const SAAS_DIGEST = SAAS.report.queryProofs.find((q) => q.type === "READ");
const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}%`;

const PROOF_RECEIPTS = [
  {
    tag: "FLASH SALE PR #418",
    metric: FLASH.headlineMetric,
    detail: `Shared buffers dropped ${FLASH.report.summary.bufferReductionPct}% · ${FLASH.report.summary.locksEliminated} lock hazards removed (CONCURRENTLY, NOT VALID, lock_timeout).`,
  },
  {
    tag: "SAAS ANALYTICS PR #209",
    metric: SAAS.headlineMetric,
    detail:
      SAAS.report.iterations > 1 && SAAS_FIRST_WRITE !== undefined
        ? `Iteration 1 rejected at ${signed(SAAS_FIRST_WRITE)} write cost -> ${SAAS.report.droppedIndexes?.length ?? 0} naive indexes consolidated to ${signed(SAAS.report.summary.writeOverheadPct)}.`
        : `Verified with ${signed(SAAS.report.summary.writeOverheadPct)} write cost.`,
  },
  {
    tag: "FINTECH LEDGER PR #904",
    metric: LEDGER.headlineMetric,
    detail: "Converted the full-table-rewrite ALTER TYPE into Expand (shadow column + trigger) -> Backfill -> Contract.",
  },
  {
    tag: "SEMANTIC EQUIVALENCE",
    metric: "SHA-256 Exact Match",
    detail: `${SAAS_DIGEST?.beforeHash.slice(0, 16) ?? ""}... identical before and after across ${formatNum(SAAS.report.rowsSeeded)} seeded rows.`,
  },
  {
    tag: "RESILIENT FALLBACK",
    metric: "Gemini 4 <-> GPT-6",
    detail: "Zod v4 strict schemas + automatic provider failover recorded in live SSE trace.",
  },
  {
    tag: "ROLLBACK VERIFIED",
    metric: "Lossless Undo Tested",
    detail: "Every approved migration executes Expand -> Contract -> Rollback inside PGlite.",
  },
];

const ECOSYSTEM_BADGES = [
  "PostgreSQL 16 / 17",
  "@electric-sql/pglite 0.6",
  "Prisma Migrate (.sql)",
  "Drizzle Kit Migrations",
  "TypeORM / Knex",
  "Python Alembic Raw SQL",
  "GitHub Public PR Diffs",
  "Next.js 16.5 + React 19.3",
  "Vercel AI SDK 7.1",
  "Zod 4.6 Strict Schemas",
  "EXPLAIN (ANALYZE, BUFFERS)",
  "Expand-Contract Zero-Downtime",
];

/** Each track renders its list twice for a seamless loop; the copy is hidden from assistive tech. */
const LOOP_COPIES = [false, true] as const;

export function ProofMarqueeSection() {
  const [paused, setPaused] = useState(false);

  return (
    <section className="relative py-20 sm:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <p className="eyebrow text-amber">Verified Receipts &amp; Ecosystem</p>
          <h2 className="metallic-heading mt-3 text-[28px] font-bold leading-tight sm:text-[40px]">
            Deterministic Proof, Not LLM Guesswork
          </h2>
        </div>

        {/* Moving content needs a stop control (also pauses on hover) */}
        <div className="mt-8 flex justify-center motion-reduce:hidden sm:justify-end">
          <button
            type="button"
            onClick={() => setPaused((value) => !value)}
            className="btn-secondary min-h-9 px-3.5 py-1.5 text-xs"
          >
            {paused ? (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            ) : (
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>{paused ? "Play receipts ticker" : "Pause receipts ticker"}</span>
          </button>
        </div>
      </div>

      {/* Dual-Row Pure-CSS Infinite Marquee */}
      <div
        data-paused={paused}
        className="marquee-wrapper relative mt-5 space-y-4 overflow-hidden py-1 [mask-image:linear-gradient(to_right,transparent,black_8%,black_92%,transparent)]"
      >
        {/* Row 1: Proof Cards Left */}
        <div className="marquee-track-left">
          {LOOP_COPIES.map((isCopy) => (
            <ul key={String(isCopy)} aria-hidden={isCopy || undefined} className="flex shrink-0">
              {PROOF_RECEIPTS.map((item) => (
                <li
                  key={item.tag}
                  className="mr-4 w-[300px] shrink-0 rounded-2xl border border-line-strong bg-surface/85 p-5 shadow-card backdrop-blur-sm sm:w-[360px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono-code text-[11px] font-bold tracking-wider text-violet">
                      {item.tag}
                    </span>
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-ok" aria-hidden="true" />
                  </div>
                  <div className="mt-2 font-display text-lg font-bold text-fg">{item.metric}</div>
                  <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">{item.detail}</p>
                </li>
              ))}
            </ul>
          ))}
        </div>

        {/* Row 2: Ecosystem Chips Right */}
        <div className="marquee-track-right">
          {LOOP_COPIES.map((isCopy) => (
            <ul key={String(isCopy)} aria-hidden={isCopy || undefined} className="flex shrink-0">
              {ECOSYSTEM_BADGES.map((badge) => (
                <li
                  key={badge}
                  className="mr-3 inline-flex shrink-0 items-center gap-2 rounded-full border border-line-strong bg-surface/90 px-4 py-2 font-mono-code text-xs font-medium text-fg-muted"
                >
                  <ShieldCheck className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
                  <span>{badge}</span>
                </li>
              ))}
            </ul>
          ))}
        </div>
      </div>

      {/* Rounded Cosmic CTA Band — stays night-themed in both modes */}
      <div className="mx-auto mt-24 max-w-5xl px-4 sm:px-6 lg:px-8">
        <div
          data-theme="dark"
          className="relative overflow-hidden rounded-[40px] border border-line-strong bg-gradient-to-b from-[#151226] via-[#0d0d13] to-[#08080c] px-6 py-14 text-center shadow-[0_36px_90px_-40px_rgb(46_28_120/0.75)] sm:rounded-[64px] sm:px-14 sm:py-16"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-24 left-1/2 h-64 w-[480px] max-w-full -translate-x-1/2 rounded-full bg-[#5522DF]/35 blur-[90px]"
          />
          <div className="relative z-10">
            <span className="tinted tone-amber tone-text inline-flex items-center gap-1.5 rounded-full px-3 py-1 font-mono-code text-[11px] font-bold uppercase tracking-wider">
              <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
              Zero Login Required · Guest Sandbox Active
            </span>
            <h2 className="mt-5 font-display text-3xl font-bold text-fg sm:text-4xl">
              Watch 5 Agents Prove a Migration Live
            </h2>
            <p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-fg-muted sm:text-base">
              Pick one of our 3 real production disasters — or paste your own PostgreSQL migration
              or public GitHub PR URL — and inspect live EXPLAIN benchmarks in seconds.
            </p>
            <div className="mt-8 flex flex-col items-stretch justify-center gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
              <Link
                href="/playground"
                className="primary-cta inline-flex min-h-12 items-center justify-center gap-2.5 px-7 py-3.5 text-sm"
              >
                <Terminal className="h-4 w-4" aria-hidden="true" />
                <span>Open Audit Playground</span>
                <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
              </Link>
              <Link
                href="/architecture"
                className="btn-secondary min-h-12 rounded-2xl px-6 py-3.5 text-sm"
              >
                Inspect 35% Architecture Deep-Dive
              </Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
