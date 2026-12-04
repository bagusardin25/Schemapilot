"use client";

import React, { useRef, useState } from "react";
import gsap from "gsap";
import { useGSAP } from "@gsap/react";
import { ArrowRight, Database, RotateCcw, ShieldAlert } from "lucide-react";
import { LOCK_HAZARD_CHIPS } from "@/lib/presets";
import { cn } from "@/lib/utils";

gsap.registerPlugin(useGSAP);

const TOPOLOGY_NODES = [
  { id: "profiler", label: "01 Profiler", x: 95, y: 110, sub: "DDL + Workload" },
  { id: "seeder", label: "02 Seeder", x: 255, y: 110, sub: "50k Skewed Rows" },
  { id: "lock", label: "03 Lock Auditor", x: 425, y: 110, sub: "AST Lock Rules" },
  { id: "optimizer", label: "04 Optimizer", x: 595, y: 110, sub: "Expand-Contract" },
  { id: "gates", label: "3 Proof Gates", x: 765, y: 110, sub: "Lock·Hash·EXPLAIN" },
  { id: "synth", label: "05 Synthesizer", x: 915, y: 110, sub: "PR Proof Bundle" },
];

type StageId = "lock" | "optimizer" | "gates";

const INTERCEPT_COPY: Record<StageId, string> = {
  lock: "LockAuditorAgent + Gate 1 (AST Lock & Rollback)",
  optimizer: "OptimizerAgent + Gate 3 (EXPLAIN Read/Write Benchmark)",
  gates: "Gate 2 (SHA-256 Canonical Result-Set Hash)",
};

function stageFor(category: string): StageId {
  if (category === "LLM Bug") return "gates";
  if (category === "Read Latency" || category === "O(N²) Loop" || category === "Over-Indexing") {
    return "optimizer";
  }
  return "lock";
}

const RISK_TONE: Record<string, string> = {
  Critical: "tone-bad",
  High: "tone-amber",
  Medium: "tone-violet",
};

const RISK_DOT: Record<string, string> = {
  Critical: "bg-bad-solid dark:shadow-[0_0_8px_rgba(239,68,68,0.85)]",
  High: "bg-amber dark:shadow-[0_0_8px_rgba(244,166,11,0.8)]",
  Medium: "bg-violet",
};

export function HazardMatrixSection() {
  const [selectedHazard, setSelectedHazard] = useState<string>(LOCK_HAZARD_CHIPS[0].name);
  const mapRef = useRef<HTMLDivElement>(null);

  const activeChip =
    LOCK_HAZARD_CHIPS.find((c) => c.name === selectedHazard) ?? LOCK_HAZARD_CHIPS[0];

  const highlightedStage = stageFor(activeChip.category);
  const targetNode = TOPOLOGY_NODES.find((n) => n.id === highlightedStage) ?? TOPOLOGY_NODES[2];

  // Threat trace: a packet runs down the pipeline and the intercepting stage pulses.
  useGSAP(
    () => {
      const mm = gsap.matchMedia();
      mm.add("(prefers-reduced-motion: no-preference)", () => {
        gsap
          .timeline()
          .fromTo(
            ".trace-dot",
            { attr: { cx: TOPOLOGY_NODES[0].x }, autoAlpha: 1 },
            { attr: { cx: targetNode.x }, duration: 0.85, ease: "power2.inOut" }
          )
          .to(".trace-dot", { autoAlpha: 0, duration: 0.2 })
          .fromTo(
            ".trace-ring",
            { scale: 1, autoAlpha: 0.95, transformOrigin: "50% 50%" },
            { scale: 1.18, autoAlpha: 0, duration: 0.75, ease: "power2.out" },
            "<"
          );
      });
    },
    { scope: mapRef, dependencies: [selectedHazard], revertOnUpdate: true }
  );

  return (
    <section className="relative py-20 sm:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* Metallic Section Heading */}
        <div className="mx-auto max-w-2xl text-center">
          <p className="eyebrow text-amber">Deterministic Detection Surface</p>
          <h2 className="metallic-heading mt-3 text-[28px] font-bold leading-tight sm:text-[40px]">
            Catch Every Silent Database Disaster
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-fg-muted sm:text-base">
            Select any PostgreSQL production failure mode below to trace which specialized agent
            and deterministic gate intercepts it before merge.
          </p>
        </div>

        {/* 15 Interactive Hazard Chips */}
        <div
          role="group"
          aria-label="PostgreSQL failure modes"
          className="mt-10 grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:items-center sm:justify-center sm:gap-3"
        >
          {LOCK_HAZARD_CHIPS.map((chip) => {
            const isSelected = chip.name === selectedHazard;
            return (
              <button
                key={chip.name}
                type="button"
                aria-pressed={isSelected}
                onClick={() => setSelectedHazard(chip.name)}
                className={cn(
                  "cosmic-card-amber group text-left transition-transform duration-200 hover:-translate-y-0.5",
                  isSelected && "ring-1 ring-amber"
                )}
              >
                <span
                  className={cn(
                    "flex h-full min-h-11 items-center gap-2.5 rounded-[calc(0.875rem-1px)] px-3 py-2.5 sm:min-h-10 sm:px-3.5",
                    isSelected
                      ? "[background:color-mix(in_oklab,var(--amber)_13%,var(--surface))]"
                      : "bg-surface"
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn("h-2 w-2 shrink-0 rounded-full", RISK_DOT[chip.risk])}
                  />
                  <span className="font-mono-code text-xs font-semibold leading-tight text-fg">
                    {chip.name}
                  </span>
                  <span className="sr-only">, {chip.risk} risk</span>
                  <span className="hidden rounded bg-fg/[0.07] px-1.5 py-0.5 text-[11px] text-fg-subtle sm:inline-block">
                    {chip.category}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        {/* Multi-Agent Closed-Loop Map */}
        <div ref={mapRef} className="panel mt-10 overflow-hidden rounded-3xl p-5 sm:p-8">
          <div className="mb-5 flex flex-col items-start justify-between gap-3 border-b border-line pb-4 sm:flex-row sm:items-center">
            <div className="flex flex-wrap items-center gap-2.5">
              <ShieldAlert className="h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
              <span className="font-mono-code text-xs font-semibold text-fg">
                Active Threat Trace: <span className="text-amber-tint">{activeChip.name}</span>
              </span>
              <span
                className={cn(
                  "tinted tone-text rounded-full px-2 py-0.5 text-[11px] font-bold uppercase",
                  RISK_TONE[activeChip.risk]
                )}
              >
                {activeChip.risk}
              </span>
            </div>
            <div className="flex items-center gap-2 font-mono-code text-xs text-violet">
              <RotateCcw className="h-3.5 w-3.5 shrink-0 text-amber" aria-hidden="true" />
              <span>Bounded Self-Correction Loop (Max 3 Iterations)</span>
            </div>
          </div>

          {/* Compact stage list for phones and tablets, where the wide diagram would be unreadable */}
          <div className="lg:hidden">
            <p className="tinted tone-violet tone-text flex items-center gap-2 rounded-xl px-3.5 py-2.5 font-mono-code text-xs font-bold">
              <Database className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Isolated ephemeral PostgreSQL sandbox · 50k rows
            </p>
            <ol className="mt-3 grid gap-2 sm:grid-cols-2">
              {TOPOLOGY_NODES.map((node) => {
                const intercepts = node.id === highlightedStage;
                return (
                  <li
                    key={node.id}
                    className={cn(
                      "flex items-center gap-3 rounded-xl border px-3.5 py-3 transition-colors",
                      intercepts
                        ? "border-amber bg-amber/10"
                        : node.id === "gates"
                          ? "border-brand-bright/60 bg-brand/10"
                          : "border-line bg-surface-2"
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-bold text-fg">{node.label}</div>
                      <div className="font-mono-code text-xs text-fg-subtle">{node.sub}</div>
                    </div>
                    {intercepts && (
                      <span className="tinted tone-amber tone-text shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold uppercase">
                        Intercepts
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
            <p className="mt-3 flex items-center gap-2 font-mono-code text-xs text-amber-tint">
              <RotateCcw className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              Rejected by a gate -&gt; Optimizer self-corrects
            </p>
          </div>

          {/* Full topology diagram on large screens */}
          <div className="hidden lg:block">
            <svg
              viewBox="0 0 1010 245"
              className="mx-auto w-full"
              role="img"
              aria-label={`Multi-agent closed-loop verification topology. ${activeChip.name} is intercepted by ${INTERCEPT_COPY[highlightedStage]}.`}
            >
              <defs>
                {/* Faint film grain kept inside each node's own shape. (Blending raw turbulence
                    over the node painted an opaque block of static across the whole filter
                    region and buried the labels.) */}
                <filter id="map-grain" colorInterpolationFilters="sRGB">
                  <feTurbulence
                    type="fractalNoise"
                    baseFrequency="0.9"
                    numOctaves="2"
                    result="noise"
                  />
                  <feColorMatrix
                    in="noise"
                    type="matrix"
                    values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0.16 0 0 0 0"
                    result="specks"
                  />
                  <feComposite in="specks" in2="SourceAlpha" operator="in" result="grain" />
                  <feMerge>
                    <feMergeNode in="SourceGraphic" />
                    <feMergeNode in="grain" />
                  </feMerge>
                </filter>
                {/* userSpaceOnUse: horizontal lines have a zero-height box, which would void a bbox gradient */}
                <linearGradient
                  id="purple-flow"
                  gradientUnits="userSpaceOnUse"
                  x1="95"
                  y1="0"
                  x2="915"
                  y2="0"
                >
                  <stop offset="0%" stopColor="#5522DF" />
                  <stop offset="100%" style={{ stopColor: "var(--violet)" }} />
                </linearGradient>
                <linearGradient
                  id="amber-loop"
                  gradientUnits="userSpaceOnUse"
                  x1="765"
                  y1="0"
                  x2="595"
                  y2="0"
                >
                  <stop offset="0%" stopColor="#EF4444" />
                  <stop offset="50%" stopColor="#F4A60B" />
                  <stop offset="100%" style={{ stopColor: "var(--amber-tint)" }} />
                </linearGradient>
              </defs>

              {/* Subtle dot grid backdrop */}
              <g opacity="0.22" style={{ fill: "var(--violet)" }}>
                {Array.from({ length: 19 }).map((_, col) =>
                  Array.from({ length: 5 }).map((__, row) => (
                    <circle key={`${col}-${row}`} cx={30 + col * 52} cy={30 + row * 48} r="1.2" />
                  ))
                )}
              </g>

              {/* Forward Pipeline Connections */}
              {TOPOLOGY_NODES.slice(0, -1).map((node, i) => {
                const next = TOPOLOGY_NODES[i + 1];
                return (
                  <g key={node.id}>
                    <line
                      x1={node.x + 64}
                      y1={node.y}
                      x2={next.x - 64}
                      y2={next.y}
                      strokeWidth="2"
                      style={{ stroke: "var(--topo-link)" }}
                    />
                    <line
                      x1={node.x + 64}
                      y1={node.y}
                      x2={next.x - 64}
                      y2={next.y}
                      stroke="url(#purple-flow)"
                      strokeWidth="2.2"
                      className="animate-dash-flow"
                    />
                  </g>
                );
              })}

              {/* Threat-trace packet (animated by GSAP, hidden at rest) */}
              <circle
                className="trace-dot"
                cx={TOPOLOGY_NODES[0].x}
                cy={110}
                r="5"
                opacity="0"
                style={{ fill: "var(--amber)" }}
              />

              {/* Self-Correction Rejection Arc (3 Proof Gates -> OptimizerAgent) */}
              <path
                d="M 765 144 C 765 218, 595 218, 595 144"
                fill="none"
                stroke="url(#amber-loop)"
                strokeWidth="2.4"
                className="animate-dash-flow"
              />
              <rect
                x="590"
                y="196"
                width="180"
                height="24"
                rx="12"
                strokeOpacity="0.55"
                style={{ fill: "var(--topo-loop)", stroke: "var(--amber)" }}
              />
              <text
                x="680"
                y="212"
                textAnchor="middle"
                fontSize="11"
                fontWeight="700"
                className="font-mono-code"
                style={{ fill: "var(--amber-tint)" }}
              >
                REJECTED -&gt; SELF-CORRECT
              </text>

              {/* Ephemeral PGlite Shared Sandbox Bus */}
              <rect
                x="185"
                y="18"
                width="650"
                height="30"
                rx="15"
                strokeOpacity="0.55"
                style={{ fill: "var(--topo-bus)", stroke: "var(--brand)" }}
              />
              <text
                x="510"
                y="37"
                textAnchor="middle"
                fontSize="11.5"
                fontWeight="700"
                className="font-mono-code"
                style={{ fill: "var(--violet)" }}
              >
                ISOLATED EPHEMERAL POSTGRESQL SANDBOX (@electric-sql/pglite · 50k ROWS)
              </text>

              {/* Vertical links to PGlite Bus */}
              {[255, 425, 595, 765].map((cx) => (
                <line
                  key={cx}
                  x1={cx}
                  y1={48}
                  x2={cx}
                  y2={76}
                  strokeOpacity="0.5"
                  strokeDasharray="4 4"
                  style={{ stroke: "var(--brand)" }}
                />
              ))}

              {/* Nodes */}
              {TOPOLOGY_NODES.map((node) => {
                const intercepts = node.id === highlightedStage;
                const active = intercepts || node.id === "gates";
                return (
                  <g key={node.id} filter="url(#map-grain)" className="light:[filter:none]">
                    <rect
                      x={node.x - 64}
                      y={node.y - 34}
                      width="128"
                      height="68"
                      rx="14"
                      strokeWidth={intercepts ? "2" : "1.2"}
                      style={{
                        fill: active ? "var(--topo-node-active)" : "var(--topo-node)",
                        stroke: intercepts
                          ? "var(--amber)"
                          : active
                            ? "var(--brand-bright)"
                            : "var(--topo-node-stroke)",
                      }}
                    />
                    <text
                      x={node.x}
                      y={node.y - 5}
                      textAnchor="middle"
                      fontSize="13"
                      fontWeight="700"
                      style={{ fill: "var(--fg)" }}
                    >
                      {node.label}
                    </text>
                    <text
                      x={node.x}
                      y={node.y + 15}
                      textAnchor="middle"
                      fontSize="11"
                      className="font-mono-code"
                      style={{ fill: intercepts ? "var(--amber-tint)" : "var(--violet)" }}
                    >
                      {node.sub}
                    </text>
                  </g>
                );
              })}

              {/* Intercept pulse (animated by GSAP, hidden at rest) */}
              <rect
                className="trace-ring"
                x={targetNode.x - 64}
                y={targetNode.y - 34}
                width="128"
                height="68"
                rx="14"
                fill="none"
                strokeWidth="2"
                opacity="0"
                style={{ stroke: "var(--amber)" }}
              />
            </svg>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-fg-muted">
            <p aria-live="polite">
              Intercepted by{" "}
              <strong className="text-fg">{INTERCEPT_COPY[highlightedStage]}</strong>
            </p>
            <p className="inline-flex items-center gap-1 font-mono-code text-violet">
              Zero LLM self-grading <ArrowRight className="h-3 w-3" aria-hidden="true" /> 100%
              Postgres proof
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
