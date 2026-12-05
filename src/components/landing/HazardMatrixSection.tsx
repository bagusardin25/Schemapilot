"use client";

import React, { useRef, useState } from "react";
import Link from "next/link";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { LOCK_HAZARD_CHIPS, getPresetById } from "@/lib/presets";
import { cn } from "@/lib/utils";

gsap.registerPlugin(useGSAP, ScrollTrigger);

const FLASH = getPresetById("flash-sale-lock").report;
const SAAS = getPresetById("saas-analytics-bottleneck").report;
const LEDGER = getPresetById("fintech-ledger-migration").report;
const SAAS_Q1 = SAAS.queryProofs.find((q) => q.type === "READ") ?? SAAS.queryProofs[0];
const LEDGER_Q1 = LEDGER.queryProofs.find((q) => q.type === "READ") ?? LEDGER.queryProofs[0];

const PIPELINE_STEPS = [
  { id: "profiler", code: "01", label: "Profiler" },
  { id: "seeder", code: "02", label: "Seeder" },
  { id: "lock", code: "03", label: "Lock audit" },
  { id: "optimizer", code: "04", label: "Optimizer" },
  { id: "gates", code: "05", label: "Proof gates" },
  { id: "synth", code: "06", label: "Synthesizer" },
] as const;

type PipelineId = (typeof PIPELINE_STEPS)[number]["id"];

interface FailureDomain {
  id: string;
  code: string;
  title: string;
  subtitle: string;
  gate: string;
  interceptStep: PipelineId;
  interceptLabel: string;
  rejected: { status: string; reason: string; sql: string };
  verified: { status: string; reason: string; sql: string };
  proofSummary: string;
  presetHref: string;
}

const FAILURE_DOMAINS: FailureDomain[] = [
  {
    id: "blocking-locks",
    code: "01",
    title: "Blocking table locks",
    subtitle: "ACCESS EXCLUSIVE, non-concurrent indexes, unvalidated constraints",
    gate: "Gate 1",
    interceptStep: "lock",
    interceptLabel: "the lock auditor and gate 1",
    rejected: {
      status: "Rejected",
      reason: "ACCESS EXCLUSIVE lock blocks writes",
      sql: `ALTER TABLE orders
  ADD CONSTRAINT chk_positive_total CHECK (total_cents > 0);
CREATE INDEX idx_orders_status_created ON orders (status, created_at);`,
    },
    verified: {
      status: "Verified",
      reason: "Zero-downtime expand–contract",
      sql: `SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT chk_positive_total
  CHECK (total_cents > 0) NOT VALID;
CREATE INDEX CONCURRENTLY idx_orders_status_created
  ON orders (status, created_at);`,
    },
    proofSummary: `${FLASH.summary.locksEliminated} lock hazards → 0 · rollback replayed losslessly`,
    presetHref: "/playground?preset=flash-sale-lock",
  },
  {
    id: "table-rewrite",
    code: "02",
    title: "Full table rewrites",
    subtitle: "ALTER COLUMN TYPE, unsafe NOT NULL backfills on hot ledgers",
    gate: "Gate 1",
    interceptStep: "lock",
    interceptLabel: "the lock auditor and expand–contract",
    rejected: {
      status: "Rejected",
      reason: "Full table rewrite stalls the settlement ledger",
      sql: `ALTER TABLE ledger_entries
  ALTER COLUMN amount TYPE NUMERIC(18,2)
  USING (amount::NUMERIC / 100.0);`,
    },
    verified: {
      status: "Verified",
      reason: "Three-phase shadow column, trigger and swap",
      sql: `-- Phase 1 Expand: shadow column + sync trigger (0 rewrite)
-- Phase 2 Backfill: batched copy on unsettled rows
-- Phase 3 Contract: VALIDATE + atomic rename swap`,
    },
    proofSummary: `${LEDGER.summary.locksEliminated} hazards removed · ${LEDGER_Q1.beforeMs} ms → ${LEDGER_Q1.afterMs} ms read plan`,
    presetHref: "/playground?preset=fintech-ledger-migration",
  },
  {
    id: "semantic-drift",
    code: "03",
    title: "Semantic rewrite drift",
    subtitle: "LLM query rewrites that break NULL semantics or JOIN cardinality",
    gate: "Gate 2",
    interceptStep: "gates",
    interceptLabel: "gate 2, the SHA-256 rowset hash",
    rejected: {
      status: "Rejected",
      reason: "Rowset digest mismatch",
      sql: `-- Candidate rewrite changed NULL aggregation count
BEFORE: ${SAAS_Q1.beforeRows} rows · sha256 = ${SAAS_Q1.beforeHash.slice(0, 20)}...
DRAFT:  ${Math.max(SAAS_Q1.beforeRows - 1, 0)} rows · sha256 = 9f3c01e4a2b87d10c4... [DRIFT]`,
    },
    verified: {
      status: "Verified",
      reason: "0.00% semantic drift across the snapshot",
      sql: `-- Optimizer self-corrected predicate range
BEFORE: ${SAAS_Q1.beforeRows} rows · sha256 = ${SAAS_Q1.beforeHash.slice(0, 20)}...
AFTER:  ${SAAS_Q1.afterRows} rows · sha256 = ${SAAS_Q1.afterHash.slice(0, 20)}... [EXACT]`,
    },
    proofSummary: `Canonical SHA-256 identical across ${SAAS.rowsSeeded.toLocaleString("en-US")} seeded rows`,
    presetHref: "/playground?preset=saas-analytics-bottleneck",
  },
  {
    id: "write-amplification",
    code: "04",
    title: "Plan and write amplification",
    subtitle: "Seq Scan at 50k+ rows, non-sargable casts, over-indexed ingest",
    gate: "Gate 3",
    interceptStep: "optimizer",
    interceptLabel: "the optimizer and gate 3 (EXPLAIN)",
    rejected: {
      status: "Iteration 1 rejected",
      reason: "Four naive indexes blew the write budget",
      sql: `CREATE INDEX idx_ev_ws ON telemetry_events (workspace_id);
CREATE INDEX idx_ev_type ON telemetry_events (event_type);
CREATE INDEX idx_ev_created ON telemetry_events (created_at);
CREATE INDEX idx_ev_payload ON telemetry_events USING GIN (payload);`,
    },
    verified: {
      status: "Iteration 2 verified",
      reason: "Consolidated covering index and sargable rewrite",
      sql: `WHERE e.workspace_id = $1
  AND e.created_at >= CURRENT_DATE - INTERVAL '7 days'
-- ${SAAS.summary.beforeReadMs}ms -> ${SAAS.summary.afterReadMs}ms (${SAAS.summary.speedupMultiplier}x) · write delta ${SAAS.summary.writeOverheadPct >= 0 ? "+" : ""}${SAAS.summary.writeOverheadPct}%`,
    },
    proofSummary: `Bounded self-correction converged in ${SAAS.iterations} iterations, within the write budget`,
    presetHref: "/playground?preset=saas-analytics-bottleneck",
  },
];

const PANEL_ID = "failure-domain-panel";
const tabId = (id: string) => `failure-domain-tab-${id}`;

export function HazardMatrixSection() {
  const sectionRef = useRef<HTMLElement>(null);
  const [activeId, setActiveId] = useState<string>(FAILURE_DOMAINS[0].id);
  const [showAllRules, setShowAllRules] = useState(false);

  const active = FAILURE_DOMAINS.find((d) => d.id === activeId) ?? FAILURE_DOMAINS[0];
  const interceptIndex = PIPELINE_STEPS.findIndex((s) => s.id === active.interceptStep);

  // Tabs pattern: one tab stop, arrow keys move both focus and selection.
  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = FAILURE_DOMAINS.length - 1;
    let next: number;
    if (event.key === "ArrowDown" || event.key === "ArrowRight") next = index === last ? 0 : index + 1;
    else if (event.key === "ArrowUp" || event.key === "ArrowLeft") next = index === 0 ? last : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = last;
    else return;

    event.preventDefault();
    const target = FAILURE_DOMAINS[next];
    setActiveId(target.id);
    document.getElementById(tabId(target.id))?.focus();
  };

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.from(".hm-reveal", {
          y: 12,
          opacity: 0,
          duration: 0.6,
          stagger: 0.06,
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
        <div className="grid grid-cols-1 items-start gap-14 lg:grid-cols-12 lg:gap-12">
          {/* Heading and failure-class selector */}
          <div className="min-w-0 lg:col-span-5">
            <p className="hm-reveal eyebrow text-fg-subtle">Detection</p>
            <h2 className="hm-reveal display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
              Catch silent Postgres disasters before merge.
            </h2>
            <p className="hm-reveal mt-5 text-base leading-relaxed text-fg-muted">
              Choose a production failure class to see how SchemaPilot rejects the unsafe draft
              and proves a zero-downtime replacement inside PGlite.
            </p>

            <div
              role="tablist"
              aria-label="PostgreSQL failure classes"
              aria-orientation="vertical"
              className="hm-reveal mt-9 border-t border-line"
            >
              {FAILURE_DOMAINS.map((item, index) => {
                const selected = item.id === active.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    id={tabId(item.id)}
                    aria-selected={selected}
                    aria-controls={PANEL_ID}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setActiveId(item.id)}
                    onKeyDown={(event) => onTabKeyDown(event, index)}
                    className="group relative flex w-full items-baseline gap-4 border-b border-line py-4 pl-4 pr-1 text-left"
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "absolute inset-y-4 left-0 w-0.5 rounded-full bg-accent transition-opacity duration-200",
                        selected ? "opacity-100" : "opacity-0"
                      )}
                    />
                    <span className="w-5 shrink-0 font-mono-code text-xs text-fg-subtle">
                      {item.code}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span
                        className={cn(
                          "block text-[15px] font-medium transition-colors duration-150",
                          selected ? "text-fg" : "text-fg-muted group-hover:text-fg"
                        )}
                      >
                        {item.title}
                      </span>
                      <span className="mt-1 block text-[13px] leading-relaxed text-fg-subtle">
                        {item.subtitle}
                      </span>
                    </span>
                    <span className="shrink-0 text-[13px] text-fg-subtle">{item.gate}</span>
                  </button>
                );
              })}
            </div>

            {/* Full rule catalogue, on demand */}
            <div className="hm-reveal mt-5">
              <button
                type="button"
                aria-expanded={showAllRules}
                aria-controls="hazard-rule-catalogue"
                onClick={() => setShowAllRules((v) => !v)}
                className="inline-flex min-h-9 items-center gap-1.5 rounded text-[13px] text-fg-muted transition-colors hover:text-fg"
              >
                <span>
                  {showAllRules ? "Hide" : "Show all"} {LOCK_HAZARD_CHIPS.length} deterministic
                  AST and runtime rules
                </span>
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 transition-transform duration-200",
                    showAllRules && "rotate-180"
                  )}
                  aria-hidden="true"
                />
              </button>

              {showAllRules && (
                <ul id="hazard-rule-catalogue" className="mt-3 flex flex-wrap gap-1.5">
                  {LOCK_HAZARD_CHIPS.map((chip) => (
                    <li
                      key={chip.name}
                      className="rounded-md border border-line px-2 py-1 font-mono-code text-xs text-fg-muted"
                    >
                      {chip.name}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {/* Sandbox trace for the selected failure class */}
          <div
            role="tabpanel"
            id={PANEL_ID}
            aria-labelledby={tabId(active.id)}
            className="hm-reveal min-w-0 lg:col-span-7"
          >
            <div className="card overflow-hidden">
              <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 border-b border-line px-6 py-4">
                <p className="text-sm font-medium text-fg">Sandbox trace</p>
                <p className="text-[13px] text-fg-subtle">Caught by {active.interceptLabel}</p>
              </div>

              {/* Where in the pipeline the draft was stopped */}
              <div className="border-b border-line px-6 py-5">
                <ol className="grid grid-cols-3 gap-x-3 gap-y-4 sm:grid-cols-6">
                  {PIPELINE_STEPS.map((step, idx) => {
                    const isTarget = step.id === active.interceptStep;
                    const isPassed = idx < interceptIndex;
                    return (
                      <li
                        key={step.id}
                        aria-current={isTarget ? "step" : undefined}
                        className={cn(
                          "border-t pt-2.5 transition-colors duration-300",
                          isTarget
                            ? "border-accent"
                            : isPassed
                              ? "border-fg-subtle"
                              : "border-line"
                        )}
                      >
                        <span className="block font-mono-code text-[11px] text-fg-subtle">
                          {step.code}
                        </span>
                        <span
                          className={cn(
                            "mt-0.5 block text-[13px] transition-colors duration-300",
                            isTarget
                              ? "font-medium text-fg"
                              : isPassed
                                ? "text-fg-muted"
                                : "text-fg-subtle"
                          )}
                        >
                          {step.label}
                        </span>
                      </li>
                    );
                  })}
                </ol>
                <p className="mt-4 text-[13px] leading-relaxed text-fg-subtle">
                  A rejected draft loops back to the optimizer, for at most three
                  self-corrections.
                </p>
              </div>

              {/* Rejected draft, then the verified replacement */}
              <div className="p-6">
                <AnimatePresence mode="wait" initial={false}>
                  <motion.div
                    key={active.id}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
                    className="space-y-5"
                  >
                    <figure>
                      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                        <span className="text-[13px] font-medium text-fg">
                          Candidate migration
                        </span>
                        <span className="text-[13px] text-bad">
                          {active.rejected.status} — {active.rejected.reason}
                        </span>
                      </figcaption>
                      <pre className="mt-2.5 overflow-x-auto rounded-lg border border-line bg-sunken p-4 font-mono-code text-[12.5px] leading-6 text-fg-muted">
                        <code>{active.rejected.sql}</code>
                      </pre>
                    </figure>

                    <figure>
                      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                        <span className="text-[13px] font-medium text-fg">Approved patch</span>
                        <span className="text-[13px] text-ok">
                          {active.verified.status} — {active.verified.reason}
                        </span>
                      </figcaption>
                      <pre className="mt-2.5 overflow-x-auto rounded-lg border border-line bg-sunken p-4 font-mono-code text-[12.5px] leading-6 text-fg">
                        <code>{active.verified.sql}</code>
                      </pre>
                    </figure>

                    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line pt-4">
                      <p className="inline-flex items-start gap-2 text-[13px] text-fg-muted">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
                        <span>{active.proofSummary}</span>
                      </p>
                      <Link
                        href={active.presetHref}
                        className="group inline-flex min-h-9 items-center gap-1.5 rounded text-[13px] font-medium text-fg"
                      >
                        <span className="link-quiet">Replay in the sandbox</span>
                        <ArrowRight
                          className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
                          aria-hidden="true"
                        />
                      </Link>
                    </div>
                  </motion.div>
                </AnimatePresence>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
