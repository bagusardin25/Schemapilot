import React from "react";
import { CheckCircle2, XCircle } from "lucide-react";
import type { QueryEquivalence } from "@/lib/types";

/** READ: identical canonical rowsets. WRITE: same outcome and affected-row count before and after. */
function MatchBadge({ query }: { query: QueryEquivalence }) {
  const write = query.type === "WRITE";
  const label = query.matched ? (write ? "COMPATIBLE" : "EXACT MATCH") : write ? "INCOMPATIBLE" : "MISMATCH";
  const Icon = query.matched ? CheckCircle2 : XCircle;
  return (
    <span
      className={`${query.matched ? "tone-ok" : "tone-bad"} tone-text inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-bold [background:color-mix(in_oklab,var(--tone)_20%,transparent)]`}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {label}
    </span>
  );
}

function Note({ query }: { query: QueryEquivalence }) {
  if (!query.note) return null;
  return <div className="wrap-anywhere mt-1 text-[11px] text-fg-subtle">{query.note}</div>;
}

function Latency({ query }: { query: QueryEquivalence }) {
  return (
    <>
      {query.beforeMs}ms -&gt; <span className="font-bold text-ok">{query.afterMs}ms</span>
    </>
  );
}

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
          <li
            key={q.queryId}
            className="rounded-xl border border-line bg-surface-2 p-3.5 font-mono-code text-xs"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-bold text-fg">{q.queryId}</div>
                <div className="wrap-anywhere text-[11px] text-fg-subtle">{q.label}</div>
              </div>
              <MatchBadge query={q} />
            </div>
            <Note query={q} />
            <dl className="mt-3 space-y-1.5 border-t border-line pt-3">
              {showLatency && (
                <div className="flex justify-between gap-3">
                  <dt className="text-fg-subtle">Latency</dt>
                  <dd className="text-fg">
                    <Latency query={q} />
                  </dd>
                </div>
              )}
              <div className="flex justify-between gap-3">
                <dt className="text-fg-subtle">Rows (before / after)</dt>
                <dd className="text-fg">
                  {q.beforeRows} / {q.afterRows}
                </dd>
              </div>
              <div>
                <dt className="text-fg-subtle">Canonical SHA-256 digest</dt>
                <dd className="wrap-anywhere mt-0.5 text-violet">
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
        className="hidden overflow-x-auto rounded-xl border border-line bg-surface sm:block"
      >
        <table className="w-full min-w-[640px] text-left font-mono-code text-xs">
          <thead className="border-b border-line bg-surface-2 text-[11px] uppercase text-fg-subtle">
            <tr>
              <th scope="col" className="px-3.5 py-2.5 font-semibold">
                Query
              </th>
              {showLatency && (
                <th scope="col" className="px-3.5 py-2.5 font-semibold">
                  Before / After Latency
                </th>
              )}
              <th scope="col" className="px-3.5 py-2.5 font-semibold">
                Rows (Before / After)
              </th>
              <th scope="col" className="px-3.5 py-2.5 font-semibold">
                Canonical SHA-256 Digest
              </th>
              <th scope="col" className="px-3.5 py-2.5 font-semibold">
                Verdict
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {queryProofs.map((q) => (
              <tr key={q.queryId} className="hover:bg-fg/[0.03]">
                <th scope="row" className="px-3.5 py-3 font-normal">
                  <div className="font-bold text-fg">{q.queryId}</div>
                  <div className="text-[11px] text-fg-subtle">{q.label}</div>
                </th>
                {showLatency && (
                  <td className="whitespace-nowrap px-3.5 py-3 text-fg">
                    <Latency query={q} />
                  </td>
                )}
                <td className="px-3.5 py-3 text-fg">
                  {q.beforeRows} / {q.afterRows}
                </td>
                <td className="wrap-anywhere px-3.5 py-3 text-violet">
                  {q.beforeHash}
                  {!q.matched && q.afterHash !== q.beforeHash && <span className="block text-bad">after: {q.afterHash}</span>}
                </td>
                <td className="px-3.5 py-3">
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
