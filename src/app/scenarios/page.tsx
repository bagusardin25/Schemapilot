"use client";

import React, { useState } from "react";
import Link from "next/link";
import { ArrowUpRight, Database, ShieldAlert } from "lucide-react";
import { BONUS_SCENARIOS, PRESET_SCENARIOS } from "@/lib/presets";
import { SurfaceCard } from "@/components/ui/SurfaceCard";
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
          <p className="eyebrow text-fg-subtle">Scenarios</p>
          <h1 className="metallic-heading mt-5 text-[38px] sm:text-[54px]">
            Production disaster scenarios
          </h1>
          <p className="mt-5 text-sm leading-relaxed text-fg-muted sm:text-base">
            Each scenario seeds tens of thousands of skewed PostgreSQL rows in an isolated PGlite
            sandbox, so you can watch SchemaPilot find the blocking locks, reject unsafe drafts
            and prove its final patch. One click, no login.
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
                  "min-h-9 rounded-full border px-4 py-1.5 text-[13px] font-medium transition-colors",
                  filter === cat
                    ? "border-fg/25 bg-fg/[0.07] text-fg"
                    : "border-line text-fg-muted hover:border-line-strong hover:text-fg"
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
            <h2 id="core-presets-heading" className="metallic-heading text-[1.7rem]">
              Core presets
            </h2>
            <span aria-live="polite" className="text-[13px] text-fg-subtle">
              {filteredPrimary.length} runnable{" "}
              {filteredPrimary.length === 1 ? "sandbox" : "sandboxes"}
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {filteredPrimary.map((scenario) => (
              <SurfaceCard
                key={scenario.id}
                innerClassName="flex min-h-[360px] flex-col justify-between p-6"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        "badge tinted capitalize",
                        SEVERITY_TONE[scenario.severity] ?? "tone-amber"
                      )}
                    >
                      {scenario.severity.toLowerCase()}
                    </span>
                    <span className="inline-flex items-center gap-1 font-mono-code text-xs text-fg-subtle">
                      <Database className="h-3 w-3" aria-hidden="true" />
                      {formatNum(scenario.report.rowsSeeded)} rows seeded
                    </span>
                  </div>

                  <h3 className="mt-5 text-[17px] font-semibold leading-snug tracking-[-0.01em] text-fg">
                    {scenario.title}
                  </h3>

                  <div className="mt-2.5 font-mono-code text-[13px] text-ok">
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
                    className="inline-flex min-h-9 items-center rounded text-[13px] text-fg-muted underline-offset-4 transition-colors hover:text-fg hover:underline"
                  >
                    View proof report
                    <span className="sr-only"> for {scenario.title}</span>
                  </Link>
                  <Link
                    href={`/playground?preset=${scenario.id}&autorun=1`}
                    className="primary-cta inline-flex min-h-10 items-center gap-1.5 px-4 py-2 text-[13px]"
                  >
                    <span>Run in sandbox</span>
                    <span className="sr-only">: {scenario.title}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </SurfaceCard>
            ))}
          </div>
        </section>

        {/* Section 2: Extended Disaster Playbooks */}
        <section aria-labelledby="playbooks-heading" className="mt-20">
          <div className="mb-6 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <h2 id="playbooks-heading" className="metallic-heading text-[1.7rem]">
              Extended playbooks
            </h2>
            <span className="text-[13px] text-fg-subtle">
              Patterns proven inside the recorded runs
            </span>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
            {BONUS_SCENARIOS.map((item) => (
              <SurfaceCard
                key={item.id}
                innerClassName="flex min-h-[260px] flex-col justify-between p-6"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[13px] text-fg-subtle">
                      <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                      {item.category}
                    </span>
                    <span className="font-mono-code text-xs text-ok">{item.metric}</span>
                  </div>
                  <h3 className="mt-4 text-[17px] font-semibold leading-snug tracking-[-0.01em] text-fg">{item.title}</h3>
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
                    className="inline-flex min-h-9 items-center gap-1 rounded text-[13px] font-medium text-fg underline-offset-4 hover:underline"
                  >
                    <span>Run it live</span>
                    <span className="sr-only">: {item.title}</span>
                    <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </Link>
                </div>
              </SurfaceCard>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
