"use client";

import React, { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Pause, Play, RotateCcw, X } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AuditStage, TraceLogEntry } from "@/lib/types";
import { cn, formatNum } from "@/lib/utils";
import { highlightLine } from "@/components/ui/SqlCodeBlock";

/**
 * The hero's product preview: a replay of the recorded flash-sale audit (src/lib/showcase).
 * Every row, verdict and figure comes from that recording; the component only decides how
 * much of it is visible yet. It plays once when it scrolls into view, can be paused or
 * replayed, and shows the finished state straight away under prefers-reduced-motion.
 */

const PRESET = PRESET_SCENARIOS[0];
const REPORT = PRESET.report;
const SUMMARY = REPORT.summary;
const EVENTS: TraceLogEntry[] = REPORT.traceLogs;
const TOTAL = EVENTS.length;

const STEPS: { stage: AuditStage; label: string }[] = [
  { stage: "profiling", label: "Profile" },
  { stage: "seeding", label: "Seed" },
  { stage: "baseline", label: "Baseline" },
  { stage: "lock_audit", label: "Lock audit" },
  { stage: "optimizing", label: "Rewrite" },
  { stage: "verifying", label: "Verify" },
  { stage: "synthesizing", label: "Report" },
];

const firstIndex = (test: (e: TraceLogEntry) => boolean) => {
  const i = EVENTS.findIndex(test);
  return i < 0 ? TOTAL : i;
};

/** Event after which the lock findings are known, and after which the patch exists. */
const HAZARDS_AT = firstIndex((e) => e.stage === "lock_audit" && e.status === "rejected");
const PATCH_AT = firstIndex((e) => e.stage === "optimizing");
const VERIFY_AT = firstIndex((e) => e.stage === "verifying");

const fmtMs = (n: number) => (n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3));
const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n)}%`;

const READS = REPORT.queryProofs.filter((q) => q.type === "READ");
const READS_MATCHED = READS.filter((q) => q.matched).length;

/** How the recording was produced: its token count, or the engine when no LLM was involved. */
const ENGINE_NOTE =
  REPORT.totalTokens > 0
    ? `${formatNum(REPORT.totalTokens)} LLM tokens`
    : REPORT.mode === "deterministic"
      ? "deterministic engine"
      : "";

const GATES = [
  {
    id: "g1",
    name: "Lock safety",
    at: firstIndex((e) => e.agent.startsWith("Gate 1")),
    result: `${SUMMARY.locksEliminated} → ${REPORT.remainingHazards ?? 0} blocking locks`,
  },
  {
    id: "g2",
    name: "Equivalence",
    at: firstIndex((e) => e.agent.startsWith("Gate 2")),
    result: `${READS_MATCHED}/${READS.length} result sets identical`,
  },
  {
    id: "g3",
    name: "Benchmark",
    at: firstIndex((e) => e.agent.startsWith("Gate 3")),
    result: `${SUMMARY.speedupMultiplier}× faster · writes ${signed(SUMMARY.writeOverheadPct)}`,
  },
];

/* ---------- The two files shown in the editor pane ---------- */

const stripComments = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("--"))
    .join("\n");

const ORIGINAL_LINES = stripComments(REPORT.beforeMigrationSql).split("\n");
const PATCH_LINES = stripComments(`${REPORT.expandMigrationSql}\n${REPORT.contractMigrationSql}`).split("\n");

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Line of the original migration each recorded lock hazard points at (its most specific line). */
const DIAGNOSTICS = new Map<number, { lockMode: string; rule: string }>();
for (const hazard of REPORT.lockHazards) {
  const statement = squash(hazard.statement);
  let best = -1;
  ORIGINAL_LINES.forEach((line, i) => {
    const bare = squash(line).replace(/[,;]$/, "");
    if (bare.length < 12 || !statement.includes(bare) || DIAGNOSTICS.has(i)) return;
    if (best < 0 || bare.length > squash(ORIGINAL_LINES[best]).length) best = i;
  });
  if (best >= 0) DIAGNOSTICS.set(best, { lockMode: hazard.lockMode, rule: hazard.rule ?? hazard.severity });
}

/**
 * How long a row stays the newest one: slower steps of the recording linger a little longer,
 * and the replay rests on the flagged migration before the patch replaces it.
 */
const delayFor = (index: number) =>
  index === PATCH_AT ? 1700 : Math.min(620, 260 + (EVENTS[index]?.durationMs ?? 60) * 0.45);

/** Rows of the trace kept in the DOM; the pane clips the oldest ones on small screens. */
const FEED_ROWS = 10;

type View = "original" | "patch";

export function AuditReplay() {
  const rootRef = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [pinned, setPinned] = useState<View | null>(null);

  // Plays once, when the window is actually on screen. Without motion it shows the result.
  useEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const settle = setTimeout(() => setCursor(TOTAL), 0);
      return () => clearTimeout(settle);
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        setPlaying(true);
      },
      { threshold: 0.3 }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!playing) return;
    if (cursor >= TOTAL) {
      const stop = setTimeout(() => setPlaying(false), 0);
      return () => clearTimeout(stop);
    }
    const tick = setTimeout(() => setCursor((c) => Math.min(TOTAL, c + 1)), delayFor(cursor));
    return () => clearTimeout(tick);
  }, [playing, cursor]);

  const done = cursor >= TOTAL;
  const activeStage: AuditStage = cursor === 0 ? "idle" : done ? "completed" : EVENTS[cursor - 1].stage;
  const activeStep = STEPS.findIndex((s) => s.stage === activeStage);
  const hazardsKnown = cursor > HAZARDS_AT;
  const patchReady = cursor > PATCH_AT;
  const view: View = pinned ?? (patchReady ? "patch" : "original");
  const feed = EVENTS.slice(Math.max(0, cursor - FEED_ROWS), cursor);

  const replay = () => {
    setPinned(null);
    setCursor(0);
    setPlaying(true);
  };

  const statusLabel = done
    ? `Verified in ${(REPORT.totalDurationMs / 1000).toFixed(1)} s`
    : cursor === 0
      ? "Queued"
      : `${STEPS[activeStep]?.label ?? "Working"}…`;

  return (
    <div ref={rootRef} className="window text-left">
      <p className="sr-only">
        Replay of a recorded audit of the {PRESET.shortTitle} migration on{" "}
        {formatNum(REPORT.rowsSeeded)} seeded rows. The lock audit finds {REPORT.lockHazards.length}{" "}
        blocking locks, the migration is rewritten, and all three gates pass:{" "}
        {GATES.map((g) => g.result).join("; ")}.
      </p>

      {/* Title bar */}
      <div className="window-bar justify-between">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className={cn("dot", done ? "tone-ok" : cursor > 0 ? "tone-accent" : "", playing && !done && "dot-live")}
          />
          <span className="truncate text-[13px] font-medium text-fg">{PRESET.shortTitle}</span>
          <span className="hidden font-mono-code text-xs text-fg-subtle sm:inline">{REPORT.id}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <span className="mr-1.5 hidden text-xs text-fg-subtle md:inline">Recorded run</span>
          {!done && (
            <button
              type="button"
              onClick={() => setPlaying((p) => !p)}
              className="icon-btn h-8 w-8"
              aria-label={playing ? "Pause the replay" : "Resume the replay"}
            >
              {playing ? (
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
              )}
            </button>
          )}
          <button type="button" onClick={replay} className="icon-btn h-8 w-8" aria-label="Replay the audit">
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
        {/* Editor pane */}
        <div className="flex min-w-0 flex-col border-b border-line lg:border-b-0 lg:border-r">
          <div className="flex items-center gap-1 border-b border-line px-2.5 py-1.5">
            {(
              [
                { id: "original", label: "migration.sql", enabled: true },
                { id: "patch", label: "patch.sql", enabled: patchReady },
              ] as const
            ).map((file) => (
              <button
                key={file.id}
                type="button"
                disabled={!file.enabled}
                aria-pressed={view === file.id}
                onClick={() => setPinned(file.id)}
                className={cn(
                  "whitespace-nowrap rounded-md px-2.5 py-1.5 font-mono-code text-xs transition-colors",
                  view === file.id ? "bg-fg/[0.07] text-fg" : "text-fg-subtle hover:text-fg",
                  !file.enabled && "opacity-40 hover:text-fg-subtle"
                )}
              >
                {file.label}
              </button>
            ))}
            <span
              className={cn(
                "badge tinted ml-auto transition-opacity duration-300",
                view === "patch" ? "tone-ok" : "tone-bad",
                view === "patch" || hazardsKnown ? "opacity-100" : "opacity-0"
              )}
            >
              {view === "patch" ? (REPORT.remainingHazards ?? 0) : REPORT.lockHazards.length}
              <span className="sm:hidden">locks</span>
              <span className="hidden sm:inline">blocking locks</span>
            </span>
          </div>

          <div
            aria-hidden="true"
            className="h-[236px] overflow-hidden px-3 py-3 font-mono-code text-[12px] leading-[1.7] sm:h-[272px] lg:h-[388px] lg:text-[12.5px]"
          >
            {(view === "patch" ? PATCH_LINES : ORIGINAL_LINES).map((line, i) => {
              const diagnostic = view === "original" && hazardsKnown ? DIAGNOSTICS.get(i) : undefined;
              return (
                <React.Fragment key={`${view}-${i}`}>
                  <div
                    className={cn(
                      "flex gap-3 rounded-sm px-1.5",
                      diagnostic && "bg-bad-solid/[0.09]",
                      view === "patch" && "feed-in"
                    )}
                    style={view === "patch" ? { animationDelay: `${i * 28}ms` } : undefined}
                  >
                    <span className="w-4 shrink-0 select-none text-right text-fg-faint">{i + 1}</span>
                    <span className="min-w-0 whitespace-pre-wrap break-words">{highlightLine(line)}</span>
                  </div>
                  {diagnostic && (
                    <div className="feed-in flex gap-3 px-1.5 text-[11px] text-bad">
                      <span className="w-4 shrink-0" />
                      <span className="min-w-0 truncate">
                        ↳ {diagnostic.lockMode} · {diagnostic.rule}
                      </span>
                    </div>
                  )}
                </React.Fragment>
              );
            })}
          </div>
        </div>

        {/* Run pane */}
        <div className="flex min-w-0 flex-col">
          {/* Stage progress */}
          <div className="border-b border-line px-4 py-3.5">
            <ol aria-hidden="true" className="hidden grid-cols-7 gap-1.5 sm:grid">
              {STEPS.map((step, i) => {
                const state = done || i < activeStep ? "done" : i === activeStep ? "active" : "todo";
                return (
                  <li key={step.stage} className="min-w-0">
                    <span
                      className={cn(
                        "block h-0.5 rounded-full transition-colors duration-300",
                        state === "done" ? "bg-fg-muted" : state === "active" ? "bg-accent" : "bg-line-strong"
                      )}
                    />
                    <span
                      className={cn(
                        "mt-2 block truncate text-xs transition-colors duration-300",
                        state === "todo" ? "text-fg-faint" : state === "active" ? "text-fg" : "text-fg-muted"
                      )}
                    >
                      {step.label}
                    </span>
                  </li>
                );
              })}
            </ol>
            <div aria-hidden="true" className="sm:hidden">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-fg">{statusLabel}</span>
                <span className="font-mono-code text-fg-subtle">
                  {done ? STEPS.length : Math.max(0, activeStep + 1)}/{STEPS.length}
                </span>
              </div>
              <div className="mt-2 h-0.5 overflow-hidden rounded-full bg-line-strong">
                <div
                  className="h-full rounded-full bg-accent transition-[width] duration-300"
                  style={{ width: `${(cursor / TOTAL) * 100}%` }}
                />
              </div>
            </div>
          </div>

          {/* Tool trace */}
          <div aria-hidden="true" className="flex flex-1 flex-col border-b border-line px-4 py-3.5">
            <div className="flex items-center justify-between text-xs text-fg-subtle">
              <span>Tool trace</span>
              <span className="font-mono-code">
                {cursor}/{TOTAL} events
              </span>
            </div>
            <ul className="mt-2.5 flex h-[138px] flex-col justify-end gap-1 overflow-hidden [mask-image:linear-gradient(to_bottom,transparent,black_1.5rem)] lg:h-auto lg:min-h-0 lg:flex-[1_1_0px]">
              {feed.length === 0 && (
                <li className="pb-1 text-[13px] text-fg-faint">Waiting for a sandbox…</li>
              )}
              {feed.map((event) => (
                <li key={event.id} className="feed-in flex h-[23px] shrink-0 items-center gap-2.5 text-[12.5px]">
                  {event.status === "rejected" ? (
                    <X className="h-3.5 w-3.5 shrink-0 text-bad" />
                  ) : event.status === "ok" ? (
                    <Check className="h-3.5 w-3.5 shrink-0 text-ok" />
                  ) : (
                    <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                      <span className="h-1 w-1 rounded-full bg-fg-faint" />
                    </span>
                  )}
                  <span className="hidden w-[7.5rem] shrink-0 truncate font-mono-code text-[11.5px] text-fg-subtle md:inline">
                    {event.tool ?? event.agent.split(" · ")[0]}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-fg-muted">{event.message}</span>
                  <span className="w-16 shrink-0 whitespace-nowrap text-right font-mono-code text-[11.5px] text-fg-subtle">
                    {event.durationMs !== undefined
                      ? event.durationMs >= 1000
                        ? `${(event.durationMs / 1000).toFixed(1)} s`
                        : `${event.durationMs} ms`
                      : ""}
                  </span>
                </li>
              ))}
            </ul>
          </div>

          {/* Gates */}
          <ul aria-hidden="true" className="grid grid-cols-1 divide-y divide-line sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            {GATES.map((gate, i) => {
              const passed = cursor > gate.at;
              const checking = !passed && cursor > VERIFY_AT;
              return (
                <li key={gate.id} className="min-w-0 px-4 py-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs text-fg-subtle">
                      <span className="mr-1.5 font-mono-code">0{i + 1}</span>
                      {gate.name}
                    </span>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1 text-xs font-medium transition-colors duration-300",
                        passed ? "text-ok" : checking ? "text-accent" : "text-fg-faint"
                      )}
                    >
                      {passed && <Check className="h-3 w-3" />}
                      {passed ? "Pass" : checking ? "Checking" : "Waiting"}
                    </span>
                  </div>
                  <p
                    className={cn(
                      "mt-1.5 truncate text-[13px] transition-colors duration-300",
                      passed ? "text-fg" : "text-fg-faint"
                    )}
                  >
                    {passed ? gate.result : "—"}
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      </div>

      {/* Status bar */}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line bg-sunken px-4 py-3">
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-fg-muted">
          <span className={cn("font-medium", done ? "text-ok" : "text-fg")}>{statusLabel}</span>
          <span className="text-fg-subtle">
            · {formatNum(REPORT.rowsSeeded)} rows ·{" "}
            {done
              ? `${fmtMs(SUMMARY.beforeReadMs)} → ${fmtMs(SUMMARY.afterReadMs)} ms · ${REPORT.iterations} iteration${REPORT.iterations === 1 ? "" : "s"}${ENGINE_NOTE ? ` · ${ENGINE_NOTE}` : ""}`
              : `up to ${REPORT.maxIterations} iterations`}
          </span>
        </p>
        <Link
          href={`/reports/${REPORT.id}`}
          className="group inline-flex items-center gap-1.5 rounded text-[13px] font-medium text-fg"
        >
          <span className="link-quiet">Open the full report</span>
          <ArrowRight
            className="h-3.5 w-3.5 text-fg-subtle transition-transform duration-200 group-hover:translate-x-0.5"
            aria-hidden="true"
          />
        </Link>
      </div>
    </div>
  );
}
