"use client";

import { Fragment, useState } from "react";
import { ArrowRight, ChevronDown } from "lucide-react";
import { CLASS_LABEL, OP_LABEL, cellOf, findingDomId, sortTables, type CheckReport, type TableReport } from "@/lib/checks";
import type { Op } from "@/server/access/types";
import { cn } from "@/lib/utils";
import { AccessCell } from "./AccessCell";

const OPS: Op[] = ["read", "change", "delete", "add"];
const SHOWN = 8;

/**
 * The answer in one picture: for every table, who besides the right people can read, change,
 * delete or add rows, before the fix and after it.
 */
export function AccessTable({ report }: { report: CheckReport }) {
  const [all, setAll] = useState(false);
  const tables = sortTables(report);
  const flagged = tables.filter((t) => report.findings.some((f) => f.table === t.table)).length;
  const limit = Math.max(SHOWN, flagged);
  const visible = all ? tables : tables.slice(0, limit);
  const hasFix = report.fixes.length > 0;

  return (
    <div>
      {/* Wide screens: one table, before and after side by side */}
      <div className="hidden overflow-x-auto rounded-xl border border-line bg-surface xl:block">
        <table className="w-full table-fixed border-collapse text-left">
          <caption className="sr-only">
            Who can read, change, delete and add rows in each table{hasFix ? ", before and after the fix" : ""}
          </caption>
          <thead>
            <tr className="border-b border-line">
              <th scope="col" rowSpan={2} className={cn("px-4 pb-3 pt-4 align-bottom text-xs font-medium text-fg-subtle", hasFix ? "w-[22%]" : "w-[32%]")}>
                Table
              </th>
              <th scope="colgroup" colSpan={4} className="border-l border-line px-3 pt-4 text-[13px] font-medium text-fg">
                {hasFix ? "Before" : "Today"}
              </th>
              {hasFix && (
                <th scope="colgroup" colSpan={4} className="border-l border-line bg-fg/[0.02] px-3 pt-4 text-[13px] font-medium text-fg">
                  After the fix
                </th>
              )}
            </tr>
            <tr className="border-b border-line">
              {(hasFix ? (["before", "after"] as const) : (["before"] as const)).flatMap((when) =>
                OPS.map((op, i) => (
                  <th key={`${when}-${op}`} scope="col" className={cn("px-3 pb-3 pt-1.5 text-xs font-normal text-fg-subtle", i === 0 && "border-l border-line", when === "after" && "bg-fg/[0.02]")}>
                    {OP_LABEL[op]}
                  </th>
                ))
              )}
            </tr>
          </thead>
          <tbody>
            {visible.map((t) => (
              <tr key={t.table} className="border-b border-line last:border-b-0">
                <th scope="row" className="px-4 py-3 align-top font-normal">
                  <TableName table={t} report={report} />
                </th>
                {OPS.map((op, i) => (
                  <td key={`b-${op}`} className={cn("px-3 py-3 align-top", i === 0 && "border-l border-line")}>
                    <AccessCell cell={cellOf(t, op, "before", report.findings)} />
                  </td>
                ))}
                {hasFix &&
                  OPS.map((op, i) => (
                    <td key={`a-${op}`} className={cn("bg-fg/[0.02] px-3 py-3 align-top", i === 0 && "border-l border-line")}>
                      <AccessCell cell={cellOf(t, op, "after", report.findings)} closed={closedNow(t, op, report)} />
                    </td>
                  ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Narrow screens: one card per table */}
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:hidden">
        {visible.map((t) => (
          <li key={t.table} className="rounded-xl border border-line bg-surface p-4">
            <TableName table={t} report={report} />
            <dl className="mt-3 divide-y divide-line border-t border-line">
              {OPS.map((op) => {
                const before = cellOf(t, op, "before", report.findings);
                if (!before) return null;
                const after = hasFix ? cellOf(t, op, "after", report.findings) : null;
                const changed = after && (after.label !== before.label || after.verdict !== before.verdict);
                return (
                  <div key={op} className="flex items-center gap-3 py-2">
                    <dt className="w-14 shrink-0 text-xs text-fg-subtle">{OP_LABEL[op]}</dt>
                    <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                      <AccessCell cell={before} />
                      {changed && (
                        <>
                          <ArrowRight className="h-3 w-3 text-fg-subtle" aria-label="after the fix:" />
                          <AccessCell cell={after} closed={closedNow(t, op, report)} />
                        </>
                      )}
                    </dd>
                  </div>
                );
              })}
            </dl>
          </li>
        ))}
      </ul>

      <div className="mt-4 flex flex-wrap items-start justify-between gap-x-8 gap-y-3">
        <p className="max-w-2xl text-[13px] leading-relaxed text-fg-subtle">
          <span className="text-fg-muted">Anyone</span> needs no account. <span className="text-fg-muted">Any user</span> is every other person with an account.
          Open doors that belong open, like a product list, stay grey.
        </p>
        {tables.length > limit && (
          <button type="button" onClick={() => setAll(!all)} aria-expanded={all} className="btn-secondary min-h-9 px-3 text-[13px]">
            {all ? "Show fewer tables" : `Show all ${tables.length} tables`}
            <ChevronDown className={cn("h-3.5 w-3.5 text-fg-subtle transition-transform", all && "rotate-180")} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}

const closedNow = (t: TableReport, op: Op, report: CheckReport) => {
  const before = cellOf(t, op, "before", report.findings);
  return before?.verdict !== "fine" && cellOf(t, op, "after", report.findings)?.verdict === "fine";
};

/** Lets a long name wrap at its underscores instead of anywhere. */
const Breakable = ({ name }: { name: string }) =>
  name.split("_").map((part, i) => (
    <Fragment key={i}>
      {i > 0 && (
        <>
          _<wbr />
        </>
      )}
      {part}
    </Fragment>
  ));

function TableName({ table, report }: { table: TableReport; report: CheckReport }) {
  const target = report.findings.find((f) => f.table === table.table && f.sure);
  return (
    <>
      <span className="wrap-anywhere block font-mono-code text-[13px] leading-6 text-fg">
        {target ? (
          <a href={`#${findingDomId(target.id)}`} className="link-quiet rounded-sm">
            <Breakable name={table.table} />
          </a>
        ) : (
          <Breakable name={table.table} />
        )}
      </span>
      <span className="block text-xs leading-snug text-fg-subtle">{CLASS_LABEL[table.class]}</span>
    </>
  );
}
