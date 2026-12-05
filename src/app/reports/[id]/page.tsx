import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowLeft,
  ArrowUpRight,
  Database,
  Fingerprint,
  Info,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { PRESET_SCENARIOS, getReportById } from "@/lib/presets";
import type { AuditReport, GateId } from "@/lib/types";
import { GATE_LABELS } from "@/lib/audit-events";
import { reportStore } from "@/server/store";
import { formatNum } from "@/lib/utils";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { StatTile } from "@/components/ui/StatTile";
import { CopyLinkButton } from "@/components/ui/CopyLinkButton";
import { ExplainTreeDiff } from "@/components/playground/ExplainTreeDiff";
import { EquivalenceTable } from "@/components/playground/EquivalenceTable";

type ReportPageProps = {
  params: Promise<{ id: string }>;
};

const META_CHIP =
  "inline-flex items-center gap-1.5 rounded-lg border border-line bg-fg/[0.04] px-3 py-1.5";

/**
 * Audits saved by the backend (SQLite) first, then the presets' recorded showcase reports;
 * unknown ids fall back to the featured report with a notice.
 */
function loadReport(id: string): { report: AuditReport; source: "audit" | "showcase" | "fallback" } {
  const stored = /^[A-Za-z0-9_-]{6,64}$/.test(id) ? reportStore().get(id) : null;
  if (stored) return { report: stored, source: "audit" };
  const exact = PRESET_SCENARIOS.some((p) => p.report.id === id || p.id === id);
  return { report: getReportById(id), source: exact ? "showcase" : "fallback" };
}

const signed = (n: number) => `${n >= 0 ? "+" : ""}${n}%`;

export async function generateMetadata({ params }: ReportPageProps): Promise<Metadata> {
  const { id } = await params;
  const { report } = loadReport(id);
  const verdict = report.status === "partial" ? "Partial proof" : "Verified proof";

  return {
    title: `${report.title} — Proof Report`,
    description: `${verdict}: ${report.summary.speedupMultiplier}x read speedup, ${report.summary.locksEliminated} blocking lock hazard(s) found, SHA-256 result-set equivalence across ${formatNum(report.rowsSeeded)} rows.`,
  };
}

export default async function ReportPermalinkPage({ params }: ReportPageProps) {
  const { id } = await params;
  const { report, source } = loadReport(id);
  const exactMatch = source !== "fallback";
  const partial = report.status === "partial";
  const gatesPassed = report.gates ? report.gates.filter((g) => g.passed).length : partial ? 0 : 3;
  const remaining = report.remainingHazards ?? (partial ? undefined : 0);
  const budget = report.writeBudgetPct;
  const rerunHref =
    source === "audit" && !PRESET_SCENARIOS.some((p) => p.id === report.presetId)
      ? `/playground?report=${encodeURIComponent(report.id)}&autorun=1`
      : `/playground?preset=${report.presetId}&autorun=1`;
  const engine =
    report.mode === "deterministic"
      ? "Deterministic engine (no LLM)"
      : report.mode === "hybrid"
        ? `${report.primaryModel} + deterministic fallback`
        : `Model: ${report.primaryModel}`;

  return (
    <div className="relative py-12 sm:py-16">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Top Breadcrumb */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/playground"
            className="inline-flex min-h-10 items-center gap-1.5 rounded font-mono-code text-xs font-semibold text-fg-muted underline-offset-4 transition-colors hover:text-fg hover:underline"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back to Playground</span>
          </Link>

          <div className="flex flex-wrap items-center gap-2.5">
            <CopyLinkButton label="Copy report link" />
            <Link href={rerunHref} className="primary-cta inline-flex min-h-10 items-center gap-2 px-4 py-2 text-xs">
              <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Re-Run Live in Sandbox</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>
        </div>

        {!exactMatch && (
          <p className="tinted tone-amber mt-5 flex items-start gap-2.5 rounded-xl px-4 py-3 text-sm text-fg">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-amber" aria-hidden="true" />
            <span>
              No report is stored under{" "}
              <code className="wrap-anywhere font-mono-code font-semibold">{id}</code>. Showing the
              featured proof report instead.
            </span>
          </p>
        )}

        {/* Proof Receipt Banner */}
        <div
          className={
            partial
              ? "mt-6 rounded-3xl border border-amber/40 bg-surface bg-gradient-to-br from-amber/15 via-transparent to-transparent p-6 shadow-card sm:p-8"
              : "mt-6 rounded-3xl border border-ok-solid/40 bg-surface bg-gradient-to-br from-ok-solid/15 via-transparent to-transparent p-6 shadow-card sm:p-8"
          }
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            {partial ? (
              <span className="tinted tone-amber tone-text inline-flex items-center gap-2 rounded-full px-3 py-1 font-mono-code text-xs font-bold">
                <ShieldAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
                PARTIAL PROOF · {gatesPassed}/3 GATES PASSED IN THE BEST ITERATION
              </span>
            ) : (
              <span className="tinted tone-ok tone-text inline-flex items-center gap-2 rounded-full px-3 py-1 font-mono-code text-xs font-bold">
                <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
                VERIFIED PASS · ALL 3 DETERMINISTIC GATES PASSED
              </span>
            )}
            <span className="font-mono-code text-xs text-fg-subtle">
              Report ID: <strong className="text-fg">{report.id}</strong>
              {source === "showcase" && " · recorded preset run"}
            </span>
          </div>

          <h1 className="mt-4 font-display text-2xl font-bold text-fg sm:text-4xl">
            {report.title}
          </h1>

          {report.executiveSummary && (
            <p className="mt-3 max-w-4xl text-sm leading-relaxed text-fg-muted">{report.executiveSummary}</p>
          )}

          <ul className="mt-4 flex flex-wrap gap-2.5 font-mono-code text-xs text-fg-muted">
            <li className={META_CHIP}>
              <Database className="h-3.5 w-3.5 text-violet" aria-hidden="true" />
              {formatNum(report.rowsSeeded)} skewed rows
            </li>
            <li className={META_CHIP}>
              <RotateCcw className="h-3.5 w-3.5 text-amber" aria-hidden="true" />
              {partial
                ? `Best of ${report.iterations}/${report.maxIterations} iterations`
                : report.iterations > 1
                  ? `Self-corrected in ${report.iterations}/${report.maxIterations} iterations`
                  : `Passed in iteration 1/${report.maxIterations}`}
            </li>
            <li className={META_CHIP}>{engine}</li>
            <li className={META_CHIP}>
              Total Time: {(report.totalDurationMs / 1000).toFixed(2)}s
            </li>
          </ul>

          {/* KPI Grid */}
          <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatTile
              size="lg"
              tone="ok"
              label="Read Speedup"
              value={`${report.summary.speedupMultiplier}x`}
              note={`${report.summary.beforeReadMs}ms -> ${report.summary.afterReadMs}ms`}
            />
            <StatTile
              size="lg"
              tone="violet"
              label="Buffer Reduction"
              value={`-${report.summary.bufferReductionPct}%`}
              note="Shared buffer blocks"
            />
            <StatTile
              size="lg"
              tone="amber"
              label="Write Impact"
              value={signed(report.summary.writeOverheadPct)}
              note={
                budget === undefined
                  ? "Per-row write cost"
                  : report.summary.writeOverheadPct <= budget
                    ? `Within <= ${budget}% budget`
                    : `Over the ${budget}% budget`
              }
              noteOk={budget === undefined || report.summary.writeOverheadPct <= budget}
            />
            <StatTile
              size="lg"
              tone="neutral"
              label="Blocking Locks"
              value={`${report.summary.locksEliminated} -> ${remaining ?? "?"}`}
              note={remaining === 0 ? "Rollback Verified" : "Blocking hazards remain"}
              noteOk={remaining === 0}
            />
          </dl>

          {report.gates && report.gates.length > 0 && (
            <ul className="mt-5 grid grid-cols-1 gap-2 md:grid-cols-3">
              {report.gates.map((g) => (
                <li
                  key={g.gate}
                  className={`tinted ${g.passed ? "tone-ok" : "tone-bad"} rounded-xl p-3 text-xs leading-relaxed`}
                >
                  <p className="tone-text font-mono-code font-bold">
                    {g.passed ? "PASS" : "REJECTED"} · {GATE_LABELS[g.gate as GateId]}
                  </p>
                  {g.reason && <p className="mt-1 text-fg-muted">{g.reason}</p>}
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* EXPLAIN Tree & Workload Chart */}
        <section aria-labelledby="report-explain" className="mt-10">
          <h2 id="report-explain" className="mb-4 font-display text-xl font-bold text-fg">
            <span className="text-amber">01</span> · EXPLAIN (ANALYZE, BUFFERS) Proof &amp;
            Read/Write Tradeoff
          </h2>
          <ExplainTreeDiff
            beforeTree={report.beforeExplainTree}
            afterTree={report.afterExplainTree}
            queryProofs={report.queryProofs}
          />
        </section>

        {/* Zero-Downtime SQL Artifacts */}
        <section aria-labelledby="report-sql" className="mt-10 space-y-4">
          <h2 id="report-sql" className="font-display text-xl font-bold text-fg">
            <span className="text-amber">02</span> · Verified Zero-Downtime Expand-Contract &amp;
            Rollback SQL
          </h2>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SqlCodeBlock
              title="BEFORE (Unsafe PR Migration)"
              badge="BLOCKING LOCKS"
              badgeTone="danger"
              code={report.beforeMigrationSql}
            />
            <SqlCodeBlock
              title="AFTER Phase 1 (Expand — Safe)"
              badge="ZERO-DOWNTIME"
              badgeTone="emerald"
              code={report.expandMigrationSql}
            />
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SqlCodeBlock
              title="AFTER Phase 2 (Validate & Analyze)"
              badge="NON-BLOCKING"
              badgeTone="purple"
              code={report.contractMigrationSql}
            />
            <SqlCodeBlock
              title="Rollback Script (Tested in PGlite)"
              badge="LOSSLESS ROLLBACK"
              badgeTone="amber"
              code={report.rollbackSql}
            />
          </div>
        </section>

        {/* SHA-256 Equivalence Table */}
        <section aria-labelledby="report-receipt" className="mt-10">
          <h2
            id="report-receipt"
            className="mb-4 flex items-start gap-2 font-display text-xl font-bold text-fg"
          >
            <Fingerprint className="mt-1 h-5 w-5 shrink-0 text-violet" aria-hidden="true" />
            <span>
              <span className="text-amber">03</span> · Cryptographic Result-Set Equivalence Receipt
            </span>
          </h2>
          <EquivalenceTable queryProofs={report.queryProofs} showLatency />
        </section>
      </div>
    </div>
  );
}
