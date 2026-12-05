"use client";

import React, { useState } from "react";
import Link from "next/link";
import { TiltCard3D } from "@/components/ui/TiltCard3D";
import { Modal, ModalCloseButton } from "@/components/ui/Modal";
import { ArrowUpRight, CheckCircle2, Fingerprint, Gauge, Lock, Zap } from "lucide-react";
import { cn } from "@/lib/utils";
import { getPresetById } from "@/lib/presets";

// Snippets and metrics are taken from the presets' recorded runs (src/lib/showcase).
const FLASH = getPresetById("flash-sale-lock").report;
const SAAS = getPresetById("saas-analytics-bottleneck").report;
const LEDGER = getPresetById("fintech-ledger-migration").report;
const SAAS_Q1 = SAAS.queryProofs.find((q) => q.type === "READ") ?? SAAS.queryProofs[0];
const LEDGER_READ = LEDGER.queryProofs.find((q) => q.type === "READ") ?? LEDGER.queryProofs[0];
const LEDGER_BUDGET = LEDGER.writeBudgetPct ?? 75;
const FLASH_EXPAND = FLASH.expandMigrationSql
  .split("\n")
  .filter((l) => l.trim() && !l.trim().startsWith("--"))
  .slice(0, 6)
  .join("\n");
const pad = (s: string, n: number) => s.padEnd(n);

interface GateModalItem {
  id: string;
  number: string;
  title: string;
  subtitle: string;
  accent: "amber" | "purple" | "emerald";
  metric: string;
  summary: string;
  bullets: string[];
  codeSnippet: string;
  ctaHref: string;
}

const PROOF_GATES: GateModalItem[] = [
  {
    id: "gate-1",
    number: "GATE 01",
    title: "Lock & Zero-Downtime Safety",
    subtitle: "Deterministic AST Lock Classifier + Live Rollback Test",
    accent: "amber",
    metric: "0 ACCESS EXCLUSIVE Locks",
    summary:
      "Scans every migration statement for table-locking DDL and tests both Expand-Contract and Rollback scripts in a clean ephemeral PGlite snapshot.",
    bullets: [
      "Flags non-concurrent CREATE INDEX, unvalidated CHECK/FK constraints, and full table rewrites.",
      "Enforces lock_timeout = '2s' and separates Expand (NOT VALID) from Contract (VALIDATE CONSTRAINT).",
      "Executes the generated rollback script live to prove lossless recovery before approval.",
    ],
    codeSnippet: FLASH_EXPAND,
    ctaHref: "/playground?preset=flash-sale-lock",
  },
  {
    id: "gate-2",
    number: "GATE 02",
    title: "SHA-256 Equivalence Proof",
    subtitle: "Zero Semantic Drift Across Query Rewrites",
    accent: "purple",
    metric: SAAS_Q1?.matched ? "100% Rowset Hash Match" : "Rowset Hash Compared",
    summary:
      "LLMs routinely break NULL handling or JOIN cardinality when rewriting slow SQL. Gate 2 proves the rewritten query returns the exact same dataset.",
    bullets: [
      "Executes original and rewritten READ queries on the identical seeded snapshot.",
      "Canonically sorts rows and computes SHA-256 digests + exact row counts.",
      "Immediately REJECTS any rewrite with even a 1-row mismatch and loops back to OptimizerAgent.",
    ],
    codeSnippet: `BEFORE: ${SAAS_Q1.beforeRows} rows · sha256 = ${SAAS_Q1.beforeHash.slice(0, 32)}
AFTER:  ${SAAS_Q1.afterRows} rows · sha256 = ${SAAS_Q1.afterHash.slice(0, 32)}
VERDICT: ${SAAS_Q1.matched ? "EXACT_MATCH (0.00% semantic drift)" : "MISMATCH"}`,
    ctaHref: "/playground?preset=saas-analytics-bottleneck",
  },
  {
    id: "gate-3",
    number: "GATE 03",
    title: "50k-Row EXPLAIN Tradeoff",
    subtitle: "Real Read Speedup vs. Write Amplification Budget",
    accent: "emerald",
    metric: `${LEDGER.summary.speedupMultiplier}x Read · ${LEDGER.summary.writeOverheadPct >= 0 ? "+" : ""}${LEDGER.summary.writeOverheadPct}% Write`,
    summary:
      "Benchmarks the full Read + Write workload via median EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) after ANALYZE on realistic skewed tables.",
    bullets: [
      "Seeds tens of thousands of skewed rows via generate_series() in about a second so the Postgres planner behaves like production.",
      "Verifies real execution time reduction & shared buffer block drops (Seq Scan -> Index Only Scan).",
      `Rejects over-indexing when the per-row write cost of INSERT/UPDATE grows beyond the +${LEDGER_BUDGET}% budget (configurable).`,
    ],
    codeSnippet: `${pad(`${LEDGER_READ.queryId} READ:`, 10)}${LEDGER_READ.beforeMs}ms (${LEDGER_READ.beforeBuffers} buffers) -> ${LEDGER_READ.afterMs}ms (${LEDGER_READ.afterBuffers} buffers)  [${LEDGER.summary.speedupMultiplier}x FASTER]
${pad("WRITES:", 10)}${LEDGER.summary.writeOverheadPct >= 0 ? "+" : ""}${LEDGER.summary.writeOverheadPct}% per-row cost (budget +${LEDGER_BUDGET}%)  [${LEDGER.summary.writeOverheadPct <= LEDGER_BUDGET ? "PASS" : "REJECTED"}]`,
    ctaHref: "/playground?preset=fintech-ledger-migration",
  },
];

const GATE_ICONS = [Lock, Fingerprint, Gauge];

const ACCENT: Record<GateModalItem["accent"], { text: string; glow: string }> = {
  amber: { text: "text-amber-tint", glow: "from-amber/20" },
  purple: { text: "text-violet", glow: "from-brand/25" },
  emerald: { text: "text-ok", glow: "from-ok-solid/20" },
};

export function ProofGatesBento() {
  // The last-opened gate stays mounted so the dialog keeps its content while it animates out.
  const [gate, setGate] = useState<GateModalItem | null>(null);
  const [open, setOpen] = useState(false);

  function openGate(next: GateModalItem) {
    setGate(next);
    setOpen(true);
  }

  const close = () => setOpen(false);

  return (
    <section className="relative overflow-x-clip py-20 sm:py-28">
      {/* Layered Ambient Purple & Amber Glow Behind Staggered Bento */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 h-[420px] w-[780px] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-30 blur-[130px] light:opacity-20"
        style={{
          background:
            "radial-gradient(ellipse at 30% 45%, #5522DF 0%, rgba(244,166,11,0.35) 55%, transparent 78%)",
        }}
      />

      <div className="relative z-10 mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <p className="eyebrow text-violet">Deterministic Proof Engine</p>
          <h2 className="metallic-heading mt-3 text-[28px] font-bold leading-tight sm:text-[40px]">
            Three Non-LLM Gates Every Fix Must Pass
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-fg-muted sm:text-base">
            No agent grades its own homework. Select any verification gate below to inspect its
            proof mechanism.
          </p>
        </div>

        {/* 3-Column Staggered Bento (Center Card Offset Lower on Desktop) */}
        <div className="mt-14 grid gap-6 lg:grid-cols-3 lg:items-start">
          {PROOF_GATES.map((item, idx) => {
            const Icon = GATE_ICONS[idx];
            const accent = ACCENT[item.accent];

            return (
              <div key={item.id} className={idx === 1 ? "lg:mt-12" : undefined}>
                <TiltCard3D
                  variant={item.accent === "amber" ? "amber" : "default"}
                  innerClassName="flex min-h-[340px] flex-col justify-between p-6 sm:p-7"
                >
                  <div>
                    {/* Visual Header Mini-Stage */}
                    <div
                      className={cn(
                        "relative mb-6 flex h-32 items-center justify-between gap-3 overflow-hidden rounded-2xl border border-line bg-sunken bg-gradient-to-br via-transparent to-transparent p-5",
                        accent.glow
                      )}
                    >
                      <div className="min-w-0">
                        <span className={cn("font-mono-code text-xs font-bold", accent.text)}>
                          {item.number}
                        </span>
                        <div className="mt-2 font-mono-code text-sm font-bold text-fg">
                          {item.metric}
                        </div>
                      </div>
                      <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-2xl border border-line-strong bg-fg/[0.05] shadow-card transition-transform duration-300 group-hover:rotate-3 group-hover:scale-110">
                        <Icon className={cn("h-7 w-7", accent.text)} aria-hidden="true" />
                      </div>
                    </div>

                    <h3 className="font-display text-xl font-bold text-fg">
                      {/* Stretched button: the whole card opens the proof spec */}
                      <button
                        type="button"
                        aria-haspopup="dialog"
                        onClick={() => openGate(item)}
                        className="stretched rounded text-left"
                      >
                        {item.title}
                      </button>
                    </h3>
                    <p className="mt-1 text-xs font-semibold text-fg-subtle">{item.subtitle}</p>
                    <p className="mt-3 text-sm leading-relaxed text-fg-muted">{item.summary}</p>
                  </div>

                  <div
                    aria-hidden="true"
                    className="mt-6 flex items-center justify-between border-t border-line pt-4 text-xs font-bold text-fg-muted"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <CheckCircle2 className="h-3.5 w-3.5 text-ok" />
                      Inspect Proof Spec
                    </span>
                    <ArrowUpRight className="h-4 w-4 text-fg-subtle transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-fg" />
                  </div>
                </TiltCard3D>
              </div>
            );
          })}
        </div>
      </div>

      {/* Split 2-Pane Proof Spec Dialog */}
      {gate && (
        <Modal
          open={open}
          onClose={close}
          labelledBy="gate-dialog-title"
          describedBy="gate-dialog-summary"
          className="max-w-3xl"
        >
          <div className="grid sm:grid-cols-12">
            {/* Left Cosmic Visual Pane — stays night-themed in both modes */}
            <div
              data-theme="dark"
              className="relative flex flex-col justify-between overflow-hidden bg-gradient-to-br from-[#281951] via-[#120e24] to-[#08080c] p-6 sm:col-span-5 sm:p-7"
            >
              <div
                aria-hidden="true"
                className="pointer-events-none absolute -right-10 -top-10 h-44 w-44 rounded-full bg-[#F4A60B]/25 blur-[55px]"
              />
              <div className="relative z-10">
                <div className="flex items-start justify-between gap-3">
                  <span className="font-mono-code text-xs font-bold uppercase tracking-widest text-amber-tint">
                    {gate.number}
                  </span>
                  <ModalCloseButton onClose={close} className="-mr-1 -mt-1 sm:hidden" />
                </div>
                <h2
                  id="gate-dialog-title"
                  className="mt-3 font-display text-2xl font-bold leading-tight text-fg"
                >
                  {gate.title}
                </h2>
                <p className="mt-2 text-xs text-violet">{gate.subtitle}</p>
              </div>

              <div className="relative z-10 mt-6 rounded-xl border border-line-strong bg-black/40 p-3 font-mono-code text-[11px] leading-relaxed text-ok backdrop-blur-md">
                <pre className="wrap-anywhere whitespace-pre-wrap">{gate.codeSnippet}</pre>
              </div>
            </div>

            {/* Right Spec Pane */}
            <div className="flex flex-col justify-between p-6 sm:col-span-7 sm:p-7">
              <div>
                <div className="flex items-start justify-between gap-4">
                  <span className="tinted tone-ok tone-text rounded-full px-2.5 py-1 font-mono-code text-[11px] font-bold">
                    {gate.metric}
                  </span>
                  <ModalCloseButton onClose={close} className="hidden sm:inline-flex" />
                </div>

                <p id="gate-dialog-summary" className="mt-4 text-sm leading-relaxed text-fg-muted">
                  {gate.summary}
                </p>

                <ul className="mt-5 space-y-3">
                  {gate.bullets.map((bullet) => (
                    <li key={bullet} className="flex items-start gap-2.5 text-sm text-fg-muted">
                      <Zap className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
                      <span>{bullet}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="mt-7 flex flex-wrap items-center justify-end gap-3 border-t border-line pt-5">
                <button
                  type="button"
                  onClick={close}
                  className="btn-secondary min-h-10 px-4 py-2.5 text-xs"
                >
                  Close
                </button>
                <Link
                  href={gate.ctaHref}
                  className="primary-cta inline-flex min-h-10 items-center gap-2 px-5 py-2.5 text-xs"
                >
                  <span>Test This Gate Live</span>
                  <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}
