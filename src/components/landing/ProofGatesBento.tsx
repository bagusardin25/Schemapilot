"use client";

import React, { useRef, useState } from "react";
import Link from "next/link";
import gsap from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { useGSAP } from "@gsap/react";
import { ArrowRight, Check } from "lucide-react";
import { Modal, ModalCloseButton } from "@/components/ui/Modal";
import { CrosshairRow } from "./ScrollPrimitives";
import { getPresetById } from "@/lib/presets";
import type { ExplainPlanNode } from "@/lib/types";

gsap.registerPlugin(useGSAP, ScrollTrigger);

// Real measurements from recorded PGlite runs (src/lib/showcase).
const FLASH = getPresetById("flash-sale-lock").report;
const SAAS = getPresetById("saas-analytics-bottleneck").report;
const LEDGER = getPresetById("fintech-ledger-migration").report;
const SAAS_Q1 = SAAS.queryProofs.find((q) => q.type === "READ") ?? SAAS.queryProofs[0];
// The ledger's EXPLAIN target: the query its recorded plans belong to.
const LEDGER_READ =
  LEDGER.queryProofs.find((q) => q.queryId === LEDGER.targetQueryId) ??
  LEDGER.queryProofs.find((q) => q.type === "READ") ??
  LEDGER.queryProofs[0];
const LEDGER_BUDGET = LEDGER.writeBudgetPct ?? 75;
/** "30k" for the 30,000 rows the ledger run seeded. */
const LEDGER_ROWS_K = `${Math.round(LEDGER.rowsSeeded / 1000)}k`;

/** The node of a recorded plan that reads the table ("Seq Scan", "Index Only Scan", …). */
function scanNode(node: ExplainPlanNode): ExplainPlanNode | null {
  if (/\bScan\b/.test(node.nodeType)) return node;
  for (const child of node.children ?? []) {
    const hit = scanNode(child);
    if (hit) return hit;
  }
  return null;
}
const LEDGER_SCAN_BEFORE = scanNode(LEDGER.beforeExplainTree)?.nodeType ?? LEDGER.beforeExplainTree.nodeType;
const LEDGER_SCAN_AFTER = scanNode(LEDGER.afterExplainTree)?.nodeType ?? LEDGER.afterExplainTree.nodeType;
const FLASH_EXPAND = FLASH.expandMigrationSql
  .split("\n")
  .filter((l) => l.trim() && !l.trim().startsWith("--"))
  .slice(0, 6)
  .join("\n");
const pad = (s: string, n: number) => s.padEnd(n);

interface GateModalItem {
  id: "gate-1" | "gate-2" | "gate-3";
  number: string;
  title: string;
  subtitle: string;
  metric: string;
  summary: string;
  bullets: string[];
  codeSnippet: string;
  ctaHref: string;
}

const PROOF_GATES: GateModalItem[] = [
  {
    id: "gate-1",
    number: "Gate 01",
    title: "Lock and zero-downtime safety",
    subtitle: "libpg-query AST lock classifier with live rollback replay",
    metric: `${FLASH.remainingHazards ?? 0} blocking locks after the patch`,
    summary:
      "Inspects every DDL statement for table-locking operations and executes both Expand-Contract and Rollback scripts inside a clean ephemeral PGlite snapshot.",
    bullets: [
      "Blocks non-concurrent CREATE INDEX, unvalidated CHECK/FK constraints, and full table rewrites.",
      "Enforces lock_timeout = '2s' and separates Expand (NOT VALID) from Contract (VALIDATE CONSTRAINT).",
      "Replays the generated rollback script live to guarantee lossless state recovery before approval.",
    ],
    codeSnippet: FLASH_EXPAND,
    ctaHref: "/playground?preset=flash-sale-lock&autorun=1",
  },
  {
    id: "gate-2",
    number: "Gate 02",
    title: "SHA-256 equivalence proof",
    subtitle: "Zero semantic drift across query rewrites",
    metric: SAAS_Q1?.matched ? "100% rowset hash match" : "Rowset hashes compared",
    summary:
      "LLMs routinely alter NULL handling or JOIN cardinality when rewriting slow SQL. Gate 2 proves the optimized query produces an identical result set.",
    bullets: [
      "Executes baseline and rewritten READ queries on the exact same seeded PGlite snapshot.",
      "Canonically sorts output rows and computes SHA-256 digests alongside exact row counts.",
      "Immediately rejects any rewrite with even a single-row discrepancy and loops back to OptimizerAgent.",
    ],
    codeSnippet: `BEFORE: ${SAAS_Q1.beforeRows} rows · sha256 = ${SAAS_Q1.beforeHash.slice(0, 32)}
AFTER:  ${SAAS_Q1.afterRows} rows · sha256 = ${SAAS_Q1.afterHash.slice(0, 32)}
VERDICT: ${SAAS_Q1.matched ? "EXACT_MATCH" : "MISMATCH"}`,
    ctaHref: "/playground?preset=saas-analytics-bottleneck&autorun=1",
  },
  {
    id: "gate-3",
    number: "Gate 03",
    title: `${LEDGER_ROWS_K}-row EXPLAIN tradeoff`,
    subtitle: "Read latency speedup against a write-amplification budget",
    metric: `${LEDGER.summary.speedupMultiplier}× read · ${LEDGER.summary.writeOverheadPct >= 0 ? "+" : ""}${LEDGER.summary.writeOverheadPct}% write`,
    summary:
      "Benchmarks the full Read + Write workload via median EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) after VACUUM ANALYZE on realistic skewed tables.",
    bullets: [
      "Seeds tens of thousands of skewed rows via generate_series() in under a second so the planner reflects production scale.",
      `Verifies execution time drops and shared buffer reductions (${LEDGER_SCAN_BEFORE} -> ${LEDGER_SCAN_AFTER}).`,
      `Rejects over-indexing whenever per-row INSERT/UPDATE cost exceeds the +${LEDGER_BUDGET}% write budget.`,
    ],
    codeSnippet: `${pad(`${LEDGER_READ.queryId} READ:`, 10)}${LEDGER_READ.beforeMs}ms (${LEDGER_READ.beforeBuffers} buffers) -> ${LEDGER_READ.afterMs}ms (${LEDGER_READ.afterBuffers} buffers)  [${LEDGER.summary.speedupMultiplier}x FASTER]
${pad("WRITES:", 10)}${LEDGER.summary.writeOverheadPct >= 0 ? "+" : ""}${LEDGER.summary.writeOverheadPct}% per-row cost (budget +${LEDGER_BUDGET}%)  [${LEDGER.summary.writeOverheadPct <= LEDGER_BUDGET ? "PASS" : "REJECTED"}]`,
    ctaHref: "/playground?preset=fintech-ledger-migration&autorun=1",
  },
];

function GateEvidence({ gateId }: { gateId: GateModalItem["id"] }) {
  if (gateId === "gate-1") {
    return (
      <div>
        <div className="flex items-baseline justify-between gap-3 text-[13px]">
          <span className="text-fg-subtle">Blocking locks</span>
          <span className="font-mono-code text-xs text-ok">
            {FLASH.summary.locksEliminated} → {FLASH.remainingHazards ?? 0}
          </span>
        </div>
        <ol className="mt-3 grid grid-cols-3 gap-2">
          {["Expand", "Contract", "Rollback"].map((step) => (
            <li key={step} className="border-t border-fg-subtle pt-2 text-[13px] text-fg-muted">
              {step}
            </li>
          ))}
        </ol>
      </div>
    );
  }

  if (gateId === "gate-2") {
    return (
      <dl className="font-mono-code text-xs">
        <div className="flex items-baseline justify-between gap-3 border-b border-line pb-2">
          <dt className="text-fg-subtle">before</dt>
          <dd className="text-fg-muted">{SAAS_Q1.beforeHash.slice(0, 16)}…</dd>
        </div>
        <div className="flex items-baseline justify-between gap-3 pt-2">
          <dt className="text-fg-subtle">after</dt>
          <dd className="text-fg">{SAAS_Q1.afterHash.slice(0, 16)}…</dd>
        </div>
      </dl>
    );
  }

  const afterRatio = Math.max(
    4,
    Math.min(45, Math.round((LEDGER_READ.afterMs / Math.max(LEDGER_READ.beforeMs, 0.01)) * 100))
  );

  return (
    <div className="space-y-3 text-[13px]">
      <div>
        <div className="flex items-baseline justify-between gap-3 text-fg-subtle">
          <span>{LEDGER_SCAN_BEFORE}</span>
          <span className="font-mono-code text-xs">{LEDGER_READ.beforeMs} ms</span>
        </div>
        <div className="mt-1.5 h-px w-full bg-fg-subtle" />
      </div>
      <div>
        <div className="flex items-baseline justify-between gap-3 text-fg">
          <span>{LEDGER_SCAN_AFTER}</span>
          <span className="font-mono-code text-xs text-ok">{LEDGER_READ.afterMs} ms</span>
        </div>
        <div className="mt-1.5 h-px w-full bg-line">
          <div className="h-px bg-accent" style={{ width: `${afterRatio}%` }} />
        </div>
      </div>
    </div>
  );
}

export function ProofGatesBento() {
  const sectionRef = useRef<HTMLElement>(null);
  const [gate, setGate] = useState<GateModalItem | null>(null);
  const [open, setOpen] = useState(false);

  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap.from(".gate-reveal", {
          y: 12,
          opacity: 0,
          duration: 0.6,
          stagger: 0.08,
          ease: "power2.out",
          scrollTrigger: {
            trigger: sectionRef.current,
            start: "top 78%",
            once: true,
          },
        });
      });
    },
    { scope: sectionRef }
  );

  function openGate(next: GateModalItem) {
    setGate(next);
    setOpen(true);
  }

  const close = () => setOpen(false);

  return (
    <section ref={sectionRef} className="relative border-t border-line py-24 sm:py-28">
      <CrosshairRow position="top" />
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid items-end gap-6 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-7">
            <p className="eyebrow text-fg-subtle">Verification</p>
            <h2 className="display-serif mt-5 text-[clamp(2.1rem,3.6vw,3rem)]">
              Three non-LLM gates every patch must clear.
            </h2>
          </div>
          <p className="text-base leading-relaxed text-fg-muted lg:col-span-5 lg:pb-1.5">
            No agent grades its own homework. Every migration candidate is tested
            deterministically against real PostgreSQL plans and cryptographic rowset digests.
          </p>
        </div>

        {/* Thin hatched blueprint cap above the ruled 3-column gate matrix */}
        <div aria-hidden="true" className="blueprint-hatch mt-14 h-2.5 border-t border-line" />

        {/* Three ruled columns, one per gate */}
        <div className="grid grid-cols-1 border-y border-line max-lg:divide-y max-lg:divide-line lg:grid-cols-3 lg:divide-x lg:divide-line">
          {PROOF_GATES.map((item) => (
            <article
              key={item.id}
              className="gate-reveal flex min-w-0 flex-col py-10 lg:px-9 lg:first:pl-0 lg:last:pr-0"
            >
              <p className="font-mono-code text-xs text-fg-subtle">{item.number}</p>
              <h3 className="display-serif mt-4 text-[1.7rem] leading-[1.15]">{item.title}</h3>
              <p className="mt-2 text-[13px] text-fg-subtle">{item.metric}</p>
              <p className="mt-5 text-[15px] leading-relaxed text-fg-muted">{item.summary}</p>

              <div className="mt-auto pt-8">
                <div className="min-h-[5.75rem] border-t border-line pt-5">
                  <GateEvidence gateId={item.id} />
                </div>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => openGate(item)}
                  className="group mt-7 inline-flex min-h-9 items-center gap-1.5 rounded text-sm font-medium text-fg"
                >
                  <span className="link-quiet">Read the specification</span>
                  <span className="sr-only">: {item.title}</span>
                  <ArrowRight
                    className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
                    aria-hidden="true"
                  />
                </button>
              </div>
            </article>
          ))}
        </div>
      </div>

      {/* Gate specification dialog */}
      {gate && (
        <Modal
          open={open}
          onClose={close}
          labelledBy="gate-dialog-title"
          describedBy="gate-dialog-summary"
          className="max-w-3xl"
        >
          <div className="grid sm:grid-cols-12">
            {/* Evidence pane */}
            <div className="flex flex-col justify-between border-b border-line bg-sunken p-6 sm:col-span-5 sm:border-b-0 sm:border-r sm:p-7">
              <div>
                <div className="flex items-start justify-between gap-3">
                  <span className="font-mono-code text-xs text-fg-subtle">{gate.number}</span>
                  <ModalCloseButton onClose={close} className="-mr-1 -mt-1 sm:hidden" />
                </div>
                <h2 id="gate-dialog-title" className="display-serif mt-3 text-[1.7rem] leading-[1.15]">
                  {gate.title}
                </h2>
                <p className="mt-2 text-[13px] leading-relaxed text-fg-muted">{gate.subtitle}</p>
              </div>

              <div className="mt-6 rounded-lg border border-line bg-surface p-3.5 font-mono-code text-xs leading-relaxed text-fg">
                <pre className="wrap-anywhere whitespace-pre-wrap">{gate.codeSnippet}</pre>
              </div>
            </div>

            {/* Specification pane */}
            <div className="flex flex-col justify-between bg-surface p-6 sm:col-span-7 sm:p-7">
              <div>
                <div className="flex items-start justify-between gap-4">
                  <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ok">
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    {gate.metric}
                  </span>
                  <ModalCloseButton onClose={close} className="hidden sm:inline-flex" />
                </div>

                <p id="gate-dialog-summary" className="mt-4 text-sm leading-relaxed text-fg-muted">
                  {gate.summary}
                </p>

                <ul className="mt-5 space-y-3 border-t border-line pt-5">
                  {gate.bullets.map((bullet) => (
                    <li key={bullet} className="flex items-start gap-3 text-sm leading-relaxed text-fg-muted">
                      <span
                        aria-hidden="true"
                        className="mt-[0.6em] h-1 w-1 shrink-0 rounded-full bg-fg-subtle"
                      />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="mt-7 flex flex-wrap items-center justify-end gap-3 border-t border-line pt-5">
                <button
                  type="button"
                  onClick={close}
                  className="btn-secondary min-h-10 px-4 py-2 text-[13px]"
                >
                  Close
                </button>
                <Link
                  href={gate.ctaHref}
                  className="primary-cta inline-flex min-h-10 items-center px-4 py-2 text-[13px]"
                >
                  Test this gate in the sandbox
                </Link>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
