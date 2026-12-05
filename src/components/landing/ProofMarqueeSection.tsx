"use client";

import React, { useRef } from "react";
import Link from "next/link";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { ArrowRight, Check } from "lucide-react";
import { getPresetById } from "@/lib/presets";
import { formatNum } from "@/lib/utils";

gsap.registerPlugin(useGSAP, ScrollTrigger);

// Receipts read directly from the recorded PGlite runs (src/lib/showcase).
const FLASH = getPresetById("flash-sale-lock");
const SAAS = getPresetById("saas-analytics-bottleneck");
const LEDGER = getPresetById("fintech-ledger-migration");

const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n)}%`;

// Gate 2 of the SaaS run: how many READ result sets hashed identically.
const SAAS_READS = SAAS.report.queryProofs.filter((q) => q.type === "READ");
const SAAS_READS_MATCHED = SAAS_READS.filter((q) => q.matched).length;
// Optimizer drafts of the SaaS run that a gate rejected before the verified one.
const SAAS_REJECTED_ITERATIONS = (SAAS.report.iterationHistory ?? []).filter((i) => !i.passed).length;

const VERIFIED_RECEIPTS = [
  {
    id: FLASH.id,
    reportId: FLASH.report.id,
    prTag: "PR #418 · E-commerce checkout",
    title: FLASH.shortTitle,
    headline: `${FLASH.report.summary.speedupMultiplier}×`,
    subMetric: `${FLASH.report.summary.beforeReadMs} ms → ${FLASH.report.summary.afterReadMs} ms`,
    stats: [
      { label: "Buffers reduced", value: `−${FLASH.report.summary.bufferReductionPct}%` },
      { label: "Lock hazards", value: `${FLASH.report.summary.locksEliminated} → ${FLASH.report.remainingHazards ?? 0}` },
      { label: "Rows seeded", value: formatNum(FLASH.report.rowsSeeded) },
    ],
    note: "Converted a blocking CHECK and a non-concurrent index into expand–contract with a verified rollback.",
  },
  {
    id: SAAS.id,
    reportId: SAAS.report.id,
    prTag: "PR #209 · Multi-tenant analytics",
    title: SAAS.shortTitle,
    headline: `${SAAS.report.summary.speedupMultiplier}×`,
    subMetric: `${SAAS.report.summary.beforeReadMs} ms → ${SAAS.report.summary.afterReadMs} ms`,
    stats: [
      { label: "Write overhead", value: signed(SAAS.report.summary.writeOverheadPct) },
      { label: "Iterations", value: `${SAAS.report.iterations} · ${SAAS_REJECTED_ITERATIONS} rejected` },
      { label: "SHA-256 match", value: `${SAAS_READS_MATCHED}/${SAAS_READS.length} reads` },
    ],
    note: "Rejected the over-indexed draft in iteration 1, rewrote a non-sargable DATE() filter and proved an exact rowset match.",
  },
  {
    id: LEDGER.id,
    reportId: LEDGER.report.id,
    prTag: "PR #904 · Fintech settlement",
    title: LEDGER.shortTitle,
    headline: `${LEDGER.report.summary.locksEliminated} → ${LEDGER.report.remainingHazards ?? 0}`,
    subMetric: `lock hazards · ${LEDGER.report.summary.speedupMultiplier}× read speedup`,
    stats: [
      { label: "Table rewrite", value: "Eliminated" },
      { label: "Write overhead", value: signed(LEDGER.report.summary.writeOverheadPct) },
      { label: "Rows seeded", value: formatNum(LEDGER.report.rowsSeeded) },
    ],
    note: "Replaced an ALTER COLUMN TYPE rewrite with a shadow column, sync trigger, batched backfill and atomic swap.",
  },
];

export function ProofMarqueeSection() {
  const sectionRef = useRef<HTMLElement>(null);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.from(".receipt-reveal", {
          y: 12,
          opacity: 0,
          duration: 0.6,
          stagger: 0.08,
          ease: "power2.out",
          scrollTrigger: {
            trigger: sectionRef.current,
            start: "top 80%",
            once: true,
          },
        });
      });
    },
    { scope: sectionRef }
  );

  return (
    <section ref={sectionRef} className="relative py-24 sm:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
          <div>
            <p className="eyebrow text-fg-subtle">Receipts</p>
            <h2 className="display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
              Deterministic benchmarks, not guesswork.
            </h2>
          </div>
          <Link
            href="/scenarios"
            className="group inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded text-sm font-medium text-fg sm:mb-1.5"
          >
            <span className="link-quiet">Explore all scenarios</span>
            <ArrowRight
              className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
              aria-hidden="true"
            />
          </Link>
        </div>

        {/* Three recorded receipts */}
        <div className="mt-12 grid grid-cols-1 gap-5 lg:grid-cols-3">
          {VERIFIED_RECEIPTS.map((receipt) => (
            <article key={receipt.id} className="receipt-reveal card flex min-w-0 flex-col">
              <div className="flex-1 p-6">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[13px] text-fg-subtle">{receipt.prTag}</span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-[13px] font-medium text-ok">
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Pass
                  </span>
                </div>

                <h3 className="mt-5 text-[17px] font-medium tracking-[-0.01em] text-fg">
                  {receipt.title}
                </h3>

                <p className="mt-4 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="display-serif text-[2.75rem] leading-none tracking-[-0.025em] [font-variant-numeric:lining-nums_tabular-nums]">
                    {receipt.headline}
                  </span>
                  <span className="font-mono-code text-xs text-fg-muted">{receipt.subMetric}</span>
                </p>

                <p className="mt-4 text-sm leading-relaxed text-fg-muted">{receipt.note}</p>
              </div>

              <dl className="grid grid-cols-3 gap-3 border-t border-dashed border-line-strong px-6 py-4">
                {receipt.stats.map((st) => (
                  <div key={st.label} className="min-w-0">
                    <dt className="text-xs text-fg-subtle">{st.label}</dt>
                    <dd className="mt-1 font-mono-code text-[13px] text-fg">{st.value}</dd>
                  </div>
                ))}
              </dl>

              <div className="flex items-center justify-between gap-3 border-t border-line bg-sunken px-6 py-3.5 text-[13px]">
                <Link
                  href={`/reports/${receipt.reportId}`}
                  className="inline-flex min-h-8 items-center rounded text-fg-muted transition-colors hover:text-fg"
                >
                  View proof report
                  <span className="sr-only">: {receipt.title}</span>
                </Link>
                <Link
                  href={`/playground?preset=${receipt.id}&autorun=1`}
                  className="group inline-flex min-h-8 items-center gap-1.5 rounded font-medium text-fg"
                >
                  <span className="link-quiet">Run it live</span>
                  <span className="sr-only">: {receipt.title}</span>
                  <ArrowRight
                    className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </Link>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}
