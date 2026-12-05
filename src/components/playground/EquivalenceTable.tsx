import React from "react";
import { AlertTriangle, Check, X } from "lucide-react";
import type { QueryEquivalence } from "@/lib/types";

/** READ: identical canonical rowsets. WRITE: same outcome and affected-row count before and after. */
function MatchBadge({ query }: { query: QueryEquivalence }) {
  const write = query.type === "WRITE";
  // A READ that fails on the migration as written and on the patch alike is consistent, but it
  // is a query the migration breaks, not two matching result sets.
  if (!write && query.matched && query.beforeHash === "error") {
    return (
      <span className="badge tinted tone-amber">
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        Broken by the migration
      </span>
    );
  }
  const label = query.matched ? (write ? "Compatible" : "Exact match") : write ? "Incompatible" : "Mismatch";
  const Icon = query.matched ? Check : X;
  return (
    <span className={`badge tinted ${query.matched ? "tone-ok" : "tone-bad"}`}>
      <Icon className="h-3 w-3" aria-hidden="true" />
      {label}
    </span>
  );
}

function Note({ query }: { query: QueryEquivalence }) {
  if (!query.note) return null;
  return <div className="wrap-anywhere mt-1.5 text-xs text-fg-subtle">{query.note}</div>;
}

function Latency({ query }: { query: QueryEquivalence }) {
  return (
    <>
      <span className="text-fg-muted">{query.beforeMs} ms →</span> {query.afterMs} ms
    </>
  );
}

const TH = "px-4 py-2.5 text-xs font-medium text-fg-subtle";

/**
 * SHA-256 result-set receipts.
 * A real table from `sm` up; stacked cards on phones, where five columns cannot fit.
 */
export function EquivalenceTable({
  queryProofs,
  showLatency = false,
}: {
  queryProofs: QueryEquivalence[];
  showLatency?: boolean;
}) {
  return (
    <>
      {/* Phones: one card per query */}
      <ul className="space-y-2.5 sm:hidden">
        {queryProofs.map((q) => (
          <li key={q.queryId} className="rounded-lg border border-line bg-surface p-3.5 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-mono-code font-medium text-fg">{q.queryId}</div>
                <div className="wrap-anywhere mt-0.5 text-fg-subtle">{q.label}</div>
              </div>
              <MatchBadge query={q} />
            </div>
            <Note query={q} />
            <dl className="mt-3 space-y-1.5 border-t border-line pt-3">
              {showLatency && (
                <div className="flex justify-between gap-3">
                  <dt className="text-fg-subtle">Latency</dt>
                  <dd className="font-mono-code text-fg">
                    <Latency query={q} />
                  </dd>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <dt className="text-fg-subtle">Rows, before / after</dt>
                <dd className="font-mono-code text-fg">
                  {q.beforeRows} / {q.afterRows}
                </dd>
              </div>
              <div>
                <dt className="text-fg-subtle">Canonical SHA-256 digest</dt>
                <dd className="wrap-anywhere mt-1 font-mono-code text-fg-muted">
                  {q.beforeHash}
                  {!q.matched && q.afterHash !== q.beforeHash && <span className="block text-bad">after: {q.afterHash}</span>}
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>

      {/* Tablet and up: full table */}
      <div
        role="region"
        aria-label="SHA-256 result-set equivalence receipts"
        tabIndex={0}
        className="hidden overflow-x-auto rounded-lg border border-line bg-surface sm:block"
      >
        <table className="w-full min-w-[640px] text-left text-[13px]">
          <thead className="border-b border-line bg-sunken">
            <tr>
              <th scope="col" className={TH}>
                Query
              </th>
              {showLatency && (
                <th scope="col" className={TH}>
                  Latency
                </th>
              )}
              <th scope="col" className={TH}>
                Rows, before / after
              </th>
              <th scope="col" className={TH}>
                Canonical SHA-256 digest
              </th>
              <th scope="col" className={TH}>
                Verdict
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {queryProofs.map((q) => (
              <tr key={q.queryId} className="align-top transition-colors hover:bg-fg/[0.025]">
                <th scope="row" className="px-4 py-3 font-normal">
                  <div className="font-mono-code text-xs font-medium text-fg">{q.queryId}</div>
                  <div className="mt-0.5 text-xs text-fg-subtle">{q.label}</div>
                </th>
                {showLatency && (
                  <td className="whitespace-nowrap px-4 py-3 font-mono-code text-xs text-fg">
                    <Latency query={q} />
                  </td>
                )}
                <td className="px-4 py-3 font-mono-code text-xs text-fg">
                  {q.beforeRows} / {q.afterRows}
                </td>
                <td className="wrap-anywhere px-4 py-3 font-mono-code text-xs leading-relaxed text-fg-muted">
                  {q.beforeHash}
                  {!q.matched && q.afterHash !== q.beforeHash && <span className="block text-bad">after: {q.afterHash}</span>}
                </td>
                <td className="px-4 py-3">
                  <MatchBadge query={q} />
                  <Note query={q} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
