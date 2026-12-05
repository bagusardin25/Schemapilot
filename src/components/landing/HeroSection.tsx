"use client";

import React, { useRef } from "react";
import Link from "next/link";
import { motion, useMotionValue, useReducedMotion, useSpring } from "motion/react";
import {
  ArrowUpRight,
  Database,
  Flame,
  Layers,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";

const LAYER_TILT = "rotateX(52deg) rotateZ(-36deg)";

// Figures come from the featured preset's recorded run (src/lib/showcase), not from copy.
const FEATURED = PRESET_SCENARIOS[0].report;
const fmtMs = (n: number) => (n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
const BEFORE_MS = fmtMs(FEATURED.summary.beforeReadMs);
const AFTER_MS = fmtMs(FEATURED.summary.afterReadMs);
const SPEEDUP = `${FEATURED.summary.speedupMultiplier}x`;
const FEATURED_ROWS = FEATURED.rowsSeeded.toLocaleString("en-US");
/** The recorded run that had to self-correct (falls back to the featured one), for the iteration pill. */
const CORRECTED = (PRESET_SCENARIOS.find((p) => p.report.iterations > 1) ?? PRESET_SCENARIOS[0]).report;
const CORRECTED_DIGEST = (() => {
  const h = CORRECTED.queryProofs.find((q) => q.queryId === CORRECTED.targetQueryId)?.afterHash ?? "";
  return h ? `${h.slice(0, 8)}...${h.slice(-4)}` : null;
})();
const CORRECTED_LABEL = PRESET_SCENARIOS.find((p) => p.report === CORRECTED)?.shortTitle ?? "Recorded run";

const HERO_STATS = [
  { label: "Sandbox Scale", value: "50,000", sub: "skewed rows in the hot table" },
  { label: "Verified Speedup", value: SPEEDUP, sub: "EXPLAIN ANALYZE" },
  { label: "Semantic Drift", value: "0.00%", sub: "SHA-256 rowset proof" },
];

/** Stagger index for the CSS `.rise-in` / `.line-rise` entrance animations. */
const stagger = (index: number) => ({ "--i": index }) as React.CSSProperties;

function IsometricPrism3D() {
  const stageRef = useRef<HTMLDivElement>(null);
  const reduceMotion = useReducedMotion();

  const rxRaw = useMotionValue(16);
  const ryRaw = useMotionValue(-18);

  const rotateX = useSpring(rxRaw, { stiffness: 120, damping: 18, mass: 0.6 });
  const rotateY = useSpring(ryRaw, { stiffness: 120, damping: 18, mass: 0.6 });

  function handlePointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (reduceMotion || e.pointerType !== "mouse") return;
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    rxRaw.set(16 - ny * 22);
    ryRaw.set(-18 + nx * 28);
  }

  function handlePointerLeave() {
    rxRaw.set(16);
    ryRaw.set(-18);
  }

  return (
    <div
      ref={stageRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      role="img"
      aria-label={`Illustration of SchemaPilot's three stacked layers: an ephemeral PGlite sandbox, a 5-agent orchestrator, and 3 proof gates, ending in a verified result of ${BEFORE_MS} milliseconds down to ${AFTER_MS} milliseconds with zero blocking locks.`}
      className="perspective-1000 relative mx-auto flex h-[360px] w-full max-w-[460px] items-center justify-center sm:h-[430px]"
    >
      {/* Ambient Prism Halo */}
      <div
        className="pointer-events-none absolute inset-6 rounded-full opacity-55 blur-[70px]"
        style={{ background: "var(--prism-halo)" }}
      />

      {/* Tilted Orbiting Rings (Pure CSS GPU Transforms) */}
      <div className="animate-orbit-ring pointer-events-none absolute h-[300px] w-[300px] rounded-full border border-violet/30 sm:h-[360px] sm:w-[360px]">
        <span className="absolute -top-1.5 left-1/2 h-3 w-3 -translate-x-1/2 rounded-full bg-violet shadow-[0_0_16px_var(--violet)]" />
      </div>
      <div className="animate-orbit-ring-reverse pointer-events-none absolute h-[236px] w-[236px] rounded-full border border-dashed border-amber/40 sm:h-[290px] sm:w-[290px]">
        <span className="absolute bottom-2 right-5 h-2.5 w-2.5 rounded-full bg-amber shadow-[0_0_14px_var(--amber)]" />
      </div>

      {/* 3D Isometric Stacked Glass Prism (True Z-Depth Layers) */}
      <motion.div
        style={{
          rotateX,
          rotateY,
          transformStyle: "preserve-3d",
        }}
        className="animate-float-slow preserve-3d relative h-[200px] w-[236px] sm:h-[250px] sm:w-[310px]"
      >
        {/* Layer 1 (Base Z = -30px): Ephemeral PGlite Sandbox */}
        <div
          style={{ transform: `translateZ(-30px) ${LAYER_TILT}` }}
          className="prism-layer prism-layer-1"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-code text-[10px] font-bold uppercase tracking-widest text-violet">
              LAYER 01 · SANDBOX
            </span>
            <Database className="h-4 w-4 text-violet" />
          </div>
          <div>
            <p className="font-display text-sm font-bold text-fg">Ephemeral PGlite Engine</p>
            <p className="font-mono-code text-[10px] text-fg-subtle">
              {FEATURED_ROWS} skewed rows · EXPLAIN BUFFERS
            </p>
          </div>
        </div>

        {/* Layer 2 (Mid Z = 22px): 5-Agent Orchestrator */}
        <div
          style={{ transform: `translateZ(22px) ${LAYER_TILT}` }}
          className="prism-layer prism-layer-2"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-code text-[10px] font-bold uppercase tracking-widest text-amber-tint">
              LAYER 02 · ORCHESTRATOR
            </span>
            <Layers className="h-4 w-4 text-amber" />
          </div>
          <div className="flex flex-wrap gap-1">
            {["Profiler", "Seeder", "Lock", "Optimizer", "Synth"].map((a) => (
              <span
                key={a}
                className="rounded-md border border-line-strong bg-fg/[0.06] px-1.5 py-0.5 font-mono-code text-[10px] text-fg"
              >
                {a}
              </span>
            ))}
          </div>
        </div>

        {/* Layer 3 (Upper Z = 72px): 3 Deterministic Gates */}
        <div
          style={{ transform: `translateZ(72px) ${LAYER_TILT}` }}
          className="prism-layer prism-layer-3"
        >
          <div className="flex items-center justify-between">
            <span className="font-mono-code text-[10px] font-bold uppercase tracking-widest text-ok">
              LAYER 03 · 3 PROOF GATES
            </span>
            <ShieldCheck className="h-4 w-4 text-ok" />
          </div>
          <div className="space-y-1 font-mono-code text-[10px]">
            <div className="flex items-center justify-between text-ok">
              <span>Gate 1 · Lock &amp; Rollback</span>
              <span>PASS</span>
            </div>
            <div className="flex items-center justify-between text-ok">
              <span>Gate 2 · SHA-256 Match</span>
              <span>EXACT</span>
            </div>
            <div className="flex items-center justify-between text-amber-tint">
              <span>Gate 3 · Read/Write Plan</span>
              <span>{SPEEDUP}</span>
            </div>
          </div>
        </div>

        {/* Floating Front Proof Chip (Z = 128px). Pulled inward below `sm` so the
            perspective-magnified chip stays inside a 375px viewport. */}
        <div className="absolute -top-4 right-2 whitespace-nowrap rounded-xl border border-ok-solid/45 bg-overlay/95 px-3.5 py-2.5 shadow-[0_12px_36px_rgba(16,185,129,0.28)] backdrop-blur-md [transform:translate3d(0,-26px,128px)] sm:-right-4 sm:[transform:translate3d(28px,-26px,128px)]">
          <div className="flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-ok">
            <Zap className="h-3 w-3" />
            VERIFIED PASS
          </div>
          <div className="mt-0.5 font-mono-code text-sm font-bold text-fg">
            {BEFORE_MS}ms <span className="text-ok">-&gt; {AFTER_MS}ms</span>
          </div>
          <div className="font-mono-code text-[10px] text-fg-subtle">0 blocking locks left</div>
        </div>

        {/* Floating Bottom-Left Self-Correction Pill (Z = 115px) */}
        <div className="absolute -bottom-6 left-1 whitespace-nowrap rounded-xl border border-amber/50 bg-overlay/95 px-3 py-2 shadow-[0_12px_32px_rgba(244,166,11,0.24)] backdrop-blur-md [transform:translate3d(0,16px,115px)] sm:-left-4 sm:[transform:translate3d(-18px,16px,115px)]">
          <div className="font-mono-code text-[10px] font-semibold text-amber-tint">
            {CORRECTED.iterations > 1
              ? `Iter 1 REJECTED -> Iter ${CORRECTED.iterations} FIXED`
              : `Verified in iteration 1`}
          </div>
          <div className="font-mono-code text-[10px] text-fg-subtle">
            {CORRECTED_LABEL}
            {CORRECTED_DIGEST ? ` · SHA-256: ${CORRECTED_DIGEST}` : ""}
          </div>
        </div>
      </motion.div>
    </div>
  );
}

export function HeroSection() {
  return (
    <section className="relative overflow-hidden pb-20 pt-12 sm:pb-28 sm:pt-20">
      {/* Pure-CSS 3D Cosmic Perspective Floor Grid */}
      <div
        aria-hidden="true"
        className="cosmic-grid-floor pointer-events-none absolute inset-x-0 bottom-0 h-[380px] opacity-60"
      />

      <div className="relative z-10 mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid items-center gap-14 lg:grid-cols-12 lg:gap-8">
          {/* Left Hero Copy */}
          <div className="min-w-0 lg:col-span-7">
            <div
              style={stagger(0)}
              className="rise-in purple-glass-pill inline-flex max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-semibold text-violet"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber" aria-hidden="true" />
              <span>Autonomous PostgreSQL Guard · 5 Agents + 3 Proof Gates</span>
            </div>

            <h1 className="mt-6 font-display text-[34px] font-bold leading-[1.06] text-fg sm:text-[52px] lg:text-[56px]">
              <span className="line-mask">
                <span className="line-rise" style={stagger(0)}>
                  Prove Every Postgres
                </span>
              </span>{" "}
              <span className="line-mask">
                <span className="line-rise hero-gradient-text" style={stagger(1)}>
                  Migration Before Deploy
                </span>
              </span>
            </h1>

            <p
              style={stagger(3)}
              className="rise-in mt-6 max-w-xl text-base leading-relaxed text-fg-muted sm:text-[18px]"
            >
              Stop shipping blind AI SQL guesses.{" "}
              <span className="font-semibold text-fg">SchemaPilot</span> spins up an isolated
              ephemeral <span className="font-semibold text-violet">PGlite</span> database with
              50,000 skewed rows in the hot table, flags{" "}
              <span className="font-semibold text-amber-tint">ACCESS EXCLUSIVE</span> locks, proves
              SHA-256 result equivalence, and benchmarks real{" "}
              <code className="font-mono-code rounded bg-fg/[0.08] px-1.5 py-0.5 text-[14px] text-ok">
                EXPLAIN (ANALYZE, BUFFERS)
              </code>{" "}
              speedups in a closed self-correcting loop.
            </p>

            {/* CTAs */}
            <div
              style={stagger(4)}
              className="rise-in mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4"
            >
              <Link
                href="/playground"
                className="primary-cta inline-flex min-h-12 items-center justify-center gap-2.5 px-6 py-3.5 text-sm sm:text-[15px]"
              >
                <Terminal className="h-4 w-4" aria-hidden="true" />
                <span>Launch Live Sandbox</span>
                <ArrowUpRight className="h-4 w-4 opacity-75" aria-hidden="true" />
              </Link>

              <Link
                href="/playground?preset=flash-sale-lock&autorun=1"
                className="purple-glass-pill glass-action inline-flex min-h-12 items-center justify-center gap-2 rounded-2xl px-5 py-3.5 text-sm font-bold text-fg"
              >
                <Flame className="h-4 w-4 text-amber" aria-hidden="true" />
                <span>Run Flash Sale Disaster</span>
              </Link>
            </div>

            {/* Proof Telemetry Strip */}
            <dl className="mt-10 grid max-w-xl grid-cols-3 gap-2.5 sm:gap-4">
              {HERO_STATS.map((stat, index) => (
                <div
                  key={stat.label}
                  style={stagger(5 + index)}
                  className="rise-in rounded-2xl border border-line bg-surface/80 p-3 shadow-card backdrop-blur-md sm:p-3.5"
                >
                  <dt className="text-[11px] font-medium leading-tight text-fg-subtle sm:text-xs">
                    {stat.label}
                  </dt>
                  <dd className="mt-1 font-display text-xl font-bold text-fg sm:text-2xl">
                    {stat.value}
                  </dd>
                  <dd className="font-mono-code text-[11px] leading-tight text-violet">
                    {stat.sub}
                  </dd>
                </div>
              ))}
            </dl>
          </div>

          {/* Right Interactive 3D Isometric Prism */}
          <div style={stagger(2)} className="rise-in lg:col-span-5">
            <IsometricPrism3D />
            <p className="mt-2 hidden text-center font-mono-code text-xs text-fg-subtle pointer-fine:block">
              Move cursor over prism to inspect 3D layers · 0 WebGL overhead (60fps CSS 3D)
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
