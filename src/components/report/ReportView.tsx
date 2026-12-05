import type { ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, Info, ShieldAlert, X } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AuditReport, GateId } from "@/lib/types";
import { formatNum } from "@/lib/utils";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { StatTile } from "@/components/ui/StatTile";
import { CopyLinkButton } from "@/components/ui/CopyLinkButton";
import { ExplainTreeDiff } from "@/components/playground/ExplainTreeDiff";
import { EquivalenceTable } from "@/components/playground/EquivalenceTable";

export type ReportSource = "audit" | "showcase" | "local";

const GATE_NAME: Record<GateId, string> = {
  lock_safety: "Lock and rollback",
  semantic_equivalence: "SHA-256 equivalence",
  workload_benchmark: "Read and write benchmark",
};

const signed = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n)}%`;

function SectionHeading({ id, index, children }: { id: string; index: string; children: ReactNode }) {
  return (
    <h2 id={id} className="flex items-baseline gap-3 border-b border-line pb-4">
      <span className="font-mono-code text-xs text-fg-subtle">{index}</span>
      <span className="display-serif text-[1.625rem] leading-tight sm:text-[1.875rem]">{children}</span>
    </h2>
  );
}

/**
 * The proof report body. Shared by the server-rendered permalink (reports from the server's
 * store or the recorded showcase) and its client fallback (reports saved in this browser).
 */
export function ReportView({ report, source }: { report: AuditReport; source: ReportSource }) {
  const partial = report.status === "partial";
  const gatesPassed = report.gates ? report.gates.filter((g) => g.passed).length : partial ? 0 : 3;
  const remaining = report.remainingHazards ?? (partial ? undefined : 0);
  const budget = report.writeBudgetPct;
  const lockGate = report.gates?.find((g) => g.gate === "lock_safety");
  const lockSafe = lockGate ? lockGate.passed : !partial;
  const rerunHref =
    source !== "showcase" && !PRESET_SCENARIOS.some((p) => p.id === report.presetId)
      ? `/playground?report=${encodeURIComponent(report.id)}&autorun=1`
      : `/playground?preset=${report.presetId}&autorun=1`;
  const engine =
    report.mode === "deterministic"
      ? "Deterministic engine, no LLM"
      : report.mode === "hybrid"
        ? `${report.primaryModel} with deterministic fallback`
        : report.primaryModel;
  const iterations = partial
    ? `Best of ${report.iterations} of ${report.maxIterations} iterations`
    : report.iterations > 1
      ? `Self-corrected in ${report.iterations} of ${report.maxIterations} iterations`
      : `Passed in iteration 1 of ${report.maxIterations}`;

  return (
    <div className="relative pb-8 pt-8 sm:pt-10">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href="/playground"
            className="inline-flex min-h-10 items-center gap-1.5 rounded text-[13px] font-medium text-fg-muted transition-colors hover:text-fg"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Playground</span>
          </Link>

          <div className="flex flex-wrap items-center gap-2.5">
            <CopyLinkButton label="Copy report link" />
            <Link
              href={rerunHref}
              className="primary-cta group inline-flex min-h-10 items-center gap-2 px-4 py-2 text-[13px]"
            >
              <span>Re-run in the sandbox</span>
              <ArrowRight
                className="h-3.5 w-3.5 transition-transform duration-200 group-hover:translate-x-0.5"
                aria-hidden="true"
              />
            </Link>
          </div>
        </div>

        {source === "local" && (
          <p className="mt-5 flex items-start gap-2.5 rounded-lg border border-line bg-surface-2 px-4 py-3 text-sm text-fg-muted">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
            <span>
              This report was saved in this browser when you ran the audit. The link opens it only
              here; others can re-run the same inputs from the playground.
            </span>
          </p>
        )}

        {/* Verdict */}
        <header className="mt-8 border-b border-line pb-10 sm:mt-10">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {partial ? (
              <span className="badge tinted tone-amber">
                <ShieldAlert className="h-3.5 w-3.5" aria-hidden="true" />
                Partial proof · {gatesPassed} of 3 gates passed in the best iteration
              </span>
            ) : (
              <span className="badge tinted tone-ok">
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                Verified · all 3 deterministic gates passed
              </span>
            )}
            <span className="font-mono-code text-xs text-fg-subtle">
              {report.id}
              {source === "showcase" && " · recorded preset run"}
              {source === "local" && " · saved in this browser"}
            </span>
          </div>

          <h1 className="display-serif mt-5 text-[clamp(2.1rem,4.4vw,3.5rem)] leading-[1.05] tracking-[-0.025em]">
            {report.title}
          </h1>

          {report.executiveSummary && (
            <p className="mt-5 max-w-3xl text-base leading-relaxed text-fg-muted">{report.executiveSummary}</p>
          )}

          <ul className="mt-6 flex flex-wrap gap-x-5 gap-y-1.5 text-[13px] text-fg-subtle">
            <li>
              <span className="font-mono-code text-fg-muted">{formatNum(report.rowsSeeded)}</span> seeded rows
            </li>
            <li>{iterations}</li>
            <li>{engine}</li>
            <li>
              <span className="font-mono-code text-fg-muted">{(report.totalDurationMs / 1000).toFixed(2)} s</span>{" "}
              total
            </li>
          </ul>

          {/* Headline figures */}
          <dl className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              size="lg"
              tone="ok"
              label="Read speedup"
              value={`${report.summary.speedupMultiplier}×`}
              note={`${report.summary.beforeReadMs} ms → ${report.summary.afterReadMs} ms`}
            />
            <StatTile
              size="lg"
              tone="neutral"
              label="Buffers touched"
              value={`−${report.summary.bufferReductionPct}%`}
              note="Shared buffer blocks"
            />
            <StatTile
              size="lg"
              tone="amber"
              label="Write overhead"
              value={signed(report.summary.writeOverheadPct)}
              note={
                budget === undefined
                  ? "Per-row write cost"
                  : report.summary.writeOverheadPct <= budget
                    ? `Within the ${budget}% budget`
                    : `Over the ${budget}% budget`
              }
              noteOk={budget === undefined || report.summary.writeOverheadPct <= budget}
            />
            <StatTile
              size="lg"
              tone={remaining === 0 ? "neutral" : "bad"}
              label="Blocking locks"
              value={`${report.summary.locksEliminated} → ${remaining ?? "?"}`}
              note={remaining === 0 ? "Rollback verified" : "Blocking hazards remain"}
              noteOk={remaining === 0}
            />
          </dl>

          {/* Gate verdicts */}
          {report.gates && report.gates.length > 0 && (
            <ul className="mt-3 grid grid-cols-1 divide-y divide-line rounded-lg border border-line bg-surface md:grid-cols-3 md:divide-x md:divide-y-0">
              {report.gates.map((g, i) => (
                <li key={g.gate} className="min-w-0 p-4">
                  <div className="flex items-center justify-between gap-3">
                    <p className="truncate text-[13px] font-medium text-fg">
                      <span className="mr-1.5 font-mono-code text-[11px] font-normal text-fg-subtle">G{i + 1}</span>
                      {GATE_NAME[g.gate as GateId]}
                    </p>
                    <span className={`badge tinted shrink-0 ${g.passed ? "tone-ok" : "tone-bad"}`}>
                      {g.passed ? (
                        <Check className="h-3 w-3" aria-hidden="true" />
                      ) : (
                        <X className="h-3 w-3" aria-hidden="true" />
                      )}
                      {g.passed ? "Pass" : "Rejected"}
                    </span>
                  </div>
                  {g.reason && <p className="mt-2 text-[13px] leading-relaxed text-fg-muted">{g.reason}</p>}
                </li>
              ))}
            </ul>
          )}
        </header>

        {/* Plans and latency */}
        <section aria-labelledby="report-explain" className="mt-14">
          <SectionHeading id="report-explain" index="01">
            Execution plans and workload latency
          </SectionHeading>
          <div className="mt-6">
            <ExplainTreeDiff
              beforeTree={report.beforeExplainTree}
              afterTree={report.afterExplainTree}
              queryProofs={report.queryProofs}
            />
          </div>
        </section>

        {/* SQL artifacts */}
        <section aria-labelledby="report-sql" className="mt-14">
          <SectionHeading id="report-sql" index="02">
            Zero-downtime patch and rollback
          </SectionHeading>
          <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SqlCodeBlock
              title="Before · migration as written"
              badge={report.lockHazards.length ? "Blocking locks" : "No blocking locks"}
              badgeTone={report.lockHazards.length ? "danger" : "emerald"}
              code={report.beforeMigrationSql}
            />
            <SqlCodeBlock
              title="After · phase 1, expand"
              badge={lockSafe ? "Verified safe" : "Not verified"}
              badgeTone={lockSafe ? "emerald" : "danger"}
              code={report.expandMigrationSql}
            />
            <SqlCodeBlock
              title="After · phase 2, validate and contract"
              badge="Non-blocking"
              code={report.contractMigrationSql}
            />
            <SqlCodeBlock
              title="Rollback · replayed in the sandbox"
              badge={lockSafe ? "Rollback verified" : "Rollback unverified"}
              badgeTone={lockSafe ? "emerald" : "danger"}
              code={report.rollbackSql}
            />
          </div>
        </section>

        {/* SHA-256 receipts */}
        <section aria-labelledby="report-receipt" className="mt-14">
          <SectionHeading id="report-receipt" index="03">
            Result-set equivalence receipt
          </SectionHeading>
          <div className="mt-6">
            <EquivalenceTable queryProofs={report.queryProofs} showLatency />
          </div>
        </section>
      </div>
    </div>
  );
}
