"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Database, Flame, ShieldAlert, Terminal } from "lucide-react";
import { BONUS_SCENARIOS, PRESET_SCENARIOS } from "@/lib/presets";
import { TiltCard3D } from "@/components/ui/TiltCard3D";
import { cn, formatNum } from "@/lib/utils";

const CATEGORIES = ["All", "Lock Disaster", "Analytics Bottleneck", "Unsafe Migration"] as const;

const SEVERITY_TONE: Record<string, string> = {
  CRITICAL: "tone-bad",
  HIGH: "tone-amber",
};

export default function ScenariosPage() {
  const [filter, setFilter] = useState<(typeof CATEGORIES)[number]>("All");

  const filteredPrimary =
    filter === "All"
      ? PRESET_SCENARIOS
      : PRESET_SCENARIOS.filter((s) => s.category === filter);

  return (
    <div className="relative py-14 sm:py-20">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* Header */}
        <div className="mx-auto max-w-3xl text-center">
          <div className="purple-glass-pill inline-flex max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-semibold text-amber-tint">
            <Flame className="h-3.5 w-3.5 shrink-0 text-amber" aria-hidden="true" />
            <span>Zero-Login Production Disasters · 1-Click Ephemeral Proof</span>
          </div>
          <h1 className="metallic-heading mt-5 text-[34px] font-bold leading-tight sm:text-[48px]">
            Production Disaster Scenarios
          </h1>
          <p className="mt-3 text-sm leading-relaxed text-fg-muted sm:text-base">
            Every scenario seeds tens of thousands of skewed PostgreSQL rows inside an isolated{" "}
            <span className="font-semibold text-violet">PGlite</span> sandbox so you can watch
            SchemaPilot detect blocking locks, reject unsafe drafts, and prove its final patch
            live.
          </p>

          {/* Category Filter Pills */}
          <div
            role="group"
            aria-label="Filter scenarios by category"
            className="mt-7 flex flex-wrap items-center justify-center gap-2"
          >
            {CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={filter === cat}
                onClick={() => setFilter(cat)}
                className={cn(
                  "min-h-9 rounded-full border px-4 py-1.5 text-xs font-bold transition-colors",
                  filter === cat
                    ? "border-violet bg-brand/12 text-violet dark:bg-brand/30 dark:text-fg"
                    : "border-line-strong bg-fg/[0.03] text-fg-muted hover:border-fg/35 hover:text-fg"
                )}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Section 1: Live Now (Core Verified Presets) */}
        <section aria-labelledby="core-presets-heading" className="mt-14">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <h2 id="core-presets-heading" className="metallic-heading text-2xl font-bold">
              Live Now — Core Presets
            </h2>
            <span aria-live="polite" className="font-mono-code text-xs text-ok">
              {filteredPrimary.length} runnable{" "}
              {filteredPrimary.length === 1 ? "sandbox" : "sandboxes"}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {filteredPrimary.map((scenario) => (
              <TiltCard3D
                key={scenario.id}
                variant="perk"
                innerClassName="flex min-h-[370px] flex-col justify-between p-6"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        "tinted tone-text rounded-full px-2.5 py-0.5 font-mono-code text-[11px] font-bold uppercase",
                        SEVERITY_TONE[scenario.severity] ?? "tone-amber"
                      )}
                    >
                      {scenario.severity}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono-code text-xs text-violet">
                      <Database className="h-3 w-3" aria-hidden="true" />
                      {formatNum(scenario.report.rowsSeeded)} rows seeded
                    </span>
                  </div>

                  <h3 className="mt-5 font-display text-xl font-bold leading-snug text-fg">
                    {scenario.title}
                  </h3>

                  <div className="tinted tone-ok tone-text mt-3 inline-flex rounded-xl px-3 py-1.5 font-mono-code text-xs font-bold">
                    {scenario.headlineMetric}
                  </div>

                  <p className="mt-4 text-sm leading-relaxed text-fg-muted">
                    {scenario.description}
                  </p>

                  <ul className="mt-4 flex flex-wrap gap-1.5" aria-label="Tags">
                    {scenario.tags.map((tag) => (
                      <li
                        key={tag}
                        className="rounded-md border border-line bg-fg/[0.04] px-2 py-0.5 font-mono-code text-[11px] text-fg-muted"
                      >
                        {tag}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="mt-6 flex items-center justify-between gap-3 border-t border-line pt-4">
                  <Link
                    href={`/reports/${scenario.report.id}`}
                    className="inline-flex min-h-9 items-center rounded font-mono-code text-xs font-semibold text-fg-muted underline-offset-4 transition-colors hover:text-fg hover:underline"
                  >
                    View Proof
                    <span className="sr-only"> for {scenario.title}</span>
                  </Link>
                  <Link
                    href={`/playground?preset=${scenario.id}&autorun=1`}
                    className="primary-cta inline-flex min-h-10 items-center gap-1.5 px-4 py-2 text-xs"
                  >
                    <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Load &amp; Prove</span>
                    <span className="sr-only">: {scenario.title}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </TiltCard3D>
            ))}
          </div>
        </section>

        {/* Section 2: Extended Disaster Playbooks */}
        <section aria-labelledby="playbooks-heading" className="mt-20">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <h2 id="playbooks-heading" className="metallic-heading text-2xl font-bold">
              Extended Playbooks
            </h2>
            <span className="font-mono-code text-xs text-amber-tint">
              Patterns proven inside the recorded runs
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            {BONUS_SCENARIOS.map((item) => (
              <TiltCard3D
                key={item.id}
                variant="amber"
                innerClassName="flex min-h-[260px] flex-col justify-between p-6"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1 font-mono-code text-[11px] font-bold uppercase text-amber-tint">
                      <ShieldAlert className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
                      {item.category}
                    </span>
                    <span className="font-mono-code text-xs text-ok">{item.metric}</span>
                  </div>
                  <h3 className="mt-4 font-display text-lg font-bold text-fg">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-fg-muted">{item.description}</p>
                  {item.evidence ? (
                    <p className="mt-3 rounded-lg border border-line bg-sunken px-3 py-2 font-mono-code text-[11px] leading-relaxed break-words text-fg-muted">
                      <span className="sr-only">Recorded evidence: </span>
                      {item.evidence}
                    </p>
                  ) : null}
                </div>

                <div className="mt-6 flex items-center justify-between gap-3 border-t border-line pt-4 text-xs">
                  <span className="font-mono-code text-fg-subtle">{item.rowsLabel}</span>
                  <Link
                    href={`/playground?preset=${item.mapsToPresetId}&autorun=1`}
                    className="inline-flex min-h-9 items-center gap-1 rounded font-bold text-violet underline-offset-4 hover:underline"
                  >
                    <span>Re-run Live</span>
                    <span className="sr-only">: {item.title}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </TiltCard3D>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
