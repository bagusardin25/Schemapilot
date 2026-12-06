import React from "react";
import { ArrowRight, Check, X } from "lucide-react";
import type { AuditReport, GateId, IterationRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

const GATE_LABELS: Record<GateId, string> = {
  lock_safety: "Gate 1 · Lock safety & rollback",
  semantic_equivalence: "Gate 2 · Semantic equivalence",
  workload_benchmark: "Gate 3 · Workload benchmark",
};

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

function Verdict({ passed }: { passed: boolean }) {
  const Icon = passed ? Check : X;
  return (
    <span className={cn("badge tinted", passed ? "tone-ok" : "tone-bad")}>
      <Icon className="h-3 w-3" aria-hidden="true" />
      {passed ? "Passed" : "Rejected"}
    </span>
  );
}

function Iteration({ it, last }: { it: IterationRecord; last: boolean }) {
  const failed = it.gates.filter((g) => !g.passed);
  return (
    <li className="relative pl-7">
      {/* Rail: a dot per iteration, joined until the last one. */}
      <span
        aria-hidden="true"
        className={cn("absolute left-[5px] top-1.5 h-2.5 w-2.5 rounded-full", it.passed ? "bg-ok-solid" : "bg-bad-solid")}
      />
      {!last && <span aria-hidden="true" className="absolute bottom-[-18px] left-[9.5px] top-5 w-px bg-line" />}

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <h4 className="text-[13px] font-medium text-fg">Iteration {it.iteration}</h4>
        <Verdict passed={it.passed} />
        <span className="font-mono-code text-[11px] text-fg-subtle">
          {it.author === "llm" ? it.model : "deterministic engine"} · {seconds(it.durationMs)}
        </span>
      </div>
      <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">{it.strategy}</p>

      <ul className="mt-2.5 space-y-1.5">
        {it.gates.map((g) => (
          <li key={g.gate} className="flex items-start gap-2 text-xs leading-relaxed">
            {g.passed ? (
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ok" aria-hidden="true" />
            ) : (
              <X className="mt-0.5 h-3.5 w-3.5 shrink-0 text-bad" aria-hidden="true" />
            )}
            <span className="min-w-0">
              <span className={cn("font-medium", g.passed ? "text-fg" : "text-bad")}>{GATE_LABELS[g.gate]}</span>
              {g.reason ? <span className="wrap-anywhere text-fg-muted"> — {g.reason}</span> : null}
            </span>
          </li>
        ))}
      </ul>

      {!it.passed && !last && failed.length > 0 && (
        <p className="mt-2.5 flex items-start gap-1.5 text-xs leading-relaxed text-fg-subtle">
          <ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>These measurements went back to the optimizer as the brief for iteration {it.iteration + 1}.</span>
        </p>
      )}
    </li>
  );
}

/**
 * What the closed loop did, read from the report: every iteration with its gate verdicts, the
 * query rewrites next to the SQL as written, and the migration indexes the patch left out
 * (each with its reason, which says whether another index stands in).
 * Renders nothing for a single clean pass with no rewrites and no dropped indexes.
 */
export function LoopEvidence({ report, className }: { report: AuditReport; className?: string }) {
  const history = report.iterationHistory ?? [];
  const rewrites = (report.optimizedQueries ?? []).filter((q) => q.optimizedSql.replace(/\s+/g, " ").trim() !== q.originalSql.replace(/\s+/g, " ").trim());
  const dropped = report.droppedIndexes ?? [];
  const showLoop = history.length > 1 || history.some((h) => !h.passed);
  if (!showLoop && !rewrites.length && !dropped.length) return null;

  const rejected = history.filter((h) => !h.passed).length;
  const final = history[history.length - 1];

  return (
    <div className={cn("space-y-6", className)}>
      {showLoop && (
        <section aria-labelledby="loop-heading">
          <h3 id="loop-heading" className="text-sm font-medium text-fg">
            Self-correction loop
          </h3>
          <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">
            {final?.passed
              ? `${rejected} patch${rejected === 1 ? " was" : "es were"} rejected by the gates before iteration ${final.iteration} passed all three.`
              : `No patch passed all three gates in ${history.length} iteration${history.length === 1 ? "" : "s"}; the best attempt is reported.`}
          </p>
          <ol className="mt-4 space-y-[18px]">
            {history.map((it, i) => (
              <Iteration key={it.iteration} it={it} last={i === history.length - 1} />
            ))}
          </ol>
        </section>
      )}

      {rewrites.length > 0 && (
        <section aria-labelledby="rewrites-heading">
          <h3 id="rewrites-heading" className="text-sm font-medium text-fg">
            Query rewrites
          </h3>
          <p className="mt-1 text-[13px] leading-relaxed text-fg-muted">
            Ship these with the application. Gate 2 compared their result sets with the queries as written.
          </p>
          <ul className="mt-3 space-y-3">
            {rewrites.map((q) => (
              <li key={q.queryId} className="overflow-hidden rounded-lg border border-line bg-surface">
                <div className="border-b border-line bg-sunken px-3.5 py-2 text-xs">
                  <span className="font-mono-code font-medium text-fg">{q.queryId}</span>
                  <span className="text-fg-subtle"> · {q.label}</span>
                </div>
                <div className="grid gap-px bg-line md:grid-cols-2">
                  {[
                    { title: "As written", sql: q.originalSql },
                    { title: "Rewritten", sql: q.optimizedSql },
                  ].map((side) => (
                    <div key={side.title} className="min-w-0 bg-surface p-3.5">
                      <div className="text-[11px] font-medium text-fg-subtle">{side.title}</div>
                      <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-words font-mono-code text-xs leading-relaxed text-fg">{side.sql.trim()}</pre>
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {dropped.length > 0 && (
        <section aria-labelledby="dropped-heading">
          <h3 id="dropped-heading" className="text-sm font-medium text-fg">
            Migration indexes the patch does not create
          </h3>
          <ul className="mt-3 space-y-2">
            {dropped.map((d) => (
              <li key={d.name} className="rounded-lg border border-line bg-surface p-3.5 text-xs leading-relaxed">
                <span className="font-mono-code font-medium text-fg">{d.name}</span>
                <span className="wrap-anywhere text-fg-muted"> — {d.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
