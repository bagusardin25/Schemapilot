import type { ReactNode } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, ArrowRight, Check, Info, ShieldAlert, X } from "lucide-react";
import { PRESET_SCENARIOS } from "@/lib/presets";
import type { AuditReport, GateId } from "@/lib/types";
import { formatNum } from "@/lib/utils";
import { SqlCodeBlock } from "@/components/ui/SqlCodeBlock";
import { StatTile } from "@/components/ui/StatTile";
import { CopyLinkButton } from "@/components/ui/CopyLinkButton";
import { ExplainTreeDiff } from "@/components/playground/ExplainTreeDiff";
import { EquivalenceTable } from "@/components/playground/EquivalenceTable";
import { CopyPrCommentButton } from "./CopyPrCommentButton";
import { DownloadSqlButton } from "./DownloadSqlButton";
import { contractPhaseLabel, expandPhaseLabel } from "./patch-sql";
import { bufferHeadline, readHeadline, writeHeadline } from "./headline";
import { LoopEvidence } from "./LoopEvidence";

/**
 * Where the report came from: the server's persistent store ("audit"), a server store that only
 * lives in memory ("memory"), a recorded preset run ("showcase") or this browser ("local").
 */
export type ReportSource = "audit" | "memory" | "showcase" | "local";

const GATE_NAME: Record<GateId, string> = {
  lock_safety: "Lock and rollback",
  semantic_equivalence: "SHA-256 equivalence",
  workload_benchmark: "Read and write benchmark",
};

const squash = (sql: string) => sql.replace(/\s+/g, " ").trim();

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
  const readFigure = readHeadline(report);
  const bufferFigure = bufferHeadline(report);
  const writeFigure = writeHeadline(report);
  const hasWorkload = report.queryProofs.length > 0;
  const history = report.iterationHistory ?? [];
  const rewrites = (report.optimizedQueries ?? []).some((q) => squash(q.optimizedSql) !== squash(q.originalSql));
  // Mirrors LoopEvidence, which renders nothing for a single clean pass with nothing to show.
  const hasLoop = history.length > 1 || history.some((h) => !h.passed) || rewrites || (report.droppedIndexes ?? []).length > 0;
  const section = (() => {
    let n = 0;
    return () => String(++n).padStart(2, "0");
  })();
  const lockGate = report.gates?.find((g) => g.gate === "lock_safety");
  const lockSafe = lockGate ? lockGate.passed : !partial;
  // Not persisted by the server: the URL cannot be handed to someone else.
  const ephemeral = source === "local" || source === "memory";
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
            {!ephemeral && <CopyLinkButton label="Copy report link" />}
            {report.prReviewMarkdown && <CopyPrCommentButton markdown={report.prReviewMarkdown} />}
            <DownloadSqlButton report={report} />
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

        {ephemeral && (
          <p className="mt-5 flex items-start gap-2.5 rounded-lg border border-line bg-surface-2 px-4 py-3 text-sm text-fg-muted">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
            <span>
              {source === "local"
                ? "This report was saved in this browser when you ran the audit. The link opens it only here."
                : "This server keeps reports in memory only. The link works while this instance is running and, after that, only in the browser that ran the audit."}{" "}
              To share the result, copy the PR comment.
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
              {source === "memory" && " · in server memory only"}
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
            {report.totalTokens > 0 && (
              <li>
                <span className="font-mono-code text-fg-muted">{formatNum(report.totalTokens)}</span> tokens
              </li>
            )}
            <li>
              <span className="font-mono-code text-fg-muted">{(report.totalDurationMs / 1000).toFixed(2)} s</span>{" "}
              total
            </li>
          </ul>

          {/* Headline figures */}
          <dl className="mt-8 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatTile
              size="lg"
              tone={readFigure.measured ? "ok" : "neutral"}
              label={readFigure.label}
              value={readFigure.value}
              note={readFigure.note}
            />
            <StatTile size="lg" tone="neutral" label={bufferFigure.label} value={bufferFigure.value} note={bufferFigure.note} />
            <StatTile
              size="lg"
              tone={writeFigure.measured ? "amber" : "neutral"}
              label={writeFigure.label}
              value={writeFigure.value}
              note={writeFigure.note}
              noteOk={writeFigure.ok}
            />
            <StatTile
              size="lg"
              tone={lockSafe && remaining === 0 ? "neutral" : "bad"}
              label="Blocking locks"
              value={`${remaining !== undefined ? report.summary.locksEliminated + remaining : report.summary.locksEliminated} → ${remaining ?? "?"}`}
              note={lockSafe ? "Rollback verified" : remaining === 0 ? "Gate 1 rejected" : "Blocking hazards remain"}
              noteOk={lockSafe && remaining === 0}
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

        {/* What the closed loop did */}
        {hasLoop && (
          <section aria-labelledby="report-loop" className="mt-14">
            <SectionHeading id="report-loop" index={section()}>
              How the loop reached this patch
            </SectionHeading>
            <LoopEvidence report={report} className="mt-6" />
          </section>
        )}

        {/* Plans and latency */}
        {hasWorkload && (
          <section aria-labelledby="report-explain" className="mt-14">
            <SectionHeading id="report-explain" index={section()}>
              Execution plans and workload latency
            </SectionHeading>
            <div className="mt-6">
              <ExplainTreeDiff
                beforeTree={report.beforeExplainTree}
                afterTree={report.afterExplainTree}
                queryProofs={report.queryProofs}
                targetQueryId={report.targetQueryId}
              />
            </div>
          </section>
        )}

        {/* SQL artifacts */}
        <section aria-labelledby="report-sql" className="mt-14">
          <SectionHeading id="report-sql" index={section()}>
            Zero-downtime patch and rollback
          </SectionHeading>
          {report.lockHazards.length > 0 && (
            <ul className="mt-6 space-y-2">
              {report.lockHazards.map((hazard) => (
                <li key={hazard.id} className="tone-bad rounded-lg border border-line bg-surface p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="tone-text inline-flex items-center gap-1.5 font-mono-code text-xs font-medium">
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                      {hazard.lockMode} lock{hazard.rule ? ` · ${hazard.rule}` : ""}
                    </span>
                    <span className="badge tinted capitalize">{hazard.severity}</span>
                  </div>
                  <p className="wrap-anywhere mt-1.5 font-mono-code text-xs text-fg">{hazard.statement}</p>
                  <p className="mt-1.5 text-xs leading-relaxed text-fg-muted">{hazard.impact}</p>
                  {hazard.evidence && (
                    <p className="mt-1.5 font-mono-code text-[11px] leading-relaxed text-fg-subtle">Evidence: {hazard.evidence}</p>
                  )}
                  <p className="mt-1.5 text-xs leading-relaxed text-ok">Fix: {hazard.remediation}</p>
                </li>
              ))}
            </ul>
          )}
          <div className="mt-6 grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SqlCodeBlock
              title="Before · migration as written"
              badge={report.lockHazards.length ? "Blocking locks" : "No blocking locks"}
              badgeTone={report.lockHazards.length ? "danger" : "emerald"}
              code={report.beforeMigrationSql}
            />
            <SqlCodeBlock
              title={`After · ${expandPhaseLabel(report.expandMigrationSql)}`}
              badge={lockSafe ? "Verified safe" : "Not verified"}
              badgeTone={lockSafe ? "emerald" : "danger"}
              code={report.expandMigrationSql}
            />
            <SqlCodeBlock
              title={`After · ${contractPhaseLabel(report.contractMigrationSql)}`}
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
        {hasWorkload && (
          <section aria-labelledby="report-receipt" className="mt-14">
            <SectionHeading id="report-receipt" index={section()}>
              Result-set equivalence receipt
            </SectionHeading>
            <div className="mt-6">
              <EquivalenceTable queryProofs={report.queryProofs} showLatency />
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
