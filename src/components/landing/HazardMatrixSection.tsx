"use client";

import React, { useRef, useState } from "react";
import Link from "next/link";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight, Check, ChevronDown } from "lucide-react";
import { LOCK_HAZARD_CHIPS, getPresetById } from "@/lib/presets";
import type { AuditReport, GateId } from "@/lib/types";
import { cn } from "@/lib/utils";
import { StreamingCode } from "./ScrollPrimitives";

gsap.registerPlugin(useGSAP, ScrollTrigger);

const FLASH = getPresetById("flash-sale-lock").report;
const SAAS = getPresetById("saas-analytics-bottleneck").report;
const LEDGER = getPresetById("fintech-ledger-migration").report;

/*
 * Every statement, figure and hash in the trace panel is read from the three recorded runs
 * (src/lib/showcase): the SQL is lifted from the recorded scripts, the verdicts from the recorded
 * gates and iteration history. Nothing below is typed in as a result.
 */

const sqlLines = (sql: string) => sql.split("\n");

/** A recorded script without its comments and blank lines. */
const statements = (sql: string, limit = 8) =>
  sqlLines(sql)
    .filter((line) => line.trim() && !line.trim().startsWith("--"))
    .slice(0, limit)
    .join("\n");

/**
 * The first line of a recorded script that matches each pattern, in the given order. Phase
 * comments keep their heading only ("-- Phase 2 · BACKFILL"); a pattern with no match is skipped.
 */
const excerpt = (sql: string, patterns: RegExp[]) =>
  patterns
    .flatMap((pattern) => {
      const hit = sqlLines(sql).find((line) => pattern.test(line));
      return hit ? [hit.trim().replace(/^(--\s*Phase \d+[^:]*):.*$/, "$1")] : [];
    })
    .join("\n");

/** The READ query a recorded run optimised (its EXPLAIN target). */
const targetRead = (report: AuditReport) =>
  report.queryProofs.find((q) => q.queryId === report.targetQueryId) ??
  report.queryProofs.find((q) => q.type === "READ") ??
  report.queryProofs[0];

const gateOf = (report: AuditReport, gate: GateId) => report.gates?.find((g) => g.gate === gate);

/** "WRITE_REGRESSION: write cost +95.6% exceeds the 75% budget" → "Write cost +95.6% exceeds the 75% budget". */
const plainReason = (reason?: string) => {
  const text = (reason ?? "").replace(/^[A-Z_]+:\s*/, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const GATE_LABEL: Record<GateId, string> = {
  lock_safety: "Gate 1",
  semantic_equivalence: "Gate 2",
  workload_benchmark: "Gate 3",
};

const GATE_CAUGHT_BY: Record<GateId, string> = {
  lock_safety: "gate 1, the lock and rollback replay",
  semantic_equivalence: "gate 2, the SHA-256 rowset hash",
  workload_benchmark: "gate 3, the read and write benchmark",
};

/* Flash sale: blocking locks. */
const FLASH_ROLLBACK_RESTORED = gateOf(FLASH, "lock_safety")?.metrics.rollbackRestored === true;
const FLASH_PATCH = [
  statements(FLASH.expandMigrationSql),
  excerpt(FLASH.contractMigrationSql, [/\bVALIDATE CONSTRAINT\b/i]),
]
  .filter(Boolean)
  .join("\n");

/* Fintech ledger: the table rewrite, replaced by the recorded three-phase patch. */
const LEDGER_Q1 = targetRead(LEDGER);
const LEDGER_PATCH =
  excerpt(`${LEDGER.expandMigrationSql}\n${LEDGER.contractMigrationSql}`, [
    /^--\s*Phase 1\b/,
    /\bADD COLUMN\b/i,
    /^--\s*Phase 2\b/,
    /^\s*UPDATE\b/i,
    /^\s*WHERE\b/i,
    /^--\s*Phase 3\b/,
    /\bVALIDATE CONSTRAINT\b/i,
    /\bRENAME COLUMN \w+_new TO\b/i,
  ]) || statements(LEDGER.expandMigrationSql);

/* SaaS analytics: one recorded query rewrite (gate 2) and one rejected iteration (gate 3). */
const SAAS_REWRITE = SAAS.optimizedQueries?.[0];
const SAAS_PROOF =
  (SAAS_REWRITE && SAAS.queryProofs.find((q) => q.queryId === SAAS_REWRITE.queryId)) ?? targetRead(SAAS);

/** The lines the recorded rewrite changed, as written and as rewritten. */
const SAAS_REWRITE_DIFF = (() => {
  if (!SAAS_REWRITE) return null;
  const before = sqlLines(SAAS_REWRITE.originalSql).filter((l) => l.trim() && !l.trim().startsWith("--"));
  const after = sqlLines(SAAS_REWRITE.optimizedSql).filter((l) => l.trim() && !l.trim().startsWith("--"));
  if (before.length === after.length) {
    const changed = before.flatMap((line, i) => (line.trim() === after[i].trim() ? [] : [i]));
    if (changed.length) {
      return {
        before: changed.map((i) => before[i].trim()).join("\n"),
        after: changed.map((i) => after[i].trim()).join("\n"),
      };
    }
  }
  const clipSql = (lines: string[], max = 5) =>
    lines.length <= max ? lines.map((l) => l.trim()).join("\n") : `${lines.slice(0, max).map((l) => l.trim()).join("\n")}\n-- …`;
  return {
    before: clipSql(before, 4),
    after: clipSql(after, 5),
  };
})();

const SAAS_GATE2 = gateOf(SAAS, "semantic_equivalence");
const SAAS_GATE3 = gateOf(SAAS, "workload_benchmark");
const SAAS_REJECTED = SAAS.iterationHistory?.find((i) => !i.passed);
const SAAS_REJECTING_GATE = SAAS_REJECTED?.gates.find((g) => !g.passed);
const SAAS_FINAL = SAAS.iterationHistory?.find((i) => i.passed);
const SAAS_INDEX_EXCERPT = excerpt(`${SAAS.expandMigrationSql}\n${SAAS.contractMigrationSql}`, [/^CREATE\s+(UNIQUE\s+)?INDEX\b/i]);
const SAAS_PATCH = [
  SAAS_INDEX_EXCERPT || (SAAS.droppedIndexes?.length ? `-- 0 new indexes (${SAAS.droppedIndexes.length} migration indexes omitted)` : ""),
  SAAS_REWRITE_DIFF ? `-- ${SAAS_REWRITE?.queryId}, rewritten\n${SAAS_REWRITE_DIFF.after}` : "",
]
  .filter(Boolean)
  .join("\n");

const PIPELINE_STEPS = [
  { id: "profiler", code: "01", label: "Profiler" },
  { id: "seeder", code: "02", label: "Seeder" },
  { id: "lock", code: "03", label: "Lock audit" },
  { id: "optimizer", code: "04", label: "Optimizer" },
  { id: "gates", code: "05", label: "Proof gates" },
  { id: "synth", code: "06", label: "Synthesizer" },
] as const;

type PipelineId = (typeof PIPELINE_STEPS)[number]["id"];

/** One block of the trace: a caption, what happened to it, and the recorded SQL or receipt. */
interface TraceBlock {
  label: string;
  note: string;
  tone: "bad" | "ok" | "neutral";
  sql: string;
}

interface FailureDomain {
  id: string;
  code: string;
  title: string;
  subtitle: string;
  gate: string;
  interceptStep: PipelineId;
  interceptNote: string;
  draft: TraceBlock;
  outcome: TraceBlock;
  proofSummary: string;
  presetHref: string;
}

const FAILURE_DOMAINS: FailureDomain[] = [
  {
    id: "blocking-locks",
    code: "01",
    title: "Blocking table locks",
    subtitle: "ACCESS EXCLUSIVE, non-concurrent indexes, constraints validated inline",
    gate: "Gate 1",
    interceptStep: "lock",
    interceptNote: "Caught by the lock auditor and gate 1",
    draft: {
      label: "Candidate migration",
      note: "Rejected — ACCESS EXCLUSIVE lock blocks writes",
      tone: "bad",
      sql: statements(FLASH.beforeMigrationSql),
    },
    outcome: {
      label: "Approved patch, abridged",
      note: "Verified — Zero-downtime expand–contract",
      tone: "ok",
      sql: FLASH_PATCH,
    },
    proofSummary: `${FLASH.summary.locksEliminated} lock hazards → ${FLASH.remainingHazards ?? 0}${FLASH_ROLLBACK_RESTORED ? " · rollback replayed, baseline restored" : ""}`,
    presetHref: "/playground?preset=flash-sale-lock&autorun=1",
  },
  {
    id: "table-rewrite",
    code: "02",
    title: "Full table rewrites",
    subtitle: "ALTER COLUMN TYPE, unsafe NOT NULL backfills on hot ledgers",
    gate: "Gate 1",
    interceptStep: "lock",
    interceptNote: "Caught by the lock auditor and gate 1",
    draft: {
      label: "Candidate migration",
      note: "Rejected — Full table rewrite stalls the settlement ledger",
      tone: "bad",
      sql: statements(LEDGER.beforeMigrationSql),
    },
    outcome: {
      label: "Approved patch, abridged",
      note: "Verified — Shadow column, whole-table batched backfill, rename swap",
      tone: "ok",
      sql: LEDGER_PATCH,
    },
    proofSummary: `${LEDGER.summary.locksEliminated} lock hazards → ${LEDGER.remainingHazards ?? 0} · ${LEDGER_Q1.queryId} ${LEDGER_Q1.beforeMs} ms → ${LEDGER_Q1.afterMs} ms`,
    presetHref: "/playground?preset=fintech-ledger-migration&autorun=1",
  },
  {
    id: "semantic-drift",
    code: "03",
    title: "Semantic rewrite drift",
    subtitle: "Query rewrites that change NULL semantics or JOIN cardinality",
    gate: "Gate 2",
    interceptStep: "gates",
    interceptNote: `Checked by ${GATE_CAUGHT_BY.semantic_equivalence}`,
    draft: {
      label: "Query rewrite",
      note: `${SAAS_PROOF.queryId} · ${SAAS_PROOF.label}`,
      tone: "neutral",
      sql: SAAS_REWRITE_DIFF
        ? `-- as written\n${SAAS_REWRITE_DIFF.before}\n-- as rewritten\n${SAAS_REWRITE_DIFF.after}`
        : `-- ${SAAS_PROOF.queryId} · ${SAAS_PROOF.label}`,
    },
    outcome: {
      label: "Gate 2 receipt",
      note: SAAS_PROOF.matched ? "Verified — Result sets identical" : "Rejected — Result sets differ",
      tone: SAAS_PROOF.matched ? "ok" : "bad",
      sql: `BEFORE: ${SAAS_PROOF.beforeRows} rows · sha256 = ${SAAS_PROOF.beforeHash.slice(0, 20)}...
AFTER:  ${SAAS_PROOF.afterRows} rows · sha256 = ${SAAS_PROOF.afterHash.slice(0, 20)}... [${SAAS_PROOF.matched ? "EXACT" : "MISMATCH"}]`,
    },
    proofSummary:
      SAAS_GATE2?.reason ??
      `${SAAS_PROOF.queryId} hashed on ${SAAS.rowsSeeded.toLocaleString("en-US")} seeded rows, before and after the rewrite`,
    presetHref: "/playground?preset=saas-analytics-bottleneck&autorun=1",
  },
  {
    id: "write-amplification",
    code: "04",
    title: "Plan and write amplification",
    subtitle: "Seq Scans, non-sargable casts, over-indexed ingest",
    gate: SAAS_REJECTING_GATE ? GATE_LABEL[SAAS_REJECTING_GATE.gate] : "Gate 3",
    interceptStep: "gates",
    interceptNote: `Caught by ${GATE_CAUGHT_BY[SAAS_REJECTING_GATE?.gate ?? "workload_benchmark"]}`,
    draft: {
      label: "Candidate migration",
      note:
        SAAS_REJECTED && SAAS_REJECTING_GATE
          ? `Iteration ${SAAS_REJECTED.iteration} rejected — ${plainReason(SAAS_REJECTING_GATE.reason)}`
          : `Rejected — ${SAAS.lockHazards.length} blocking lock hazards`,
      tone: "bad",
      sql: statements(SAAS.beforeMigrationSql),
    },
    outcome: {
      label: "Approved patch, abridged",
      note: `Iteration ${SAAS.iterations} verified${SAAS_FINAL?.strategy ? ` — ${SAAS_FINAL.strategy}` : ""}`,
      tone: "ok",
      sql: SAAS_PATCH,
    },
    proofSummary:
      SAAS_GATE3?.reason ??
      `${SAAS.summary.beforeReadMs} ms → ${SAAS.summary.afterReadMs} ms (${SAAS.summary.speedupMultiplier}×) in ${SAAS.iterations} iterations`,
    presetHref: "/playground?preset=saas-analytics-bottleneck&autorun=1",
  },
];

const NOTE_TONE: Record<TraceBlock["tone"], string> = {
  bad: "text-bad",
  ok: "text-ok",
  neutral: "text-fg-subtle",
};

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
    <section ref={sectionRef} className="relative overflow-hidden py-24 sm:py-28">
      <div aria-hidden="true" className="blueprint-grid-right opacity-70" />
      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 items-start gap-14 lg:grid-cols-12 lg:gap-12">
          {/* Heading and failure-class selector */}
          <div className="min-w-0 lg:col-span-5">
            <p className="hm-reveal eyebrow text-fg-subtle">Detection</p>
            <h2 className="hm-reveal display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
              Catch silent Postgres disasters before merge.
            </h2>
            <p className="hm-reveal mt-5 text-base leading-relaxed text-fg-muted">
              Choose a production failure class to see what the recorded audits found and how
              each replacement was proven inside PGlite.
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
                  {showAllRules ? "Hide" : "Show"} {LOCK_HAZARD_CHIPS.length} hazard patterns it
                  looks for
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
                <p className="text-[13px] text-fg-subtle">{active.interceptNote}</p>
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
                  A rejected draft loops back to the optimizer, for at most {SAAS.maxIterations}{" "}
                  iterations in total.
                </p>
              </div>

              {/* The draft, then what the recorded run proved about its replacement */}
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
                        <span className="text-[13px] font-medium text-fg">{active.draft.label}</span>
                        <span className={cn("text-[13px]", NOTE_TONE[active.draft.tone])}>
                          {active.draft.note}
                        </span>
                      </figcaption>
                      <StreamingCode
                        code={active.draft.sql}
                        triggerKey={`${active.id}-draft`}
                        lineDelayMs={42}
                        showCursor={false}
                        ariaLabel={active.draft.label}
                        className="wrap-anywhere mt-2.5 whitespace-pre-wrap rounded-lg border border-line bg-sunken p-4 font-mono-code text-[12.5px] leading-6 text-fg-muted"
                      />
                    </figure>

                    <figure>
                      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                        <span className="text-[13px] font-medium text-fg">{active.outcome.label}</span>
                        <span className={cn("text-[13px]", NOTE_TONE[active.outcome.tone])}>
                          {active.outcome.note}
                        </span>
                      </figcaption>
                      <StreamingCode
                        code={active.outcome.sql}
                        triggerKey={`${active.id}-outcome`}
                        lineDelayMs={46}
                        startDelayMs={160}
                        ariaLabel={active.outcome.label}
                        className="wrap-anywhere mt-2.5 whitespace-pre-wrap rounded-lg border border-line bg-sunken p-4 font-mono-code text-[12.5px] leading-6 text-fg"
                      />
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
